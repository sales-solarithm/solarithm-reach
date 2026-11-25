import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildImportBatchRegistryRecordPure,
  formatImportTimestampIstPure,
  formatSelectiveWipeSummaryPure,
  generateDeterministicImportBatchIdPure,
  isLeadProtectedFromImportWipePure,
  mergeRegistryWithLegacyLeadsPure,
  planSelectiveImportWipePure,
} from './importBatchService';
import { buildLeadRecordFromSanitizedRowPure } from './historicalImportParser';
import { mergeDuplicateLeadRecord } from './leadStore';
import { BatchRecord, LeadRecord, LeadStatus, SanitizedRowItem } from './types';

function makeLead(overrides: Partial<LeadRecord> = {}): LeadRecord {
  return {
    id: overrides.id || 'lead-1',
    companyName: overrides.companyName || 'Solar Co',
    companyNameNormalized: overrides.companyNameNormalized || 'solar co',
    phoneNumber: overrides.phoneNumber || '9876543210',
    formattedPhone: overrides.formattedPhone || '+91 98765 43210',
    altNumber: null,
    status: overrides.status || 'FRESH',
    assignedBatchId: overrides.assignedBatchId ?? null,
    assignedRepEmail: overrides.assignedRepEmail ?? null,
    assignedRepName: overrides.assignedRepName ?? null,
    callAttempts: overrides.callAttempts ?? 0,
    didntReceiveCount: overrides.didntReceiveCount ?? 0,
    switchOffCount: overrides.switchOffCount ?? 0,
    lastCalledDate: overrides.lastCalledDate ?? null,
    cooldownUntil: overrides.cooldownUntil ?? null,
    nextFollowUpDate: overrides.nextFollowUpDate ?? null,
    createdAt: overrides.createdAt || '2026-11-25T06:00:00.000Z',
    updatedAt: overrides.updatedAt || '2026-11-25T06:00:00.000Z',
    importBatchId: overrides.importBatchId ?? null,
    importFileName: overrides.importFileName ?? null,
    importedAt: overrides.importedAt ?? null,
    ...overrides,
  };
}

