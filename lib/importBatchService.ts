import {
  collection,
  doc,
  getDocs,
  query,
  setDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  hasLiveReachFirebaseConfig,
  reachDb,
  reportCloudSyncError,
  withFirestoreNetworkRetry,
} from '@/lib/firebaseDual';
import { sanitizeFirestorePayload } from '@/lib/firestoreSanitizer';
import { persistDailyBatchesToFirestore } from '@/lib/batchResetCron';
import {
  BatchRecord,
  ImportBatchRegistryRecord,
  LeadRecord,
  LeadStatus,
} from '@/lib/types';

const IMPORT_REGISTRY_LOCAL_FALLBACK_KEY = 'solarithm_reach_import_registry_v1';

function isFirestorePermissionDenied(err: unknown): boolean {
  const code = String((err as { code?: string })?.code || '').toLowerCase();
  const msg = String((err as { message?: string })?.message || err || '').toLowerCase();
  return code.includes('permission-denied') || msg.includes('missing or insufficient permissions');
}

function readLocalImportRegistryFallback(): ImportBatchRegistryRecord[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(IMPORT_REGISTRY_LOCAL_FALLBACK_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ImportBatchRegistryRecord[]) : [];
  } catch {
    return [];
  }
}

function writeLocalImportRegistryFallback(record: ImportBatchRegistryRecord): void {
  if (typeof window === 'undefined' || !record.importBatchId) return;
  try {
    const existing = readLocalImportRegistryFallback().filter(
      (r) => r.importBatchId !== record.importBatchId
    );
    existing.push(record);
    window.localStorage.setItem(
      IMPORT_REGISTRY_LOCAL_FALLBACK_KEY,
      JSON.stringify(existing)
    );
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Mandatory Protected Pipeline Statuses:
 * Leads in these active/won pipeline stages MUST NEVER be deleted during a selective import wipe.
 */
export const PROTECTED_IMPORT_WIPE_STATUSES = new Set<LeadStatus>([
  'PROPOSAL_SHARED',
  'FUTURE_REQUIREMENT',
  'INTERESTED',
  'CLOSED_WON',
]);

const SELECTIVE_WIPE_BATCH_LIMIT = 400;

export interface EnrichedImportBatchItem extends ImportBatchRegistryRecord {
  importNumber: number; // Chronological 1-based import number (#1 = oldest, #N = newest)
  liveTotalInBatch: number;
  liveDeletableCount: number;
  liveProtectedCount: number;
}

export interface SelectiveImportWipePlan {
  targetImportBatchId: string;
  leadsToDelete: LeadRecord[];
  leadsToPreserve: LeadRecord[];
  updatedLeads: LeadRecord[];
  updatedBatches: BatchRecord[];
  deletedCount: number;
  preservedCount: number;
}

export interface SelectiveImportWipeResult {
  targetImportBatchId: string;
  importNumber: number;
  fileName: string;
  deletedCount: number;
  preservedCount: number;
  updatedLeads: LeadRecord[];
  updatedBatches: BatchRecord[];
  updatedRegistryRecord: ImportBatchRegistryRecord;
  summaryMessage: string;
}

/**
 * Generates a deterministic import batch identifier formatted as `IMP_YYYY_MM_DD_HHMMSS` in IST (+05:30).
 */
export function generateDeterministicImportBatchIdPure(date: Date = new Date()): string {
  const istMs = date.getTime() + 5.5 * 60 * 60 * 1000;
  const ist = new Date(istMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = ist.getUTCFullYear();
  const mm = pad(ist.getUTCMonth() + 1);
  const dd = pad(ist.getUTCDate());
  const hh = pad(ist.getUTCHours());
  const min = pad(ist.getUTCMinutes());
  const ss = pad(ist.getUTCSeconds());
  return `IMP_${yyyy}_${mm}_${dd}_${hh}${min}${ss}`;
}

/**
 * Formats an ISO timestamp into readable IST date & time (e.g., `25 Nov 2026, 02:15 PM IST`).
 */
export function formatImportTimestampIstPure(isoTimestamp: string | null | undefined): string {
  if (!isoTimestamp) return 'Unknown Date';
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) return 'Unknown Date';

  try {
    const formatted = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).format(parsed);
    return `${formatted.replace(/\bam\b/i, 'AM').replace(/\bpm\b/i, 'PM')} IST`;
  } catch {
    return `${isoTimestamp.slice(0, 10)} IST`;
  }
}

/**
 * Checks whether a lead belongs to a protected active/won pipeline stage or was manually added
 * (`source === 'manual'`) so it MUST be preserved during selective import wipes.
 */
export function isLeadProtectedFromImportWipePure(
  lead: Pick<LeadRecord, 'status' | 'source'>
): boolean {
  if (lead.source === 'manual') return true;
  return PROTECTED_IMPORT_WIPE_STATUSES.has(lead.status);
}

/**
 * Constructs a clean `ImportBatchRegistryRecord` for `reachDb/import_batches/{importBatchId}`.
 */
export function buildImportBatchRegistryRecordPure(params: {
  importBatchId: string;
  fileName: string;
  importedAt: string;
  importedBy: string;
  importedByName?: string | null;
  totalRowsParsed: number;
  newLeadsCommitted: number;
  duplicatesSkipped: number;
}): ImportBatchRegistryRecord {
  return sanitizeFirestorePayload({
    importBatchId: params.importBatchId,
    fileName: params.fileName.trim() || 'Sheet_Upload.xlsx',
    importedAt: params.importedAt,
    importedBy: params.importedBy.trim().toLowerCase() || 'owner@solarithmdesign.com',
    importedByName: params.importedByName?.trim() || null,
    totalRowsParsed: Math.max(0, Math.floor(params.totalRowsParsed)),
    newLeadsCommitted: Math.max(0, Math.floor(params.newLeadsCommitted)),
    duplicatesSkipped: Math.max(0, Math.floor(params.duplicatesSkipped)),
    wipedAt: null,
    wipedLeadsCount: 0,
    preservedLeadsCount: 0,
    isLegacyReconstructed: false,
  });
}

/**
 * Merges Firestore `import_batches` registry documents with any legacy `importBatchId`s detected
 * directly on `leads` (for imports committed before the registry existed), assigns chronological
 * 1-based import numbers (`#1` oldest -> `#N` newest), and returns items sorted newest-first
 * with live deletable vs. protected lead counts.
 */
export function mergeRegistryWithLegacyLeadsPure(
  registryRecords: ImportBatchRegistryRecord[],
  leads: LeadRecord[]
): EnrichedImportBatchItem[] {
  const byId = new Map<string, ImportBatchRegistryRecord>();

  for (const rec of registryRecords) {
    if (!rec || !rec.importBatchId) continue;
    byId.set(rec.importBatchId, { ...rec });
  }

  // Group current leads by importBatchId to compute live deletable/protected counts & catch legacy imports
  const leadStatsByBatch = new Map<
    string,
    {
      total: number;
      deletable: number;
      protectedCount: number;
      earliestIso: string;
      fileName: string | null;
    }
  >();

  for (const lead of leads) {
    const batchId = lead.importBatchId?.trim();
    if (!batchId) continue;
    const existing = leadStatsByBatch.get(batchId) || {
      total: 0,
      deletable: 0,
      protectedCount: 0,
      earliestIso: lead.importedAt || lead.createdAt || '',
      fileName: lead.importFileName || null,
    };
    existing.total += 1;
    if (isLeadProtectedFromImportWipePure(lead)) {
      existing.protectedCount += 1;
    } else {
      existing.deletable += 1;
    }
    const candidateTs = lead.importedAt || lead.createdAt || '';
    if (candidateTs && (!existing.earliestIso || candidateTs < existing.earliestIso)) {
      existing.earliestIso = candidateTs;
    }
    if (!existing.fileName && lead.importFileName) {
      existing.fileName = lead.importFileName;
    }
    leadStatsByBatch.set(batchId, existing);
  }

  for (const [batchId, stats] of leadStatsByBatch.entries()) {
    if (!byId.has(batchId)) {
      const hasStampedFileName = Boolean(stats.fileName && stats.fileName.trim());
      byId.set(batchId, {
        importBatchId: batchId,
        fileName: hasStampedFileName
          ? stats.fileName!.trim()
          : `Legacy Import (${batchId})`,
        importedAt: stats.earliestIso || new Date().toISOString(),
        importedBy: 'owner@solarithmdesign.com',
        importedByName: hasStampedFileName ? 'Excel Upload' : 'Legacy Excel Import',
        totalRowsParsed: stats.total,
        newLeadsCommitted: stats.total,
        duplicatesSkipped: 0,
        wipedAt: null,
        wipedLeadsCount: 0,
        preservedLeadsCount: 0,
        isLegacyReconstructed: !hasStampedFileName,
      });
    }
  }

  // Sort oldest-first to assign stable chronological import numbers (#1, #2, #3...)
  const chronological = Array.from(byId.values()).sort((a, b) => {
    const tA = new Date(a.importedAt || 0).getTime();
    const tB = new Date(b.importedAt || 0).getTime();
    if (tA !== tB) return tA - tB;
    return a.importBatchId.localeCompare(b.importBatchId);
  });

  const numbered: EnrichedImportBatchItem[] = chronological.map((rec, idx) => {
    const live = leadStatsByBatch.get(rec.importBatchId);
    return {
      ...rec,
      importNumber: idx + 1,
      liveTotalInBatch: live?.total || 0,
      liveDeletableCount: live?.deletable || 0,
      liveProtectedCount: live?.protectedCount || 0,
    };
  });

  // Display newest-first in the modal
  return numbered.reverse();
}

/**
 * Formats the exact post-wipe confirmation summary string.
 */
export function formatSelectiveWipeSummaryPure(params: {
  deletedCount: number;
  preservedCount: number;
  importNumber: number;
  fileName?: string | null;
}): string {
  const importLabel = params.fileName
    ? `Import #${params.importNumber} (${params.fileName})`
    : `Import #${params.importNumber}`;
  return `Wiped ${params.deletedCount.toLocaleString()} leads from ${importLabel}. Preserved ${params.preservedCount.toLocaleString()} active leads in Proposals Shared, Future Requirement, Interested, or Closed Won.`;
}

/**
 * Pure Selective Import Wipe Planner with Mandatory Pipeline Protection:
 * - Deletes ONLY leads matching `targetImportBatchId` whose status is NOT in
 *   `['PROPOSAL_SHARED', 'FUTURE_REQUIREMENT', 'INTERESTED', 'CLOSED_WON']`.
 * - Preserves all active/won leads matching `targetImportBatchId`, detaching `importBatchId: null`
 *   and marking `importBatchWiped: true` so they remain safely untouched in the CRM.
 * - Recalculates today's active batch `leadIds`, `remainingLeads`, `totalLeads`, and `totalLeadsAssigned`
 *   so `remainingFreshLeads + completedCallsCount === totalLeads` stays strictly consistent.
 */
export function planSelectiveImportWipePure(
  leads: LeadRecord[],
  batches: BatchRecord[],
  targetImportBatchId: string,
  todayDate: string,
  nowIso: string = new Date().toISOString()
): SelectiveImportWipePlan {
  const leadsToDelete: LeadRecord[] = [];
  const leadsToPreserve: LeadRecord[] = [];
  const deletedIdSet = new Set<string>();
  const updatedLeads: LeadRecord[] = [];

  for (const lead of leads) {
    if (lead.importBatchId !== targetImportBatchId) {
      updatedLeads.push(lead);
      continue;
    }

    if (isLeadProtectedFromImportWipePure(lead)) {
      const detached: LeadRecord = {
        ...lead,
        importBatchId: null,
        importBatchWiped: true,
        updatedAt: nowIso,
      };
      leadsToPreserve.push(detached);
      updatedLeads.push(detached);
    } else {
      leadsToDelete.push(lead);
      deletedIdSet.add(lead.id);
    }
  }

  // Recompute today's active batch remaining & total lead counts cleanly
  const remainingFreshByBatchId = new Map<string, number>();
  for (const lead of updatedLeads) {
    if (
      (lead.status === 'FRESH' || lead.status === 'REVIVED_FRESH') &&
      lead.assignedBatchId
    ) {
      remainingFreshByBatchId.set(
        lead.assignedBatchId,
        (remainingFreshByBatchId.get(lead.assignedBatchId) || 0) + 1
      );
    }
  }

  const updatedBatches: BatchRecord[] = batches.map((b) => {
    const filteredLeadIds = Array.isArray(b.leadIds)
      ? b.leadIds.filter((id) => !deletedIdSet.has(id))
      : b.leadIds;

    if (b.date !== todayDate || b.status === 'CLOSED') {
      return Array.isArray(filteredLeadIds)
        ? { ...b, leadIds: filteredLeadIds }
        : b;
    }

    const remainingFresh = remainingFreshByBatchId.get(b.batchId) || 0;
    const completedCalls = Math.max(0, b.completedCallsCount || 0);
    const totalConsistent = remainingFresh + completedCalls;

    return {
      ...b,
      leadIds: filteredLeadIds,
      remainingLeads: remainingFresh,
      totalLeads: totalConsistent,
      totalLeadsAssigned: totalConsistent,
      updatedAt: nowIso,
    };
  });

  return {
    targetImportBatchId,
    leadsToDelete,
    leadsToPreserve,
    updatedLeads,
    updatedBatches,
    deletedCount: leadsToDelete.length,
    preservedCount: leadsToPreserve.length,
  };
}

/**
 * Persists an `ImportBatchRegistryRecord` to `reachDb/import_batches/{importBatchId}`.
 * Gracefully falls back to local cache if `import_batches` is not yet whitelisted in Firestore rules
 * (while lead-level `importBatchId`, `importFileName`, and `importedAt` remain persisted in Cloud Firestore).
 */
export async function saveImportBatchRegistryToFirestore(
  record: ImportBatchRegistryRecord
): Promise<void> {
  if (!record.importBatchId) return;
  const clean = sanitizeFirestorePayload(record);
  writeLocalImportRegistryFallback(clean);

  if (!hasLiveReachFirebaseConfig()) return;
  try {
    await setDoc(doc(reachDb, 'import_batches', record.importBatchId), clean, {
      merge: true,
    });
  } catch (err) {
    if (!isFirestorePermissionDenied(err)) {
      reportCloudSyncError(err, 'Save Import Batch Registry');
    }
  }
}

/**
 * Fetches all `import_batches` registry documents from `reachDb`, merging any local fallback entries
 * if the `import_batches` collection is not yet open in the deployed Firestore security rules.
 */
export async function fetchImportBatchRegistryFromFirestore(): Promise<
  ImportBatchRegistryRecord[]
> {
  const localRecords = readLocalImportRegistryFallback();
  if (!hasLiveReachFirebaseConfig()) return localRecords;
  try {
    const snap = await withFirestoreNetworkRetry(
      () => getDocs(collection(reachDb, 'import_batches')),
      1500
    );
    const byId = new Map<string, ImportBatchRegistryRecord>();
    for (const loc of localRecords) {
      if (loc?.importBatchId) byId.set(loc.importBatchId, loc);
    }
    snap.forEach((d) => {
      const data = d.data() as ImportBatchRegistryRecord;
      if (data && (data.importBatchId || d.id)) {
        const id = data.importBatchId || d.id;
        byId.set(id, { ...data, importBatchId: id });
      }
    });
    return Array.from(byId.values());
  } catch (err) {
    if (!isFirestorePermissionDenied(err)) {
      reportCloudSyncError(err, 'Fetch Import Batch Registry');
    }
    return localRecords;
  }
}

/**
 * Executes a selective import wipe in `reachDb` for a specific `importBatchId`:
 * 1. Queries live Firestore leads matching `importBatchId == targetImportBatchId` and merges with `currentLeads`.
 * 2. Preserves all `PROPOSAL_SHARED`, `FUTURE_REQUIREMENT`, `INTERESTED`, and `CLOSED_WON` leads
 *    (detaching `importBatchId: null`, setting `importBatchWiped: true`).
 * 3. Deletes all other unconverted/inactive leads from that import in chunked `writeBatch` commits.
 * 4. Recalculates & persists today's active batch counts so remaining/total counts stay 100% synced.
 * 5. Updates `reachDb/import_batches/{targetImportBatchId}` with wipe audit metadata.
 */
export async function executeSelectiveImportWipeInFirestore(params: {
  targetImportBatchId: string;
  importNumber: number;
  fileName: string;
  existingRegistryRecord?: ImportBatchRegistryRecord | null;
  currentLeads: LeadRecord[];
  currentBatches: BatchRecord[];
  todayDate: string;
  onProgress?: (processed: number, total: number) => void;
}): Promise<SelectiveImportWipeResult> {
  const nowIso = new Date().toISOString();

  // 1. Fetch authoritative live leads for this importBatchId from Cloud Firestore
  const mergedLeadMap = new Map<string, LeadRecord>();
  for (const lead of params.currentLeads) {
    mergedLeadMap.set(lead.id, lead);
  }

  if (hasLiveReachFirebaseConfig()) {
    try {
      const snap = await withFirestoreNetworkRetry(
        () =>
          getDocs(
            query(
              collection(reachDb, 'leads'),
              where('importBatchId', '==', params.targetImportBatchId)
            )
          ),
        1500
      );
      snap.forEach((docSnap) => {
        const remote = {
          id: docSnap.id,
          ...(docSnap.data() as Omit<LeadRecord, 'id'>),
        };
        mergedLeadMap.set(remote.id, remote);
      });
    } catch (err) {
      reportCloudSyncError(err, 'Query Import Batch Leads');
      throw err;
    }
  }

  // 2. Plan protected vs. deletable leads and recalculated today's batches
  const plan = planSelectiveImportWipePure(
    Array.from(mergedLeadMap.values()),
    params.currentBatches,
    params.targetImportBatchId,
    params.todayDate,
    nowIso
  );

  // 3. Execute chunked writeBatch operations (deletes + protected detaches)
  const totalOps = plan.leadsToDelete.length + plan.leadsToPreserve.length;
  let processedOps = 0;
  params.onProgress?.(0, totalOps);

  if (hasLiveReachFirebaseConfig() && totalOps > 0) {
    type BatchOp =
      | { kind: 'delete'; id: string }
      | { kind: 'detach'; id: string };

    const ops: BatchOp[] = [
      ...plan.leadsToDelete.map((l): BatchOp => ({ kind: 'delete', id: l.id })),
      ...plan.leadsToPreserve.map((l): BatchOp => ({ kind: 'detach', id: l.id })),
    ];

    for (let i = 0; i < ops.length; i += SELECTIVE_WIPE_BATCH_LIMIT) {
      const slice = ops.slice(i, i + SELECTIVE_WIPE_BATCH_LIMIT);
      const wb = writeBatch(reachDb);
      for (const op of slice) {
        const ref = doc(reachDb, 'leads', op.id);
        if (op.kind === 'delete') {
          wb.delete(ref);
        } else {
          wb.update(ref, {
            importBatchId: null,
            importBatchWiped: true,
            updatedAt: nowIso,
          });
        }
      }
      try {
        await wb.commit();
      } catch (err) {
        reportCloudSyncError(err, `Selective Import Wipe (${params.targetImportBatchId})`);
        throw err;
      }
      processedOps += slice.length;
      params.onProgress?.(processedOps, totalOps);
    }

    // 4. Persist recalculated active today batches
    const todayBatchesToPersist = plan.updatedBatches.filter(
      (b) => b.date === params.todayDate && b.status !== 'CLOSED'
    );
    if (todayBatchesToPersist.length > 0) {
      await persistDailyBatchesToFirestore(todayBatchesToPersist);
    }
  } else {
    params.onProgress?.(totalOps, totalOps);
  }

  // 5. Update import_batches registry metadata with wipe summary
  const baseRec = params.existingRegistryRecord;
  const updatedRegistryRecord: ImportBatchRegistryRecord = sanitizeFirestorePayload({
    importBatchId: params.targetImportBatchId,
    fileName: baseRec?.fileName || params.fileName || params.targetImportBatchId,
    importedAt: baseRec?.importedAt || nowIso,
    importedBy: baseRec?.importedBy || 'owner@solarithmdesign.com',
    importedByName: baseRec?.importedByName || null,
    totalRowsParsed: baseRec?.totalRowsParsed ?? totalOps,
    newLeadsCommitted: baseRec?.newLeadsCommitted ?? totalOps,
    duplicatesSkipped: baseRec?.duplicatesSkipped ?? 0,
    wipedAt: nowIso,
    wipedLeadsCount: (baseRec?.wipedLeadsCount || 0) + plan.deletedCount,
    preservedLeadsCount: (baseRec?.preservedLeadsCount || 0) + plan.preservedCount,
    isLegacyReconstructed: false,
  });

  if (hasLiveReachFirebaseConfig()) {
    await saveImportBatchRegistryToFirestore(updatedRegistryRecord);
  }

  const summaryMessage = formatSelectiveWipeSummaryPure({
    deletedCount: plan.deletedCount,
    preservedCount: plan.preservedCount,
    importNumber: params.importNumber,
    fileName: updatedRegistryRecord.fileName,
  });

  return {
    targetImportBatchId: params.targetImportBatchId,
    importNumber: params.importNumber,
    fileName: updatedRegistryRecord.fileName,
    deletedCount: plan.deletedCount,
    preservedCount: plan.preservedCount,
    updatedLeads: plan.updatedLeads,
    updatedBatches: plan.updatedBatches,
    updatedRegistryRecord,
    summaryMessage,
  };
}
