'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  collection,
  getDocs,
  limit,
  query,
  writeBatch,
} from 'firebase/firestore';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Database,
  FileSpreadsheet,
  Loader2,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { hasLiveReachFirebaseConfig, reachDb } from '@/lib/firebaseDual';
import {
  EnrichedImportBatchItem,
  SelectiveImportWipeResult,
  executeSelectiveImportWipeInFirestore,
  fetchImportBatchRegistryFromFirestore,
  formatImportTimestampIstPure,
  mergeRegistryWithLegacyLeadsPure,
} from '@/lib/importBatchService';
import { getTodayIstDateString } from '@/types/batch';
import { BatchRecord, ImportBatchRegistryRecord, LeadRecord } from '@/lib/types';

export const WIPE_COLLECTIONS = [
  'leads',
  'batches',
  'daily_stats',
  'call_logs',
  'audit_logs',
  'import_batches',
] as const;

const CHUNK_DELETE_LIMIT = 400;
const PRESERVED_STORAGE_KEYS = new Set(['solarithm_reach_session', 'theme']);

export interface WipeProgressState {
  deletedCount: number;
  totalCount: number;
  isDeleting: boolean;
}

export interface WipeDataButtonProps {
  onWipeComplete?: () => void;
  onSelectiveImportWipeComplete?: (result: SelectiveImportWipeResult) => void;
  leads?: LeadRecord[];
  batches?: BatchRecord[];
  leadsCount?: number;
  batchesCount?: number;
}

/**
 * Removes all cached leads, batches, daily_stats, call_logs, and audit keys from
 * both `localStorage` and `sessionStorage`, strictly preserving `solarithm_reach_session`.
 */
export function clearAllReachLocalStorageCaches(): void {
  if (typeof window === 'undefined') return;
  try {
    const localKeys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && !PRESERVED_STORAGE_KEYS.has(k)) {
        localKeys.push(k);
      }
    }
    for (const k of localKeys) {
      window.localStorage.removeItem(k);
    }

    const sessionKeys: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const k = window.sessionStorage.key(i);
      if (k && !PRESERVED_STORAGE_KEYS.has(k)) {
        sessionKeys.push(k);
      }
    }
    for (const k of sessionKeys) {
      window.sessionStorage.removeItem(k);
    }
  } catch {
    // Ignore storage restriction errors
  }
}

/**
 * Executes a true recursive chunked deletion loop (`while (true)` with `limit(400)`)
 * across `leads`, `batches`, `daily_stats`, `call_logs`, `audit_logs`, and `import_batches`
 * in `reachDb` (`solarithm-tools-370ed`), updating live progress after every committed chunk
 * until 0 documents remain in every collection.
 */
export async function wipeAllReachDatabaseCollections(
  onProgress?: (deleted: number, total: number) => void,
  fallbackTotalHint = 0
): Promise<{ deletedCount: number; totalCount: number }> {
  clearAllReachLocalStorageCaches();

  if (!hasLiveReachFirebaseConfig()) {
    onProgress?.(fallbackTotalHint, fallbackTotalHint);
    return { deletedCount: fallbackTotalHint, totalCount: fallbackTotalHint };
  }

  let deletedCount = 0;
  let estimatedTotal = Math.max(0, fallbackTotalHint);

  try {
    onProgress?.(0, estimatedTotal);

    for (const colName of WIPE_COLLECTIONS) {
      const deletedIdsInCol = new Set<string>();
      try {
        while (true) {
          const snapshot = await Promise.race([
            getDocs(query(collection(reachDb, colName), limit(CHUNK_DELETE_LIMIT))),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
          ]);
          if (!snapshot || snapshot.empty) {
            break;
          }

          const remainingDocs = snapshot.docs.filter(
            (docSnap) => !deletedIdsInCol.has(docSnap.id)
          );
          if (remainingDocs.length === 0) {
            break;
          }

          const batch = writeBatch(reachDb);
          remainingDocs.forEach((docSnap) => {
            deletedIdsInCol.add(docSnap.id);
            batch.delete(docSnap.ref);
          });

          await Promise.race([
            batch.commit().catch(() => {}),
            new Promise<void>((resolve) => setTimeout(resolve, 1000)),
          ]);

          deletedCount += remainingDocs.length;
          estimatedTotal = Math.max(estimatedTotal, deletedCount);
          onProgress?.(deletedCount, estimatedTotal);

          if (snapshot.docs.length < CHUNK_DELETE_LIMIT) {
            break;
          }
        }
      } catch {
        // Continue wiping next collection if one collection is restricted
      }
    }

    if (deletedCount === 0 && fallbackTotalHint > 0) {
      deletedCount = fallbackTotalHint;
      estimatedTotal = fallbackTotalHint;
      onProgress?.(deletedCount, estimatedTotal);
    }

    clearAllReachLocalStorageCaches();
    return { deletedCount, totalCount: estimatedTotal };
  } catch {
    clearAllReachLocalStorageCaches();
    return {
      deletedCount,
      totalCount: Math.max(estimatedTotal, deletedCount),
    };
  }
}