describe('Granular Import-Batch Registry & Selective Wipe with Pipeline Protection', () => {
  it('1. Generates deterministic IMP_YYYY_MM_DD_HHMMSS IDs and stamps new Excel leads while preserving duplicate importBatchId', () => {
    // 2026-11-25T08:45:12.000Z -> IST is 2026-11-25 14:15:12
    const importDate = new Date('2026-11-25T08:45:12.000Z');
    const batchId = generateDeterministicImportBatchIdPure(importDate);
    assert.equal(batchId, 'IMP_2026_11_25_141512');

    const istLabel = formatImportTimestampIstPure(importDate.toISOString());
    assert.match(istLabel, /25 Nov 2026.*02:15 PM IST/);

    const sanitizedRow: SanitizedRowItem = {
      rowNumber: 2,
      companyName: 'Helios Power Systems',
      companyNameNormalized: 'helios power systems',
      phoneNumber: '9825012345',
      formattedPhone: '+91 98250 12345',
      altNumber: null,
      formattedAltPhone: null,
      city: 'Ahmedabad',
      state: 'Gujarat',
    };

    const builtLead = buildLeadRecordFromSanitizedRowPure(sanitizedRow, {
      id: 'ingested-test-1',
      importBatchId: batchId,
      importFileName: 'LEADS_IMPORT_7.xlsx',
      importedAt: importDate.toISOString(),
      nowIso: importDate.toISOString(),
    });

    assert.equal(builtLead.source, 'excel');
    assert.equal(builtLead.importBatchId, 'IMP_2026_11_25_141512');
    assert.equal(builtLead.importFileName, 'LEADS_IMPORT_7.xlsx');
    assert.equal(builtLead.importedAt, '2026-11-25T08:45:12.000Z');

    // Duplicate overwrite must keep the original lead's importBatchId intact
    const existingOldLead = makeLead({
      id: 'old-lead-1',
      phoneNumber: '9825012345',
      importBatchId: 'IMP_2026_11_15_100000',
      importFileName: 'LEADS_IMPORT_1.xlsx',
    });
    const mergedDup = mergeDuplicateLeadRecord(existingOldLead, sanitizedRow, importDate.toISOString());
    assert.equal(mergedDup.importBatchId, 'IMP_2026_11_15_100000');
    assert.equal(mergedDup.importFileName, 'LEADS_IMPORT_1.xlsx');
  });

  it('2. Merges import_batches registry with legacy lead tags, assigns chronological #1..#N numbers, and computes live protected vs deletable counts', () => {
    const reg2 = buildImportBatchRegistryRecordPure({
      importBatchId: 'IMP_2026_11_25_100000',
      fileName: 'LEADS_IMPORT_2.xlsx',
      importedAt: '2026-11-25T04:30:00.000Z',
      importedBy: 'jay@solarithmdesign.com',
      importedByName: 'Jay Shah',
      totalRowsParsed: 50,
      newLeadsCommitted: 42,
      duplicatesSkipped: 8,
    });

    const leads: LeadRecord[] = [
      // Legacy import without an import_batches doc (older -> #1)
      makeLead({
        id: 'leg-1',
        importBatchId: 'IMP_2026_11_15_66084',
        status: 'FRESH',
        createdAt: '2026-11-15T16:17:46.084Z',
      }),
      makeLead({
        id: 'leg-2',
        importBatchId: 'IMP_2026_11_15_66084',
        status: 'PROPOSAL_SHARED',
        createdAt: '2026-11-15T16:17:46.084Z',
      }),
      // New import in registry (#2)
      makeLead({
        id: 'new-1',
        importBatchId: 'IMP_2026_11_25_100000',
        importFileName: 'LEADS_IMPORT_2.xlsx',
        status: 'FRESH',
      }),
      makeLead({
        id: 'new-2',
        importBatchId: 'IMP_2026_11_25_100000',
        importFileName: 'LEADS_IMPORT_2.xlsx',
        status: 'INTERESTED',
      }),
      makeLead({
        id: 'new-3',
        importBatchId: 'IMP_2026_11_25_100000',
        importFileName: 'LEADS_IMPORT_2.xlsx',
        status: 'CLOSED_WON',
      }),
    ];

    const merged = mergeRegistryWithLegacyLeadsPure([reg2], leads);
    assert.equal(merged.length, 2);

    // Newest first in display list
    assert.equal(merged[0].importBatchId, 'IMP_2026_11_25_100000');
    assert.equal(merged[0].importNumber, 2);
    assert.equal(merged[0].fileName, 'LEADS_IMPORT_2.xlsx');
    assert.equal(merged[0].newLeadsCommitted, 42);
    assert.equal(merged[0].duplicatesSkipped, 8);
    assert.equal(merged[0].liveDeletableCount, 1);
    assert.equal(merged[0].liveProtectedCount, 2);

    assert.equal(merged[1].importBatchId, 'IMP_2026_11_15_66084');
    assert.equal(merged[1].importNumber, 1);
    assert.equal(merged[1].isLegacyReconstructed, true);
    assert.equal(merged[1].liveDeletableCount, 1);
    assert.equal(merged[1].liveProtectedCount, 1);
  });

  it('3. Strictly enforces Pipeline Protection during selective import wipe & recalculates active today batch counts', () => {
    const targetBatchId = 'IMP_2026_11_25_141512';
    const otherBatchId = 'IMP_2026_11_15_66084';
    const todayDate = '2026-11-25';

    const protectedStatuses: LeadStatus[] = [
      'PROPOSAL_SHARED',
      'FUTURE_REQUIREMENT',
      'INTERESTED',
      'CLOSED_WON',
    ];
    const deletableStatuses: LeadStatus[] = [
      'FRESH',
      'DIDNT_RECEIVE',
      'SWITCH_OFF',
      'NOT_INTERESTED',
      'NOT_A_SOLAR_COMPANY',
      'DEAD_LEAD',
      'LEAD_LOST',
    ];

    for (const s of protectedStatuses) {
      assert.equal(isLeadProtectedFromImportWipePure({ status: s }), true);
    }
    for (const s of deletableStatuses) {
      assert.equal(isLeadProtectedFromImportWipePure({ status: s }), false);
    }

    const leads: LeadRecord[] = [
      // Protected leads in target import (MUST survive & detach importBatchId)
      ...protectedStatuses.map((st, i) =>
        makeLead({
          id: `prot-${i}`,
          status: st,
          importBatchId: targetBatchId,
          notes: `Active deal ${st}`,
          assignedRepEmail: 'krinadhami.10@solarithmdesign.com',
        })
      ),
      // Deletable leads in target import (2 of which are in today's active batch #1)
      makeLead({
        id: 'del-fresh-1',
        status: 'FRESH',
        importBatchId: targetBatchId,
        assignedBatchId: 'BATCH_2026_11_25_01',
      }),
      makeLead({
        id: 'del-fresh-2',
        status: 'FRESH',
        importBatchId: targetBatchId,
        assignedBatchId: 'BATCH_2026_11_25_01',
      }),
      ...deletableStatuses.slice(1).map((st, i) =>
        makeLead({
          id: `del-other-${i}`,
          status: st,
          importBatchId: targetBatchId,
        })
      ),
      // Unrelated lead from another import in today's active batch #1 (MUST survive intact)
      makeLead({
        id: 'keep-other-import',
        status: 'FRESH',
        importBatchId: otherBatchId,
        assignedBatchId: 'BATCH_2026_11_25_01',
      }),
      // Manual lead (no importBatchId, MUST survive intact)
      makeLead({
        id: 'keep-manual',
        status: 'FRESH',
        source: 'manual',
        importBatchId: null,
        assignedBatchId: 'BATCH_2026_11_25_01',
      }),
    ];

    const batches: BatchRecord[] = [
      {
        batchId: 'BATCH_2026_11_25_01',
        date: todayDate,
        batchNumber: 1,
        status: 'IN_PROGRESS',
        totalLeads: 14, // 4 fresh remaining + 10 already dialed
        totalLeadsAssigned: 14,
        remainingLeads: 4,
        completedCallsCount: 10,
        leadIds: ['del-fresh-1', 'del-fresh-2', 'keep-other-import', 'keep-manual'],
        claimedByEmail: 'krinadhami.10@solarithmdesign.com',
        claimedByName: 'Dhami Krina',
        claimedAt: '2026-11-25T05:00:00.000Z',
        createdAt: '2026-11-25T00:00:00.000Z',
      },
    ];

    const plan = planSelectiveImportWipePure(
      leads,
      batches,
      targetBatchId,
      todayDate,
      '2026-11-25T09:00:00.000Z'
    );

    // 2 FRESH + 6 other deletable statuses = 8 deleted
    assert.equal(plan.deletedCount, 8);
    // All 4 protected statuses preserved
    assert.equal(plan.preservedCount, 4);
    // Remaining leads = 4 protected + 1 other import + 1 manual = 6
    assert.equal(plan.updatedLeads.length, 6);

    // Every protected lead retains its status/notes/rep and has importBatchId detached + importBatchWiped: true
    for (let i = 0; i < protectedStatuses.length; i++) {
      const survived = plan.updatedLeads.find((l) => l.id === `prot-${i}`);
      assert.ok(survived, `Protected lead prot-${i} must survive`);
      assert.equal(survived.status, protectedStatuses[i]);
      assert.equal(survived.notes, `Active deal ${protectedStatuses[i]}`);
      assert.equal(survived.importBatchId, null);
      assert.equal(survived.importBatchWiped, true);
    }

    // Other import lead and manual lead remain completely untouched
    const otherLead = plan.updatedLeads.find((l) => l.id === 'keep-other-import');
    assert.equal(otherLead?.importBatchId, otherBatchId);
    assert.ok(plan.updatedLeads.find((l) => l.id === 'keep-manual'));

    // Today's active batch recalculated: 2 remaining fresh + 10 completed = 12 total
    const updatedBatch = plan.updatedBatches[0];
    assert.deepEqual(updatedBatch.leadIds, ['keep-other-import', 'keep-manual']);
    assert.equal(updatedBatch.remainingLeads, 2);
    assert.equal(updatedBatch.totalLeads, 12);
    assert.equal(updatedBatch.totalLeadsAssigned, 12);
    assert.equal(
      (updatedBatch.remainingLeads || 0) + (updatedBatch.completedCallsCount || 0),
      updatedBatch.totalLeads
    );

    // Confirmation summary formatting check
    const summary = formatSelectiveWipeSummaryPure({
      deletedCount: 412,
      preservedCount: 18,
      importNumber: 7,
      fileName: 'LEADS_IMPORT_7.xlsx',
    });
    assert.equal(
      summary,
      'Wiped 412 leads from Import #7 (LEADS_IMPORT_7.xlsx). Preserved 18 active leads in Proposals Shared, Future Requirement, Interested, or Closed Won.'
    );
  });
});
