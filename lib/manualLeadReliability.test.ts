import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildManualLeadRecordPure,
  checkSingleLeadDuplicatePure,
  filterAndSortWorkspaceTableLeadsPure,
  isManualLeadRecordPure,
  isOrphanedOrUnbatchedManualLeadPure,
  persistSingleLeadToFirestore,
} from './leadStore';
import {
  autoSweepStaleBatchesAndReleaseLeadsPure,
  partitionFreshLeadsEquallyForActiveRepsPure,
} from './batchGenerator';
import {
  autoSanitizeDuplicateClaimedBatchesPure,
  releaseBatchClaimPure,
  runMidnightResetPure,
} from './batchResetCron';
import {
  computeSalesRepMetricStripPure,
  doesLeadMatchWorkspaceDateFilterPure,
} from './dashboardMetrics';
import { isLeadProtectedFromImportWipePure } from './importBatchService';
import { LeadRecord } from './types';
import { DailyBatchDocument } from '@/types/batch';

function makeLead(overrides: Partial<LeadRecord>): LeadRecord {
  return {
    id: overrides.id || 'lead-test-1',
    companyName: overrides.companyName || 'Helios Solar Systems',
    companyNameNormalized:
      overrides.companyNameNormalized ||
      (overrides.companyName || 'Helios Solar Systems').toLowerCase(),
    phoneNumber: overrides.phoneNumber || '9876543210',
    formattedPhone: overrides.formattedPhone || '+91 98765 43210',
    altNumber: null,
    state: 'Gujarat',
    city: 'Ahmedabad',
    email: null,
    status: 'FRESH',
    assignedBatchId: null,
    repEmail: null,
    assignedRepEmail: null,
    assignedRepName: null,
    lastCalledBy: null,
    source: 'excel',
    callAttempts: 0,
    didntReceiveCount: 0,
    switchOffCount: 0,
    lastCalledDate: null,
    cooldownUntil: null,
    nextFollowUpDate: null,
    recycleEligibleAt: null,
    createdAt: '2026-04-10T06:00:00.000Z',
    updatedAt: '2026-04-10T06:00:00.000Z',
    notes: '',
    ...overrides,
  };
}

function makeBatch(overrides: Partial<DailyBatchDocument>): DailyBatchDocument {
  return {
    batchId: overrides.batchId || 'BATCH_2026_04_12_01',
    batchNumber: overrides.batchNumber ?? 1,
    date: overrides.date || '2026-04-12',
    status: overrides.status || 'IN_PROGRESS',
    claimedByEmail:
      overrides.claimedByEmail !== undefined
        ? overrides.claimedByEmail
        : 'vidhii@solarithmdesign.com',
    claimedByName:
      overrides.claimedByName !== undefined
        ? overrides.claimedByName
        : 'Vidhii Patel',
    claimedAt:
      overrides.claimedAt !== undefined
        ? overrides.claimedAt
        : '2026-04-12T04:00:00.000Z',
    totalLeads: overrides.totalLeads ?? 1,
    remainingLeads: overrides.remainingLeads ?? 1,
    completedCallsCount: overrides.completedCallsCount ?? 0,
    leadIds: overrides.leadIds || [],
    createdAt: overrides.createdAt || '2026-04-12T03:00:00.000Z',
    ...overrides,
  };
}