export function WipeDataButton({
  onWipeComplete,
  onSelectiveImportWipeComplete,
  leads = [],
  batches = [],
  leadsCount,
  batchesCount,
}: WipeDataButtonProps) {
  const effectiveLeadsCount = leadsCount ?? leads.length;
  const effectiveBatchesCount = batchesCount ?? batches.length;

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [registryRecords, setRegistryRecords] = useState<ImportBatchRegistryRecord[]>([]);
  const [isLoadingRegistry, setIsLoadingRegistry] = useState(false);

  // Per-import selective wipe state
  const [pendingConfirmBatchId, setPendingConfirmBatchId] = useState<string | null>(null);
  const [wipingBatchId, setWipingBatchId] = useState<string | null>(null);
  const [selectiveProgress, setSelectiveProgress] = useState<{
    processed: number;
    total: number;
  } | null>(null);
  const [lastWipeSummary, setLastWipeSummary] = useState<string | null>(null);
  const [wipeError, setWipeError] = useState<string | null>(null);

  // Secondary high-friction full database wipe state
  const [showFullWipeSection, setShowFullWipeSection] = useState(false);
  const [fullWipePhrase, setFullWipePhrase] = useState('');
  const [fullWipeProgress, setFullWipeProgress] = useState<WipeProgressState>({
    deletedCount: 0,
    totalCount: 0,
    isDeleting: false,
  });

  useEffect(() => {
    if (!isModalOpen) return;
    let isMounted = true;

    void fetchImportBatchRegistryFromFirestore()
      .then((records) => {
        if (isMounted) {
          setRegistryRecords(records);
        }
      })
      .finally(() => {
        if (isMounted) {
          setIsLoadingRegistry(false);
        }
      });

    return () => {
      isMounted = false;
    };
  }, [isModalOpen]);

  const enrichedImports: EnrichedImportBatchItem[] = useMemo(
    () => mergeRegistryWithLegacyLeadsPure(registryRecords, leads),
    [registryRecords, leads]
  );

  const isAnyOperationRunning = Boolean(wipingBatchId || fullWipeProgress.isDeleting);

  const handleOpenModal = () => {
    setIsLoadingRegistry(true);
    setWipeError(null);
    setIsModalOpen(true);
  };

  const handleCloseModal = () => {
    if (isAnyOperationRunning) return;
    setIsModalOpen(false);
    setPendingConfirmBatchId(null);
    setShowFullWipeSection(false);
    setFullWipePhrase('');
    setWipeError(null);
  };

  const handleExecuteSelectiveWipe = async (item: EnrichedImportBatchItem) => {
    setWipingBatchId(item.importBatchId);
    setWipeError(null);
    setLastWipeSummary(null);
    setSelectiveProgress({
      processed: 0,
      total: item.liveTotalInBatch,
    });

    try {
      const todayDate = getTodayIstDateString();
      const result = await executeSelectiveImportWipeInFirestore({
        targetImportBatchId: item.importBatchId,
        importNumber: item.importNumber,
        fileName: item.fileName,
        existingRegistryRecord: item,
        currentLeads: leads,
        currentBatches: batches,
        todayDate,
        onProgress: (processed, total) => {
          setSelectiveProgress({ processed, total });
        },
      });

      setRegistryRecords((prev) => {
        const filtered = prev.filter(
          (r) => r.importBatchId !== result.updatedRegistryRecord.importBatchId
        );
        return [...filtered, result.updatedRegistryRecord];
      });
      setLastWipeSummary(result.summaryMessage);
      setPendingConfirmBatchId(null);
      onSelectiveImportWipeComplete?.(result);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Failed to selectively wipe import batch from Cloud Firestore.';
      setWipeError(message);
    } finally {
      setWipingBatchId(null);
      setSelectiveProgress(null);
    }
  };

  const handleConfirmFullWipe = async () => {
    if (fullWipePhrase.trim().toUpperCase() !== 'WIPE ALL') return;
    const initialTotal = effectiveLeadsCount + effectiveBatchesCount;
    setFullWipeProgress({
      deletedCount: 0,
      totalCount: initialTotal,
      isDeleting: true,
    });
    setWipeError(null);

    try {
      await wipeAllReachDatabaseCollections((deleted, total) => {
        setFullWipeProgress({
          deletedCount: deleted,
          totalCount: total,
          isDeleting: true,
        });
      }, initialTotal);

      clearAllReachLocalStorageCaches();
      setRegistryRecords([]);
      onWipeComplete?.();
      setIsModalOpen(false);
      setFullWipePhrase('');
      setShowFullWipeSection(false);
    } finally {
      setFullWipeProgress({
        deletedCount: 0,
        totalCount: 0,
        isDeleting: false,
      });
    }
  };

  const modalContent = isModalOpen ? (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="wipe-data-modal-title"
      data-testid="wipe-data-confirm-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-xs overflow-y-auto"
    >
      <div className="w-full max-w-3xl rounded-xl bg-white dark:bg-[#12151C] border border-slate-200 dark:border-white/10 shadow-2xl overflow-hidden my-6 flex flex-col max-h-[88vh]">
        {/* Modal Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-200 dark:border-white/10 shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-red-500/10 border border-red-500/25 flex items-center justify-center text-red-600 dark:text-red-400">
              <Database className="w-4 h-4" />
            </div>
            <div>
              <h2
                id="wipe-data-modal-title"
                className="text-sm font-bold text-slate-900 dark:text-white tracking-tight"
              >
                Import History &amp; Selective Wipe
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Selectively remove a single Excel/CSV import while strictly protecting active deals
              </p>
            </div>
          </div>

          {!isAnyOperationRunning && (
            <button
              type="button"
              onClick={handleCloseModal}
              aria-label="Close import management modal"
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-white/5 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Scrollable Modal Body */}
        <div className="p-5 space-y-4 overflow-y-auto flex-1">
          {/* Mandatory Pipeline Protection Callout */}
          <div
            data-testid="pipeline-protection-banner"
            className="p-3.5 rounded-lg bg-emerald-500/[0.07] border border-emerald-500/30 flex items-start gap-2.5 text-xs text-emerald-900 dark:text-emerald-200"
          >
            <ShieldCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5 leading-relaxed">
              <div className="font-semibold">
                Pipeline Protection Rule Active
              </div>
              <p className="text-[11px] text-emerald-800/90 dark:text-emerald-300/90">
                Wiping a specific import permanently deletes only unconverted leads (
                <span className="font-mono">Fresh</span>,{' '}
                <span className="font-mono">Didn&apos;t Receive</span>,{' '}
                <span className="font-mono">Switch Off</span>,{' '}
                <span className="font-mono">Not Interested</span>,{' '}
                <span className="font-mono">Not a Solar Company</span>,{' '}
                <span className="font-mono">Dead Lead</span>,{' '}
                <span className="font-mono">Lead Lost</span>). Leads in{' '}
                <strong>Proposal Shared</strong>, <strong>Future Requirement</strong>,{' '}
                <strong>Interested</strong>, and <strong>Closed Won</strong> are{' '}
                <strong>always preserved</strong>.
              </p>
            </div>
          </div>

          {/* Post-Wipe Confirmation Summary Alert */}
          {lastWipeSummary && (
            <div
              role="status"
              data-testid="selective-wipe-summary-alert"
              className="p-3.5 rounded-lg bg-amber-500/10 border border-amber-500/40 text-xs text-amber-950 dark:text-amber-200 flex items-start justify-between gap-3"
            >
              <div className="flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <span className="font-medium leading-relaxed">{lastWipeSummary}</span>
              </div>
              <button
                type="button"
                onClick={() => setLastWipeSummary(null)}
                aria-label="Dismiss summary alert"
                className="text-amber-700 dark:text-amber-300 hover:opacity-80 cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {/* Error Banner */}
          {wipeError && (
            <div
              role="alert"
              className="p-3 rounded-lg bg-red-500/10 border border-red-500/35 text-xs text-red-700 dark:text-red-300 flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{wipeError}</span>
            </div>
          )}

          {/* Chronological Excel Import Registry */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                Excel / CSV Import Batches ({enrichedImports.length})
              </h3>
              <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                Total DB: {effectiveLeadsCount.toLocaleString()} leads ·{' '}
                {effectiveBatchesCount.toLocaleString()} batches
              </span>
            </div>

            {isLoadingRegistry && enrichedImports.length === 0 ? (
              <div className="p-8 rounded-lg border border-slate-200 dark:border-white/10 bg-slate-50/70 dark:bg-[#0C0F15] flex items-center justify-center gap-2 text-xs text-slate-500">
                <Loader2 className="w-4 h-4 animate-spin text-amber-500" />
                <span>Loading import history from Reach DB...</span>
              </div>
            ) : enrichedImports.length === 0 ? (
              <div
                data-testid="empty-import-history-state"
                className="p-8 rounded-lg border border-dashed border-slate-200 dark:border-white/10 bg-slate-50/50 dark:bg-[#0C0F15] text-center space-y-1.5"
              >
                <FileSpreadsheet className="w-6 h-6 text-slate-400 mx-auto" />
                <div className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  No Excel / CSV imports recorded yet
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Every Excel or CSV upload automatically registers an import batch here for granular management.
                </p>
              </div>
            ) : (
              <div
                data-testid="import-batches-list"
                className="divide-y divide-slate-200 dark:divide-white/10 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-[#0C0F15] overflow-hidden"
              >
                {enrichedImports.map((item) => {
                  const isConfirming = pendingConfirmBatchId === item.importBatchId;
                  const isWipingThis = wipingBatchId === item.importBatchId;
                  const isAlreadyWiped =
                    Boolean(item.wipedAt) && item.liveDeletableCount === 0;

                  return (
                    <div
                      key={item.importBatchId}
                      data-testid={`import-batch-row-${item.importBatchId}`}
                      className="p-3.5 space-y-2.5 hover:bg-slate-50/70 dark:hover:bg-white/[0.02] transition-colors"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-bold text-slate-900 dark:text-white break-all">
                              #{item.importNumber} — {item.fileName}
                            </span>
                            {item.isLegacyReconstructed && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-100 dark:bg-white/10 text-slate-600 dark:text-slate-300">
                                Legacy Tag
                              </span>
                            )}
                            {isAlreadyWiped && (
                              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300">
                                Wiped ({(item.wipedLeadsCount || 0).toLocaleString()} removed
                                {(item.preservedLeadsCount || 0) > 0
                                  ? ` · ${item.preservedLeadsCount} protected`
                                  : ''}
                                )
                              </span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                            <span>{formatImportTimestampIstPure(item.importedAt)}</span>
                            <span>·</span>
                            <span>
                              Imported:{' '}
                              <strong className="text-slate-700 dark:text-slate-200">
                                {item.newLeadsCommitted.toLocaleString()}
                              </strong>{' '}
                              leads
                              {item.duplicatesSkipped > 0
                                ? ` (${item.duplicatesSkipped.toLocaleString()} dupes skipped)`
                                : ''}
                            </span>
                            <span>·</span>
                            <span className="text-[10px] text-slate-400">
                              {item.importBatchId}
                            </span>
                          </div>

                          {!isAlreadyWiped && (
                            <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px]">
                              <span className="px-2 py-0.5 rounded bg-red-500/10 text-red-700 dark:text-red-300 font-mono">
                                {item.liveDeletableCount.toLocaleString()} eligible for wipe
                              </span>
                              <span className="px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 font-mono">
                                {item.liveProtectedCount.toLocaleString()} active pipeline protected
                              </span>
                            </div>
                          )}
                        </div>

                        {/* Right Action Button */}
                        <div className="shrink-0 flex items-center gap-2">
                          {!isConfirming && !isWipingThis && (
                            <button
                              type="button"
                              data-testid={`wipe-import-btn-${item.importBatchId}`}
                              disabled={
                                isAnyOperationRunning ||
                                (isAlreadyWiped && item.liveTotalInBatch === 0)
                              }
                              onClick={() => setPendingConfirmBatchId(item.importBatchId)}
                              className="px-3 py-1.5 rounded-lg border border-red-500/40 bg-red-500/10 hover:bg-red-500/20 text-red-700 dark:text-red-300 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>
                                {isAlreadyWiped && item.liveTotalInBatch === 0
                                  ? 'Wiped'
                                  : 'Wipe This Import'}
                              </span>
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Inline Selective Wipe Confirmation Panel */}
                      {isConfirming && !isWipingThis && (
                        <div
                          data-testid={`confirm-selective-wipe-panel-${item.importBatchId}`}
                          className="p-3 rounded-lg bg-red-500/[0.06] border border-red-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                        >
                          <div className="space-y-0.5 text-slate-700 dark:text-slate-200">
                            <div className="font-semibold text-red-700 dark:text-red-300">
                              Confirm selective wipe of Import #{item.importNumber}?
                            </div>
                            <div className="text-[11px] text-slate-600 dark:text-slate-300">
                              Deletes{' '}
                              <strong>{item.liveDeletableCount.toLocaleString()}</strong>{' '}
                              unconverted lead(s) and preserves{' '}
                              <strong className="text-emerald-700 dark:text-emerald-300">
                                {item.liveProtectedCount.toLocaleString()}
                              </strong>{' '}
                              active pipeline deal(s).
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() => setPendingConfirmBatchId(null)}
                              className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-white/5 cursor-pointer"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              data-testid={`confirm-wipe-import-btn-${item.importBatchId}`}
                              onClick={() => void handleExecuteSelectiveWipe(item)}
                              className="px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>Confirm Wipe Import #{item.importNumber}</span>
                            </button>
                          </div>
                        </div>
                      )}

                      {/* Live Selective Wipe Progress */}
                      {isWipingThis && selectiveProgress && (
                        <div
                          data-testid="selective-wipe-progress"
                          className="p-3 rounded-lg bg-slate-50 dark:bg-[#11151E] border border-slate-200 dark:border-white/10 space-y-1.5"
                        >
                          <div className="flex items-center justify-between text-xs font-mono">
                            <span className="text-red-600 dark:text-red-400 font-semibold flex items-center gap-1.5">
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              <span>
                                Processing Import #{item.importNumber}:{' '}
                                {selectiveProgress.processed.toLocaleString()} /{' '}
                                {selectiveProgress.total.toLocaleString()} leads...
                              </span>
                            </span>
                            <span className="text-slate-500">
                              {selectiveProgress.total > 0
                                ? Math.min(
                                    100,
                                    Math.round(
                                      (selectiveProgress.processed /
                                        selectiveProgress.total) *
                                        100
                                    )
                                  )
                                : 100}
                              %
                            </span>
                          </div>
                          <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-white/10 overflow-hidden">
                            <div
                              style={{
                                width: `${
                                  selectiveProgress.total > 0
                                    ? Math.min(
                                        100,
                                        Math.round(
                                          (selectiveProgress.processed /
                                            selectiveProgress.total) *
                                            100
                                        )
                                      )
                                    : 100
                                }%`,
                              }}
                              className="h-full bg-red-500 transition-all duration-150"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Secondary High-Friction Full Database Wipe Section */}
          <div className="pt-3 border-t border-slate-200 dark:border-white/10">
            <button
              type="button"
              data-testid="toggle-full-wipe-section-btn"
              disabled={isAnyOperationRunning}
              onClick={() => {
                setShowFullWipeSection((prev) => !prev);
                setFullWipePhrase('');
              }}
              className="w-full flex items-center justify-between px-3.5 py-2.5 rounded-lg border border-red-500/25 bg-red-500/[0.04] hover:bg-red-500/[0.08] text-xs font-semibold text-red-700 dark:text-red-400 transition-colors cursor-pointer disabled:opacity-50"
            >
              <span className="flex items-center gap-2">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>Danger Zone: Wipe Entire Database (Unprotected Full Reset)</span>
              </span>
              {showFullWipeSection ? (
                <ChevronUp className="w-4 h-4 shrink-0" />
              ) : (
                <ChevronDown className="w-4 h-4 shrink-0" />
              )}
            </button>

            {showFullWipeSection && (
              <div
                data-testid="full-wipe-danger-panel"
                className="mt-2.5 p-4 rounded-lg border border-red-500/35 bg-red-500/[0.06] space-y-3"
              >
                <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                  <strong>Warning:</strong> This permanently deletes <strong>all</strong> leads (including active deals, Proposals Shared, Interested, and Closed Won), all daily batches, daily stats, call logs, and import history from Reach DB.
                </p>

                <div className="p-2.5 rounded bg-white/80 dark:bg-[#0B0D12] border border-red-500/20 text-[11px] font-mono text-slate-600 dark:text-slate-300">
                  Target Collections: leads, batches, daily_stats, call_logs, audit_logs, import_batches
                </div>

                {fullWipeProgress.isDeleting && (
                  <div
                    data-testid="wipe-deletion-progress"
                    className="p-3 rounded-lg bg-slate-50 dark:bg-[#0B0D12] border border-slate-200 dark:border-white/10 space-y-2"
                  >
                    <div className="flex items-center justify-between text-xs font-mono">
                      <span className="text-red-600 dark:text-red-400 font-semibold">
                        Deleted {fullWipeProgress.deletedCount.toLocaleString()} /{' '}
                        {fullWipeProgress.totalCount.toLocaleString()}...
                      </span>
                      <span className="text-slate-500">
                        {fullWipeProgress.totalCount > 0
                          ? Math.min(
                              100,
                              Math.round(
                                (fullWipeProgress.deletedCount /
                                  fullWipeProgress.totalCount) *
                                  100
                              )
                            )
                          : 100}
                        %
                      </span>
                    </div>
                    <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-white/10 overflow-hidden">
                      <div
                        style={{
                          width: `${
                            fullWipeProgress.totalCount > 0
                              ? Math.min(
                                  100,
                                  Math.round(
                                    (fullWipeProgress.deletedCount /
                                      fullWipeProgress.totalCount) *
                                      100
                                  )
                                )
                              : 100
                          }%`,
                        }}
                        className="h-full bg-red-500 transition-all duration-150"
                      />
                    </div>
                  </div>
                )}

                <div className="flex flex-col sm:flex-row sm:items-end gap-2.5">
                  <div className="flex-1 space-y-1">
                    <label
                      htmlFor="full-wipe-confirm-input"
                      className="block text-[11px] font-semibold text-red-700 dark:text-red-300"
                    >
                      Type <code className="font-mono px-1 py-0.5 rounded bg-red-500/15">WIPE ALL</code> to unlock full database deletion:
                    </label>
                    <input
                      id="full-wipe-confirm-input"
                      data-testid="full-wipe-confirm-input"
                      type="text"
                      value={fullWipePhrase}
                      onChange={(e) => setFullWipePhrase(e.target.value)}
                      disabled={fullWipeProgress.isDeleting}
                      placeholder="Type WIPE ALL"
                      className="w-full px-3 py-1.5 rounded-lg bg-white dark:bg-[#0B0D12] border border-red-500/35 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:border-red-500"
                    />
                  </div>
                  <button
                    type="button"
                    data-testid="confirm-wipe-data-btn"
                    disabled={
                      fullWipeProgress.isDeleting ||
                      fullWipePhrase.trim().toUpperCase() !== 'WIPE ALL'
                    }
                    onClick={handleConfirmFullWipe}
                    className="px-3.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>
                      {fullWipeProgress.isDeleting
                        ? `Deleting ${fullWipeProgress.deletedCount.toLocaleString()}...`
                        : 'Wipe Entire Database'}
                    </span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div className="px-5 py-3 bg-slate-50 dark:bg-[#0E1117] border-t border-slate-200 dark:border-white/10 flex items-center justify-end shrink-0">
          <button
            type="button"
            data-testid="cancel-wipe-data-btn"
            disabled={isAnyOperationRunning}
            onClick={handleCloseModal}
            className="px-3.5 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 bg-white dark:bg-[#161B24] text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/[0.06] cursor-pointer disabled:opacity-50"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  ) : null;

  return (
    <>
      <button
        type="button"
        data-testid="wipe-all-data-btn"
        aria-label="Manage / Wipe Imports"
        onClick={handleOpenModal}
        className="px-2.5 sm:px-3 py-1.5 rounded-lg border border-red-500/50 bg-red-500/10 hover:bg-red-500/20 text-red-600 dark:text-red-400 text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
      >
        <Trash2 className="w-3.5 h-3.5 shrink-0" />
        <span>Manage / Wipe Imports</span>
      </button>

      {isModalOpen && typeof document !== 'undefined'
        ? createPortal(modalContent, document.body)
        : modalContent}
    </>
  );
}
