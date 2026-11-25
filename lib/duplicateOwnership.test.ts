import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEAD_REVIVE_ACTIVE_STATUSES,
  PROTECTED_DUPLICATE_STATUSES,
  applyClaimOrUpdateExistingLeadPure,
  checkSingleLeadDuplicatePure,
  evaluateDuplicateOwnershipRulePure,
} from './leadStore';
import { BatchRecord, LeadRecord, LeadStatus } from './types';

function makeLead(overrides: Partial<LeadRecord> = {}): LeadRecord {
  return {
    id: 'lead-dup-1',
    companyName: 'Helios Solar Infra Pvt Ltd',
    companyNameNormalized: 'helios solar infra',
    phoneNumber: '9825011223',
    formattedPhone: '+91 98250 11223',
    altNumber: null,
    status: 'FRESH',
    assignedBatchId: null,
    assignedRepEmail: null,
    assignedRepName: null,
    repEmail: null,
    lastCalledBy: null,
    callAttempts: 0,
    didntReceiveCount: 0,
    switchOffCount: 0,
    createdAt: '2026-04-01T09:00:00.000Z',
    updatedAt: '2026-04-01T09:00:00.000Z',
    ...overrides,
  };
}

const KRINA = {
  email: 'krinadhami.10@solarithmdesign.com',
  name: 'Krina Dhami',
  isOwnerTier: false,
};

const HASTI = {
  email: 'hastisavani.07@solarithmdesign.com',
  name: 'Hasti Savani',
  isOwnerTier: false,
};

const OWNER = {
  email: 'tirth@solarithmdesign.com',
  name: 'Tirth Patel',
  isOwnerTier: true,
};

test('Duplicate detection matches normalized last-10 phone digits and lowercased company name', () => {
  const existing = makeLead({
    companyName: 'SunPeak Energy LLP',
    companyNameNormalized: 'sunpeak energy',
    phoneNumber: '9876543210',
    altNumber: '9123456789',
  });

  // Matches primary phone even with +91 / formatting
  const byPhone = checkSingleLeadDuplicatePure(
    {
      companyName: 'Completely Different Co',
      cleanedPrimaryPhone: '+91 98765-43210',
    },
    [existing]
  );
  assert.ok(byPhone);
  assert.equal(byPhone.matchType, 'PRIMARY_PHONE');
  assert.equal(byPhone.lead.id, existing.id);

  // Matches alt phone
  const byAlt = checkSingleLeadDuplicatePure(
    {
      companyName: 'Another Co',
      cleanedPrimaryPhone: '09123456789',
    },
    [existing]
  );
  assert.ok(byAlt);
  assert.equal(byAlt.matchType, 'PRIMARY_PHONE');

  // Matches exact trimmed lowercased company name even without phone
  const byCompany = checkSingleLeadDuplicatePure(
    {
      companyName: '  sunpeak energy llp  ',
      cleanedPrimaryPhone: '9999988888',
    },
    [existing]
  );
  assert.ok(byCompany);
  assert.equal(byCompany.matchType, 'COMPANY_NAME');
});

test('Case A: Protected statuses owned by another rep or Owner Queue are strictly blocked', () => {
  const protectedStatuses: LeadStatus[] = [
    'PROPOSAL_SHARED',
    'INTERESTED',
    'FUTURE_REQUIREMENT',
    'NOT_A_SOLAR_COMPANY',
    'CLOSED_WON',
  ];

  for (const status of protectedStatuses) {
    assert.equal(PROTECTED_DUPLICATE_STATUSES.has(status), true);

    const lead = makeLead({
      status,
      repEmail: KRINA.email,
      assignedRepEmail: KRINA.email,
      assignedRepName: KRINA.name,
      lastCalledBy: KRINA.name,
    });

    const result = evaluateDuplicateOwnershipRulePure({
      existingLead: lead,
      currentUser: HASTI,
    });

    assert.equal(result.kind, 'CASE_A_BLOCKED_OTHER_OWNER', `Expected block for ${status}`);
    assert.equal(result.canClaim, false);
    assert.equal(result.canOpenExistingDrawer, false);
    assert.equal(result.bannerTone, 'red');
    assert.match(result.bannerMessage, /Cannot be claimed/i);
  }
});

test('Case A: Same rep owning PROPOSAL_SHARED / FUTURE_REQUIREMENT / NOT_A_SOLAR_COMPANY opens Call Update Drawer without duplicate', () => {
  for (const status of ['PROPOSAL_SHARED', 'FUTURE_REQUIREMENT', 'NOT_A_SOLAR_COMPANY'] as LeadStatus[]) {
    const lead = makeLead({
      status,
      repEmail: KRINA.email,
      assignedRepEmail: KRINA.email,
      assignedRepName: KRINA.name,
      lastCalledBy: KRINA.name,
    });

    const result = evaluateDuplicateOwnershipRulePure({
      existingLead: lead,
      currentUser: KRINA,
    });

    assert.equal(result.kind, 'CASE_A_SAME_REP_OPEN_DRAWER');
    assert.equal(result.canClaim, false);
    assert.equal(result.canOpenExistingDrawer, true);
    assert.equal(result.bannerTone, 'blue');
  }

  // Owner opening an INTERESTED lead in Owner Queue also gets Open Drawer
  const ownerInterested = evaluateDuplicateOwnershipRulePure({
    existingLead: makeLead({
      status: 'INTERESTED',
      repEmail: KRINA.email,
      assignedRepEmail: KRINA.email,
      assignedRepName: KRINA.name,
    }),
    currentUser: OWNER,
  });
  assert.equal(ownerInterested.kind, 'CASE_A_SAME_REP_OPEN_DRAWER');
  assert.equal(ownerInterested.canOpenExistingDrawer, true);
});