describe('Manual Lead Reliability & Persistence (+ Add Lead)', () => {
  it('stamps full manual lead schema including IST date, repEmail, lastCalledBy, nextFollowUpDate, and active batch routing', () => {
    // 2026-04-11T20:00:00.000Z is 2026-04-12 01:30 IST (crosses midnight boundary into 2026-04-12 IST)
    const freshManual = buildManualLeadRecordPure({
      id: 'manual-fresh-1',
      companyName: '  SuryaGrid EPC Pvt Ltd  ',
      cleanedPrimaryPhone: '9825112233',
      formattedPrimaryPhone: '+91 98251 12233',
      initialStatus: 'FRESH',
      currentUser: {
        email: 'Vidhii@SolarithmDesign.com',
        name: 'Vidhii Kiran Patel (Sales)',
        isOwnerTier: false,
      },
      activeRepBatchId: 'BATCH_2026_04_12_01',
      nowIso: '2026-04-11T20:00:00.000Z',
    });

    assert.equal(freshManual.source, 'manual');
    assert.equal(freshManual.createdAt, '2026-04-11T20:00:00.000Z');
    assert.equal(freshManual.createdDateIST, '2026-04-12');
    assert.equal(freshManual.repEmail, 'vidhii@solarithmdesign.com');
    assert.equal(freshManual.assignedRepEmail, 'vidhii@solarithmdesign.com');
    assert.equal(freshManual.assignedRepName, 'Vidhii Kiran Patel');
    assert.equal(freshManual.lastCalledBy, 'Vidhii Kiran');
    assert.equal(freshManual.assignedBatchId, 'BATCH_2026_04_12_01');
    assert.equal(freshManual.callAttempts, 0);

    const proposalManual = buildManualLeadRecordPure({
      id: 'manual-prop-1',
      companyName: 'Apex Solar Energy',
      cleanedPrimaryPhone: '9825445566',
      formattedPrimaryPhone: '+91 98254 45566',
      initialStatus: 'PROPOSAL_SHARED',
      currentUser: {
        email: 'vidhii@solarithmdesign.com',
        name: 'Vidhii Patel',
        isOwnerTier: false,
      },
      activeRepBatchId: 'BATCH_2026_04_12_01',
      nowIso: '2026-04-12T06:00:00.000Z',
    });

    assert.equal(proposalManual.source, 'manual');
    assert.equal(proposalManual.status, 'PROPOSAL_SHARED');
    assert.equal(proposalManual.assignedBatchId, null);
    assert.equal(proposalManual.callAttempts, 1);
    assert.equal(proposalManual.nextFollowUpDate, '2026-04-14T06:00:00.000Z');
    assert.equal(proposalManual.createdDateIST, '2026-04-12');
    assert.ok(Array.isArray(proposalManual.callHistory));
    assert.equal(proposalManual.callHistory?.length, 1);
  });

  it('retries once automatically on transient mobile unavailable error and verifies document existence', async () => {
    const manualLead = buildManualLeadRecordPure({
      id: 'manual-retry-1',
      companyName: 'Kiran Renewables',
      cleanedPrimaryPhone: '9898001122',
      formattedPrimaryPhone: '+91 98980 01122',
      initialStatus: 'FRESH',
      currentUser: { email: 'vidhii@solarithmdesign.com', name: 'Vidhii Patel' },
      nowIso: '2026-04-12T05:00:00.000Z',
    });

    let writeAttempts = 0;
    let verifyAttempts = 0;
    let clearCalled = 0;
    let reportedErrors = 0;

    const saved = await persistSingleLeadToFirestore(manualLead, {
      retryDelayMs: 5,
      writeDoc: async () => {
        writeAttempts += 1;
        if (writeAttempts === 1) {
          const err = new Error(
            'Failed to get document because the client is offline.'
          ) as Error & { code?: string };
          err.code = 'unavailable';
          throw err;
        }
      },
      verifyDocExists: async () => {
        verifyAttempts += 1;
        return true;
      },
      reportError: () => {
        reportedErrors += 1;
      },
      clearError: () => {
        clearCalled += 1;
      },
    });

    assert.equal(writeAttempts, 2);
    assert.equal(verifyAttempts, 1);
    assert.equal(clearCalled, 1);
    assert.equal(reportedErrors, 0);
    assert.equal(saved.id, 'manual-retry-1');
  });

  it('reports error and throws when verification fails or cloud remains unavailable so modal never closes optimistically', async () => {
    const manualLead = buildManualLeadRecordPure({
      id: 'manual-fail-1',
      companyName: 'Offline Test Solar',
      cleanedPrimaryPhone: '9898003344',
      formattedPrimaryPhone: '+91 98980 03344',
      initialStatus: 'PROPOSAL_SHARED',
      currentUser: { email: 'vidhii@solarithmdesign.com', name: 'Vidhii Patel' },
      nowIso: '2026-04-12T05:00:00.000Z',
    });

    const reported: string[] = [];

    await assert.rejects(
      () =>
        persistSingleLeadToFirestore(manualLead, {
          retryDelayMs: 5,
          writeDoc: async () => {
            const err = new Error('Network unavailable') as Error & {
              code?: string;
            };
            err.code = 'unavailable';
            throw err;
          },
          verifyDocExists: async () => true,
          reportError: (_err, ctx) => {
            reported.push(ctx);
          },
          clearError: () => {},
        }),
      /Network unavailable/
    );

    assert.equal(reported.length, 1);
    assert.equal(reported[0], 'Save Lead to Cloud DB');

    // Also reject when write resolves but verification doc does not exist
    const reportedVerify: string[] = [];
    await assert.rejects(
      () =>
        persistSingleLeadToFirestore(manualLead, {
          retryDelayMs: 5,
          writeDoc: async () => {},
          verifyDocExists: async () => false,
          reportError: (_err, ctx) => {
            reportedVerify.push(ctx);
          },
          clearError: () => {},
        }),
      /verification did not confirm/i
    );
    assert.equal(reportedVerify.length, 1);
  });

  it('ignores legacy mock/synthetic records and blank values during duplicate detection', () => {
    const mockLead = makeLead({
      id: 'lead-101',
      companyName: 'SuryaVega Analytics Test Solar',
      phoneNumber: '9825099887',
    });
    const dupCheck = checkSingleLeadDuplicatePure(
      [mockLead],
      'SuryaVega Analytics Test Solar',
      '9825099887'
    );
    assert.equal(dupCheck, null);
  });

  it('protects manual leads from daily reset sweeps, batch partitioning, batch releases, duplicate sanitization, and selective import wipes', () => {
    const manualFresh = makeLead({
      id: 'manual-fresh-owned',
      companyName: 'Manual Owned Solar',
      source: 'manual',
      status: 'FRESH',
      assignedBatchId: 'BATCH_2026_04_11_01',
      repEmail: 'vidhii@solarithmdesign.com',
      assignedRepEmail: 'vidhii@solarithmdesign.com',
      assignedRepName: 'Vidhii Patel',
      lastCalledBy: 'Vidhii',
      createdByEmail: 'vidhii@solarithmdesign.com',
      createdDateIST: '2026-04-11',
    });

    const excelFresh = makeLead({
      id: 'excel-fresh-1',
      companyName: 'Excel Cold Pool Solar',
      source: 'excel',
      status: 'FRESH',
      assignedBatchId: 'BATCH_2026_04_11_01',
      repEmail: null,
      assignedRepEmail: 'vidhii@solarithmdesign.com',
      assignedRepName: 'Vidhii Patel',
      importBatchId: 'IMP_2026_04_11_100000',
    });

    const yesterdayBatch = makeBatch({
      batchId: 'BATCH_2026_04_11_01',
      date: '2026-04-11',
      status: 'IN_PROGRESS',
      claimedByEmail: 'vidhii@solarithmdesign.com',
      claimedByName: 'Vidhii Patel',
      leadIds: [manualFresh.id, excelFresh.id],
      totalLeads: 2,
      remainingLeads: 2,
    });

    // 1. Selective import wipe protection
    assert.equal(isLeadProtectedFromImportWipePure(manualFresh), true);
    assert.equal(isLeadProtectedFromImportWipePure(excelFresh), false);

    // 2. Stale sweep preserves manual lead ownership while clearing excel lead rep
    const sweep = autoSweepStaleBatchesAndReleaseLeadsPure(
      [manualFresh, excelFresh],
      [yesterdayBatch],
      '2026-04-12',
      '2026-04-12T04:00:00.000Z'
    );
    const sweptManual = sweep.sweptLeads.find((l) => l.id === manualFresh.id)!;
    const sweptExcel = sweep.sweptLeads.find((l) => l.id === excelFresh.id)!;
    assert.equal(sweptManual.repEmail, 'vidhii@solarithmdesign.com');
    assert.equal(sweptManual.assignedRepEmail, 'vidhii@solarithmdesign.com');
    assert.equal(sweptManual.assignedRepName, 'Vidhii Patel');
    assert.equal(sweptExcel.assignedRepEmail, null);

    // 3. Midnight reset preserves manual lead ownership
    const midnight = runMidnightResetPure(
      [yesterdayBatch],
      [manualFresh, excelFresh],
      '2026-04-12',
      '2026-04-12T00:05:00.000Z'
    );
    const midnightManual = midnight.updatedLeads.find((l) => l.id === manualFresh.id)!;
    assert.equal(midnightManual.repEmail, 'vidhii@solarithmdesign.com');
    assert.equal(midnightManual.assignedRepEmail, 'vidhii@solarithmdesign.com');
    assert.equal(midnightManual.assignedRepName, 'Vidhii Patel');

    // 4. Daily batch partitioning excludes manual rep-owned lead from cold-pool redistribution
    //    and routes it directly to Vidhii's active batch today if claimed
    const todayVidhiiBatch = makeBatch({
      batchId: 'BATCH_2026_04_12_01',
      batchNumber: 1,
      date: '2026-04-12',
      status: 'IN_PROGRESS',
      claimedByEmail: 'vidhii@solarithmdesign.com',
      claimedByName: 'Vidhii Patel',
      leadIds: [],
      totalLeads: 0,
      remainingLeads: 0,
    });
    const todayOtherBatch = makeBatch({
      batchId: 'BATCH_2026_04_12_02',
      batchNumber: 2,
      date: '2026-04-12',
      status: 'AVAILABLE',
      claimedByEmail: null,
      claimedByName: null,
      claimedAt: null,
      leadIds: [],
      totalLeads: 0,
      remainingLeads: 0,
    });

    const partitioned = partitionFreshLeadsEquallyForActiveRepsPure(
      [
        { ...manualFresh, assignedBatchId: null },
        { ...excelFresh, assignedBatchId: null, assignedRepEmail: null, assignedRepName: null },
      ],
      [todayVidhiiBatch, todayOtherBatch],
      2,
      '2026-04-12',
      '2026-04-12T05:00:00.000Z'
    );

    const partitionedManual = partitioned.updatedLeads.find(
      (l) => l.id === manualFresh.id
    )!;
    assert.equal(partitionedManual.assignedBatchId, 'BATCH_2026_04_12_01');
    assert.equal(partitionedManual.repEmail, 'vidhii@solarithmdesign.com');
    assert.equal(partitionedManual.assignedRepEmail, 'vidhii@solarithmdesign.com');

    // 5. Release batch & duplicate claim sanitization never strip manual lead ownership
    const released = releaseBatchClaimPure(
      'BATCH_2026_04_12_01',
      [
        {
          ...todayVidhiiBatch,
          leadIds: [manualFresh.id, excelFresh.id],
          totalLeads: 2,
          remainingLeads: 2,
        },
      ],
      [
        { ...manualFresh, assignedBatchId: 'BATCH_2026_04_12_01' },
        { ...excelFresh, assignedBatchId: 'BATCH_2026_04_12_01' },
      ],
      '2026-04-12T06:00:00.000Z'
    );
    const releasedManual = released.updatedLeads.find((l) => l.id === manualFresh.id)!;
    assert.equal(releasedManual.assignedRepEmail, 'vidhii@solarithmdesign.com');

    const dupSanitized = autoSanitizeDuplicateClaimedBatchesPure(
      [
        {
          ...todayVidhiiBatch,
          batchNumber: 1,
          completedCallsCount: 5,
        },
        {
          ...todayOtherBatch,
          batchId: 'BATCH_2026_04_12_02',
          batchNumber: 2,
          status: 'IN_PROGRESS',
          claimedByEmail: 'vidhii@solarithmdesign.com',
          claimedByName: 'Vidhii Patel',
          completedCallsCount: 0,
          leadIds: [manualFresh.id],
        },
      ],
      [{ ...manualFresh, assignedBatchId: 'BATCH_2026_04_12_02' }],
      '2026-04-12',
      '2026-04-12T06:00:00.000Z'
    );
    const dupManual = dupSanitized.updatedLeads.find((l) => l.id === manualFresh.id)!;
    assert.equal(dupManual.assignedRepEmail, 'vidhii@solarithmdesign.com');
  });

  it('surfaces unbatched manual FRESH leads immediately in rep queue, matches createdDateIST in TODAY filter, and supports Owner recovery filters', () => {
    const manualFreshUnbatched = makeLead({
      id: 'manual-unbatched-fresh',
      companyName: 'Direct Manual Fresh Solar',
      source: 'manual',
      status: 'FRESH',
      assignedBatchId: null,
      repEmail: 'vidhii@solarithmdesign.com',
      assignedRepEmail: null, // tests fallback to repEmail
      assignedRepName: null,
      lastCalledBy: 'Vidhii',
      createdByEmail: 'vidhii@solarithmdesign.com',
      createdAt: '2026-04-11T20:00:00.000Z', // 2026-04-12 01:30 IST
      createdDateIST: '2026-04-12',
      updatedAt: '2026-04-11T20:00:00.000Z',
    });

    const olderManualProposal = makeLead({
      id: 'manual-old-prop',
      companyName: 'Yesterday Manual Proposal Solar',
      source: 'manual',
      status: 'PROPOSAL_SHARED',
      assignedBatchId: null,
      repEmail: 'vidhii@solarithmdesign.com',
      assignedRepEmail: 'vidhii@solarithmdesign.com',
      createdAt: '2026-04-10T09:00:00.000Z',
      createdDateIST: '2026-04-10',
      updatedAt: '2026-04-10T09:00:00.000Z',
      nextFollowUpDate: '2026-04-12T09:00:00.000Z',
    });

    const excelLead = makeLead({
      id: 'excel-regular-1',
      companyName: 'Regular Excel Lead',
      source: 'excel',
      status: 'PROPOSAL_SHARED',
      assignedBatchId: 'BATCH_2026_04_12_01',
      importBatchId: 'IMP_2026_04_12_090000',
      createdAt: '2026-04-12T04:00:00.000Z',
      updatedAt: '2026-04-12T04:00:00.000Z',
    });

    // Helper checks
    assert.equal(isManualLeadRecordPure(manualFreshUnbatched), true);
    assert.equal(isManualLeadRecordPure(excelLead), false);
    assert.equal(isOrphanedOrUnbatchedManualLeadPure(manualFreshUnbatched), true);
    assert.equal(isOrphanedOrUnbatchedManualLeadPure(excelLead), false);

    // Date filter matches IST createdDateIST even when UTC date was previous day
    assert.equal(
      doesLeadMatchWorkspaceDateFilterPure(
        manualFreshUnbatched,
        { preset: 'TODAY' },
        '2026-04-12T05:00:00.000Z'
      ),
      true
    );

    // Sales rep (Vidhii) sees her unbatched manual FRESH lead in Today's Batch / Fresh even without claiming a batch
    const repFreshView = filterAndSortWorkspaceTableLeadsPure({
      leads: [manualFreshUnbatched, olderManualProposal, excelLead],
      batches: [],
      tab: 'FRESH',
      isOwner: false,
      userEmail: 'vidhii@solarithmdesign.com',
      todayDate: '2026-04-12',
      nowIso: '2026-04-12T05:00:00.000Z',
    });
    assert.deepEqual(
      repFreshView.filteredLeads.map((l) => l.id),
      ['manual-unbatched-fresh']
    );

    // Another sales rep (Nihal) must NOT see Vidhii's manual FRESH lead
    const otherRepFreshView = filterAndSortWorkspaceTableLeadsPure({
      leads: [manualFreshUnbatched, olderManualProposal, excelLead],
      batches: [],
      tab: 'FRESH',
      isOwner: false,
      userEmail: 'nihal@solarithmdesign.com',
      todayDate: '2026-04-12',
      nowIso: '2026-04-12T05:00:00.000Z',
    });
    assert.equal(otherRepFreshView.filteredLeads.length, 0);

    // Sales rep metric strip includes unbatched manual FRESH lead in batchLeadsRemaining
    const repMetrics = computeSalesRepMetricStripPure(
      [manualFreshUnbatched],
      [],
      'vidhii@solarithmdesign.com',
      { preset: 'TODAY' },
      '2026-04-12T05:00:00.000Z'
    );
    assert.equal(repMetrics.batchLeadsRemaining, 1);

    // Owner Recovery Sub-Filter: MANUAL_ONLY surfaces manual leads from prior days even when dateFilter is TODAY
    const ownerManualRecovery = filterAndSortWorkspaceTableLeadsPure({
      leads: [manualFreshUnbatched, olderManualProposal, excelLead],
      batches: [],
      tab: 'ALL_LEADS',
      isOwner: true,
      userEmail: 'tirth@solarithmdesign.com',
      todayDate: '2026-04-12',
      dateFilter: { preset: 'TODAY' },
      allLeadsSourceFilter: 'MANUAL_ONLY',
      nowIso: '2026-04-12T05:00:00.000Z',
    });
    assert.deepEqual(
      ownerManualRecovery.filteredLeads.map((l) => l.id).sort(),
      ['manual-old-prop', 'manual-unbatched-fresh']
    );

    // Owner Recovery Sub-Filter: ORPHANED_MANUAL surfaces unbatched manual leads cleanly
    const ownerOrphanRecovery = filterAndSortWorkspaceTableLeadsPure({
      leads: [manualFreshUnbatched, olderManualProposal, excelLead],
      batches: [],
      tab: 'ALL_LEADS',
      isOwner: true,
      userEmail: 'tirth@solarithmdesign.com',
      todayDate: '2026-04-12',
      dateFilter: { preset: 'TODAY' },
      allLeadsSourceFilter: 'ORPHANED_MANUAL',
      nowIso: '2026-04-12T05:00:00.000Z',
    });
    assert.deepEqual(
      ownerOrphanRecovery.filteredLeads.map((l) => l.id).sort(),
      ['manual-old-prop', 'manual-unbatched-fresh']
    );
  });
});