test('Case B: DIDNT_RECEIVE and SWITCH_OFF are immediately claimable regardless of prior rep or active 48h cooldown', () => {
  for (const status of ['DIDNT_RECEIVE', 'SWITCH_OFF'] as LeadStatus[]) {
    const lead = makeLead({
      status,
      repEmail: KRINA.email,
      assignedRepEmail: KRINA.email,
      assignedRepName: KRINA.name,
      lastCalledBy: KRINA.name,
      assignedBatchId: 'batch-2026-04-10-1',
      cooldownUntil: '2026-04-12T10:00:00.000Z',
      callAttempts: 1,
      didntReceiveCount: status === 'DIDNT_RECEIVE' ? 1 : 0,
      switchOffCount: status === 'SWITCH_OFF' ? 1 : 0,
    });

    const evaluation = evaluateDuplicateOwnershipRulePure({
      existingLead: lead,
      currentUser: HASTI,
    });

    assert.equal(evaluation.kind, 'CASE_B_CLAIMABLE_UNREACHABLE');
    assert.equal(evaluation.canClaim, true);
    assert.equal(evaluation.requiresExplicitStatusSelection, true);
    assert.match(evaluation.bannerMessage, /Existing lead found/i);

    // Apply claim -> updates existing document in place, transfers ownership, clears cooldown & batch, increments callAttempts
    const claimed = applyClaimOrUpdateExistingLeadPure(lead, {
      newStatus: 'PROPOSAL_SHARED',
      currentUser: HASTI,
      noteText: 'Connected on follow-up, shared 100kW proposal',
      nowIso: '2026-04-10T12:00:00.000Z',
      clearCooldown: true,
    });

    assert.equal(claimed.id, lead.id);
    assert.equal(claimed.status, 'PROPOSAL_SHARED');
    assert.equal(claimed.repEmail, HASTI.email);
    assert.equal(claimed.assignedRepEmail, HASTI.email);
    assert.equal(claimed.lastCalledBy, 'Hasti Savani');
    assert.equal(claimed.assignedBatchId, null);
    assert.equal(claimed.cooldownUntil, null);
    assert.equal(claimed.callAttempts, 2);
    assert.ok(claimed.nextFollowUpDate);
  }
});

test('Case C: FRESH in another rep active batch today is blocked; unassigned FRESH is claimable', () => {
  const today = '2026-04-10';
  const lead = makeLead({
    id: 'lead-fresh-99',
    status: 'FRESH',
    assignedBatchId: 'BATCH_2026_04_10_1',
  });

  const batches: BatchRecord[] = [
    {
      batchId: 'BATCH_2026_04_10_1',
      batchNumber: 1,
      date: today,
      status: 'IN_PROGRESS',
      claimedByEmail: KRINA.email,
      claimedByName: KRINA.name,
      claimedAt: '2026-04-10T09:00:00.000Z',
      leadIds: ['lead-fresh-99'],
      totalLeads: 1,
      completedLeads: 0,
      createdAt: '2026-04-10T08:00:00.000Z',
      updatedAt: '2026-04-10T09:00:00.000Z',
    },
  ];

  // Blocked for Hasti because Krina owns Batch #1 today
  const blockedForHasti = evaluateDuplicateOwnershipRulePure({
    existingLead: lead,
    currentUser: HASTI,
    batches,
    todayDate: today,
  });
  assert.equal(blockedForHasti.kind, 'CASE_C_FRESH_BLOCKED_OTHER_BATCH');
  assert.equal(blockedForHasti.canClaim, false);
  assert.equal(blockedForHasti.bannerTone, 'red');

  // Claimable for Krina (her own batch) or when batch is AVAILABLE/unassigned
  const availableBatch: BatchRecord[] = [
    {
      ...batches[0],
      status: 'AVAILABLE',
      claimedByEmail: null,
      claimedByName: null,
    },
  ];
  const claimableUnassigned = evaluateDuplicateOwnershipRulePure({
    existingLead: lead,
    currentUser: HASTI,
    batches: availableBatch,
    todayDate: today,
  });
  assert.equal(claimableUnassigned.kind, 'CASE_C_FRESH_CLAIMABLE_UNASSIGNED');
  assert.equal(claimableUnassigned.canClaim, true);
});

test('Case C: NOT_INTERESTED and DEAD_LEAD allow claiming ONLY with explicit active status', () => {
  for (const status of ['NOT_INTERESTED', 'DEAD_LEAD', 'LEAD_LOST', 'DIDNT_RECEIVE_DEAD'] as LeadStatus[]) {
    const lead = makeLead({
      status,
      repEmail: KRINA.email,
      assignedRepEmail: KRINA.email,
      assignedRepName: KRINA.name,
    });

    const result = evaluateDuplicateOwnershipRulePure({
      existingLead: lead,
      currentUser: HASTI,
    });

    assert.equal(result.kind, 'CASE_C_DEAD_REQUIRES_ACTIVE_STATUS');
    assert.equal(result.canClaim, true);
    assert.equal(result.requiresExplicitStatusSelection, true);
    assert.deepEqual(result.allowedClaimStatuses, DEAD_REVIVE_ACTIVE_STATUSES);
    assert.deepEqual(result.allowedClaimStatuses, [
      'PROPOSAL_SHARED',
      'INTERESTED',
      'FUTURE_REQUIREMENT',
      'NOT_A_SOLAR_COMPANY',
    ]);
  }
});
