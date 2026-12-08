'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  X,
  Phone,
  Building2,
  AlertTriangle,
  CheckCircle2,
  MapPin,
  Mail,
  Plus,
  ShieldAlert,
  UserCheck,
  Clock,
  ExternalLink,
  RefreshCw,
} from 'lucide-react';
import { BatchRecord, LeadRecord, LeadStatus } from '@/lib/types';
import { sanitizePhoneNumber } from '@/lib/phoneSanitizer';
import {
  SingleLeadDuplicateMatch,
  applyClaimOrUpdateExistingLeadPure,
  buildManualLeadRecordPure,
  checkSingleLeadDuplicateInFirestore,
  checkSingleLeadDuplicatePure,
  evaluateDuplicateOwnershipRulePure,
  formatLeadStatusDisplayLabel,
} from '@/lib/leadStore';
import { sanitizeFirestorePayload } from '@/lib/firestoreSanitizer';
import { areRepEmailsEquivalentPure } from '@/lib/dailyStatsService';
import { getTodayIstDateString } from '@/types/batch';

interface AddLeadModalProps {
  isOpen: boolean;
  onClose: () => void;
  existingLeads: LeadRecord[];
  batches?: BatchRecord[];
  isOwnerTier?: boolean;
  currentUser?: {
    email: string;
    name: string;
    role?: string;
    isOwnerTier?: boolean;
    isSalesTier?: boolean;
  } | null;
  onCreateLead: (lead: LeadRecord, isOverwrite?: boolean) => Promise<void> | void;
  onOpenExistingLeadInDrawer?: (lead: LeadRecord) => void;
}

const INITIAL_STATUS_OPTIONS: { value: LeadStatus; label: string }[] = [
  { value: 'FRESH', label: 'FRESH (Active Queue)' },
  { value: 'PROPOSAL_SHARED', label: 'PROPOSAL_SHARED (+2d Follow-Up)' },
  { value: 'INTERESTED', label: 'INTERESTED (Owner Closing Queue)' },
  { value: 'FUTURE_REQUIREMENT', label: 'FUTURE_REQUIREMENT (+30d Follow-Up)' },
  { value: 'NOT_INTERESTED', label: 'NOT_INTERESTED' },
  { value: 'DIDNT_RECEIVE', label: 'DIDNT_RECEIVE (+48h Cooldown)' },
  { value: 'SWITCH_OFF', label: 'SWITCH_OFF (+48h Cooldown)' },
  { value: 'NOT_A_SOLAR_COMPANY', label: 'NOT_A_SOLAR_COMPANY' },
];

export function AddLeadModal({
  isOpen,
  onClose,
  existingLeads,
  batches = [],
  isOwnerTier = true,
  currentUser = null,
  onCreateLead,
  onOpenExistingLeadInDrawer,
}: AddLeadModalProps) {
  const [companyName, setCompanyName] = useState('');
  const [phoneInput, setPhoneInput] = useState('');
  const [altPhoneInput, setAltPhoneInput] = useState('');
  const [stateVal, setStateVal] = useState('');
  const [cityVal, setCityVal] = useState('');
  const [emailVal, setEmailVal] = useState('');
  const [initialStatus, setInitialStatus] = useState<LeadStatus>(
    isOwnerTier ? 'FRESH' : 'PROPOSAL_SHARED'
  );
  const [notesVal, setNotesVal] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [isCheckingDuplicate, setIsCheckingDuplicate] = useState(false);
  const [isSavingToCloud, setIsSavingToCloud] = useState(false);
  const [firestoreBlurDuplicate, setFirestoreBlurDuplicate] =
    useState<SingleLeadDuplicateMatch | null>(null);

  // Scoped to the currently matched duplicate lead ID so switching duplicates resets cleanly without useEffect setState
  const [claimStatusSelection, setClaimStatusSelection] = useState<{
    leadId: string;
    status: LeadStatus | '';
  }>({ leadId: '', status: '' });

  const sanitizedPrimary = useMemo(() => sanitizePhoneNumber(phoneInput), [phoneInput]);
  const sanitizedAlt = useMemo(
    () => (altPhoneInput.trim() ? sanitizePhoneNumber(altPhoneInput) : null),
    [altPhoneInput]
  );

  const cleanPrimary10 = sanitizedPrimary.isValid ? sanitizedPrimary.cleaned : '';
  const formattedPrimary = sanitizedPrimary.isValid ? sanitizedPrimary.formatted : '';
  const cleanAlt10 = sanitizedAlt?.isValid ? sanitizedAlt.cleaned : null;
  const formattedAlt = sanitizedAlt?.isValid ? sanitizedAlt.formatted : null;
  const trimmedCompany = companyName.trim();

  // Real-time in-memory duplicate check on normalized phone (last 10 digits) or normalized company name
  const localDuplicateMatch = useMemo(() => {
    return checkSingleLeadDuplicatePure(
      {
        companyName: trimmedCompany,
        cleanedPrimaryPhone: cleanPrimary10,
        formattedPrimaryPhone: formattedPrimary,
        cleanedAltPhone: cleanAlt10,
        formattedAltPhone: formattedAlt,
      },
      existingLeads
    );
  }, [
    trimmedCompany,
    cleanPrimary10,
    formattedPrimary,
    cleanAlt10,
    formattedAlt,
    existingLeads,
  ]);

  const activeDuplicateMatch = firestoreBlurDuplicate || localDuplicateMatch;
  const activeDuplicateLeadId = activeDuplicateMatch?.lead.id || '';

  const selectedClaimStatus: LeadStatus | '' =
    claimStatusSelection.leadId === activeDuplicateLeadId
      ? claimStatusSelection.status
      : '';

  const todayIst = getTodayIstDateString();

  // Identify creating rep's active claimed batch today (if any) so manual FRESH leads route directly into it
  const activeRepTodayBatchId = useMemo(() => {
    if (!currentUser?.email) return null;
    const matched = batches.find(
      (b) =>
        b.date === todayIst &&
        b.status === 'IN_PROGRESS' &&
        b.claimedByEmail &&
        areRepEmailsEquivalentPure(
          b.claimedByEmail,
          currentUser.email,
          b.claimedByName,
          currentUser.name
        )
    );
    return matched?.batchId || null;
  }, [batches, todayIst, currentUser]);

  const duplicateEvaluation = useMemo(() => {
    if (!activeDuplicateMatch) return null;
    return evaluateDuplicateOwnershipRulePure({
      existingLead: activeDuplicateMatch.lead,
      currentUser: currentUser
        ? {
            email: currentUser.email,
            name: currentUser.name,
            isOwnerTier: currentUser.isOwnerTier ?? isOwnerTier,
          }
        : null,
      batches,
      todayDate: todayIst,
    });
  }, [activeDuplicateMatch, currentUser, isOwnerTier, batches, todayIst]);

  /**
   * Live Firestore duplicate lookup against reachDb/leads triggered on 300ms debounce,
   * input blur, and strictly awaited before any new lead creation.
   */
  const runFirestoreDuplicateCheck = useCallback(async (): Promise<SingleLeadDuplicateMatch | null> => {
    if (!cleanPrimary10 && !cleanAlt10 && trimmedCompany.length < 3) {
      setFirestoreBlurDuplicate(null);
      return null;
    }

    setIsCheckingDuplicate(true);
    try {
      const match = await checkSingleLeadDuplicateInFirestore(
        {
          companyName: trimmedCompany,
          cleanedPrimaryPhone: cleanPrimary10,
          formattedPrimaryPhone: formattedPrimary,
          cleanedAltPhone: cleanAlt10,
          formattedAltPhone: formattedAlt,
        },
        existingLeads
      );
      setFirestoreBlurDuplicate(match);
      return match;
    } finally {
      setIsCheckingDuplicate(false);
    }
  }, [
    cleanPrimary10,
    cleanAlt10,
    trimmedCompany,
    formattedPrimary,
    formattedAlt,
    existingLeads,
  ]);

  // Debounced (300ms) live duplicate check against reachDb/leads
  useEffect(() => {
    if (!isOpen || isSavingToCloud) return;
    if (!cleanPrimary10 && !cleanAlt10 && trimmedCompany.length < 3) {
      return;
    }

    const timer = setTimeout(() => {
      void runFirestoreDuplicateCheck();
    }, 300);

    return () => clearTimeout(timer);
  }, [
    isOpen,
    isSavingToCloud,
    cleanPrimary10,
    cleanAlt10,
    trimmedCompany,
    runFirestoreDuplicateCheck,
  ]);

  if (!isOpen) return null;

  const resetAndClose = () => {
    setCompanyName('');
    setPhoneInput('');
    setAltPhoneInput('');
    setStateVal('');
    setCityVal('');
    setEmailVal('');
    setInitialStatus(isOwnerTier ? 'FRESH' : 'PROPOSAL_SHARED');
    setNotesVal('');
    setFormError(null);
    setFirestoreBlurDuplicate(null);
    setClaimStatusSelection({ leadId: '', status: '' });
    onClose();
  };

  // Case A (Same Rep / Owner): Open existing lead directly in Call Update Drawer without creating a duplicate
  const handleOpenExistingInDrawer = () => {
    if (!activeDuplicateMatch || isSavingToCloud) return;
    const targetLead = activeDuplicateMatch.lead;
    resetAndClose();
    if (onOpenExistingLeadInDrawer) {
      onOpenExistingLeadInDrawer(targetLead);
    }
  };

  // Case B (DIDNT_RECEIVE / SWITCH_OFF) & Case C (Unassigned FRESH / Dead Revival):
  // Claim & update existing reachDb document in place — strictly await Cloud DB confirmation before closing.
  const handleClaimExistingLead = async (openDrawerAfterClaim = false) => {
    if (isSavingToCloud) return;
    setFormError(null);
    if (!activeDuplicateMatch || !duplicateEvaluation) return;

    if (!duplicateEvaluation.canClaim) {
      setFormError(duplicateEvaluation.bannerMessage);
      return;
    }

    const chosenStatus = selectedClaimStatus;
    if (
      !chosenStatus ||
      !duplicateEvaluation.allowedClaimStatuses.includes(chosenStatus)
    ) {
      setFormError(
        duplicateEvaluation.kind === 'CASE_C_DEAD_REQUIRES_ACTIVE_STATUS'
          ? 'Please select a new active status (Proposal Shared, Interested, Future Requirement, or Not a Solar Company) before claiming.'
          : 'Please select a new call status before claiming this lead.'
      );
      return;
    }

    const actorUser = {
      email: currentUser?.email
        ? currentUser.email.toLowerCase().trim()
        : 'owner@solarithmdesign.com',
      name: currentUser?.name
        ? currentUser.name.split(' (')[0].trim()
        : 'Solarithm Member',
    };

    const isClaimingUnreachable =
      duplicateEvaluation.kind === 'CASE_B_CLAIMABLE_UNREACHABLE';

    const updatedLead = sanitizeFirestorePayload(
      applyClaimOrUpdateExistingLeadPure(activeDuplicateMatch.lead, {
        newStatus: chosenStatus,
        currentUser: actorUser,
        noteText: notesVal,
        altNumber: cleanAlt10,
        state: stateVal.trim() || undefined,
        city: cityVal.trim() || undefined,
        email: emailVal.trim() || undefined,
        nowIso: new Date().toISOString(),
        clearCooldown:
          isClaimingUnreachable ||
          (chosenStatus !== 'DIDNT_RECEIVE' && chosenStatus !== 'SWITCH_OFF'),
      })
    );

    setIsSavingToCloud(true);
    try {
      // Strictly wait for reachDb server confirmation before closing modal or clearing inputs
      await onCreateLead(updatedLead, true);
      resetAndClose();

      if (openDrawerAfterClaim && onOpenExistingLeadInDrawer) {
        onOpenExistingLeadInDrawer(updatedLead);
      }
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Cloud save failed on slow network. Your entered details are still preserved — please tap retry.';
      setFormError(`Could not save to Cloud DB: ${msg}`);
    } finally {
      setIsSavingToCloud(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSavingToCloud) return;
    setFormError(null);

    if (!trimmedCompany) {
      setFormError('Company Name is mandatory.');
      return;
    }

    if (!sanitizedPrimary.isValid) {
      setFormError(
        sanitizedPrimary.error || 'Please enter a valid 10-digit Indian mobile number.'
      );
      return;
    }

    if (sanitizedAlt && !sanitizedAlt.isValid) {
      setFormError(`Alternative Number invalid: ${sanitizedAlt.error}`);
      return;
    }

    setIsSavingToCloud(true);
    try {
      // Strict duplicate check against reachDb/leads before creating any document
      const liveMatch = activeDuplicateMatch || (await runFirestoreDuplicateCheck());
      if (liveMatch) {
        setFormError(
          'Existing lead detected in Solarithm Reach. Duplicate creation is strictly blocked — review the ownership notice above.'
        );
        return;
      }

      const newLead = buildManualLeadRecordPure({
        companyName: trimmedCompany,
        cleanedPrimaryPhone: sanitizedPrimary.cleaned,
        formattedPrimaryPhone: sanitizedPrimary.formatted,
        cleanedAltPhone: sanitizedAlt?.isValid ? sanitizedAlt.cleaned : null,
        state: stateVal.trim() || null,
        city: cityVal.trim() || null,
        email: emailVal.trim() || null,
        initialStatus,
        notes: notesVal,
        currentUser: currentUser
          ? {
              email: currentUser.email,
              name: currentUser.name,
              isOwnerTier: currentUser.isOwnerTier ?? isOwnerTier,
            }
          : null,
        isOwnerTier,
        activeRepBatchId: activeRepTodayBatchId,
        nowIso: new Date().toISOString(),
      });

      // STRICT SERVER-CONFIRMED SAVE: Do NOT close modal or reset inputs until Cloud DB resolves & verifies!
      await onCreateLead(newLead, false);
      resetAndClose();
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Cloud save failed due to network error. Your form data has been kept intact — please retry.';
      setFormError(`Cloud Save Failed (Data Preserved): ${msg}`);
    } finally {
      setIsSavingToCloud(false);
    }
  };

  const existingCollisionLead = activeDuplicateMatch?.lead || null;
  const lastCalledRaw =
    existingCollisionLead?.lastCalled || existingCollisionLead?.lastCalledDate || null;
  const lastCalledLabel = lastCalledRaw ? lastCalledRaw.slice(0, 10) : 'Never';

  const isHardBlocked = Boolean(
    duplicateEvaluation &&
      !duplicateEvaluation.canClaim &&
      !duplicateEvaluation.canOpenExistingDrawer
  );

  const toneStyles =
    duplicateEvaluation?.bannerTone === 'red'
      ? {
          card: 'bg-red-500/[0.08] border-red-500/40',
          divider: 'border-red-500/20',
          badge: 'border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300',
          icon: 'text-red-500',
          banner:
            'bg-red-500/10 border-red-500/35 text-red-700 dark:text-red-300',
        }
      : duplicateEvaluation?.bannerTone === 'blue'
      ? {
          card: 'bg-blue-500/[0.07] border-blue-500/35',
          divider: 'border-blue-500/20',
          badge: 'border-blue-500/40 bg-blue-500/15 text-blue-700 dark:text-blue-300',
          icon: 'text-blue-500',
          banner:
            'bg-blue-500/10 border-blue-500/30 text-blue-800 dark:text-blue-200',
        }
      : {
          card: 'bg-amber-500/[0.08] border-amber-500/35',
          divider: 'border-amber-500/20',
          badge: 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300',
          icon: 'text-amber-500',
          banner:
            'bg-amber-500/10 border-amber-500/30 text-amber-900 dark:text-amber-200',
        };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="add-lead-modal-title"
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-black/70 backdrop-blur-xs"
    >
      <div className="w-full h-full sm:h-auto sm:max-h-[92vh] sm:w-full sm:max-w-lg bg-white dark:bg-[#12151C] sm:border border-slate-200 dark:border-white/10 sm:rounded-xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-4 sm:px-5 py-3.5 border-b border-slate-200 dark:border-white/10 shrink-0">
          <div className="min-w-0 pr-2">
            <h2
              id="add-lead-modal-title"
              className="text-sm font-semibold text-slate-900 dark:text-white tracking-tight"
            >
              Add Single Solar Lead
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              Cloud-confirmed persistence &amp; status-locked duplicate protection
            </p>
          </div>
          <button
            type="button"
            disabled={isSavingToCloud}
            onClick={resetAndClose}
            aria-label="Close modal"
            className="p-1.5 rounded text-slate-400 hover:text-slate-700 dark:hover:text-white transition-colors cursor-pointer shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 flex flex-col justify-between"
          noValidate
        >
          <div className="space-y-4">
            {/* Mandatory: Company Name */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label
                  htmlFor="single-company-name"
                  className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
                >
                  Company Name <span className="text-red-500">*</span>
                </label>
                {isCheckingDuplicate && !isSavingToCloud && (
                  <span className="text-[10px] font-mono text-slate-400 flex items-center gap-1">
                    <RefreshCw className="w-3 h-3 animate-spin" />
                    Checking duplicates...
                  </span>
                )}
              </div>
              <div className="relative">
                <Building2 className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="single-company-name"
                  data-testid="single-company-name-input"
                  type="text"
                  required
                  disabled={isSavingToCloud}
                  value={companyName}
                  onChange={(e) => {
                    setCompanyName(e.target.value);
                    setFirestoreBlurDuplicate(null);
                    if (formError) setFormError(null);
                  }}
                  onBlur={() => void runFirestoreDuplicateCheck()}
                  placeholder="e.g., Surya Kiran Textiles Pvt Ltd"
                  className="w-full pl-9 pr-3 py-2 rounded bg-slate-50 dark:bg-[#0B0D12] border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-[#E5B842] disabled:opacity-60"
                />
              </div>
            </div>

            {/* Mandatory: Phone Number with Real-Time Sanitizer Preview */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label
                  htmlFor="single-phone-input"
                  className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
                >
                  Phone Number <span className="text-red-500">*</span>
                </label>
                {phoneInput.trim() && (
                  <span
                    data-testid="single-phone-sanitized-status"
                    className={`text-[11px] font-mono ${
                      sanitizedPrimary.isValid
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    {sanitizedPrimary.isValid
                      ? `Normalized: ${sanitizedPrimary.formatted} (${sanitizedPrimary.cleaned})`
                      : sanitizedPrimary.error}
                  </span>
                )}
              </div>
              <div className="relative">
                <Phone className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="single-phone-input"
                  data-testid="single-phone-input"
                  type="text"
                  required
                  disabled={isSavingToCloud}
                  value={phoneInput}
                  onChange={(e) => {
                    setPhoneInput(e.target.value);
                    setFirestoreBlurDuplicate(null);
                    if (formError) setFormError(null);
                  }}
                  onBlur={() => void runFirestoreDuplicateCheck()}
                  placeholder="e.g., +91 98250-11223 or 9825011223"
                  className="w-full pl-9 pr-3 py-2 rounded bg-slate-50 dark:bg-[#0B0D12] border border-slate-200 dark:border-white/10 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:border-[#E5B842] disabled:opacity-60"
                />
              </div>
            </div>

            {/* Duplicate Detection & Status-Locked Ownership Evaluation Panel */}
            {activeDuplicateMatch && existingCollisionLead && duplicateEvaluation && (
              <div
                role="alert"
                data-testid="existing-lead-collision-card"
                data-collision-kind={duplicateEvaluation.kind}
                className={`p-3.5 rounded-xl border text-xs space-y-3 ${toneStyles.card}`}
              >
                {/* Header & Existing Lead Status Badge */}
                <div
                  className={`flex items-start justify-between gap-2 border-b pb-2.5 ${toneStyles.divider}`}
                >
                  <div className="flex items-start gap-2 min-w-0">
                    {duplicateEvaluation.bannerTone === 'red' ? (
                      <ShieldAlert
                        className={`w-4 h-4 shrink-0 mt-0.5 ${toneStyles.icon}`}
                      />
                    ) : (
                      <AlertTriangle
                        className={`w-4 h-4 shrink-0 mt-0.5 ${toneStyles.icon}`}
                      />
                    )}
                    <div className="min-w-0">
                      <div className="font-bold text-slate-900 dark:text-white truncate">
                        Existing Lead Detected: {existingCollisionLead.companyName}
                      </div>
                      <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-0.5">
                        {activeDuplicateMatch.reason}
                      </p>
                    </div>
                  </div>
                  <span
                    data-testid="collision-lead-status-badge"
                    className={`px-2 py-0.5 rounded border font-mono text-[10px] font-bold shrink-0 ${toneStyles.badge}`}
                  >
                    {duplicateEvaluation.statusDisplayLabel}
                  </span>
                </div>

                {/* Metadata Grid: Current Owner & Last Called Date */}
                <div
                  className={`grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] font-mono bg-white/70 dark:bg-[#0B0D12]/80 p-2.5 rounded-lg border ${toneStyles.divider}`}
                >
                  <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300 min-w-0">
                    <UserCheck className={`w-3.5 h-3.5 shrink-0 ${toneStyles.icon}`} />
                    <span className="text-slate-500 shrink-0">Owner:</span>
                    <span
                      data-testid="collision-assigned-rep"
                      className="font-semibold text-slate-900 dark:text-white truncate"
                    >
                      {duplicateEvaluation.ownerDisplayLabel}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 text-slate-700 dark:text-slate-300">
                    <Clock className={`w-3.5 h-3.5 shrink-0 ${toneStyles.icon}`} />
                    <span className="text-slate-500 shrink-0">Last Called:</span>
                    <span
                      data-testid="collision-last-called-date"
                      className="font-semibold text-slate-900 dark:text-white"
                    >
                      {lastCalledLabel}
                    </span>
                  </div>
                </div>

                {/* Primary Ownership Rule Banner */}
                <div
                  data-testid="collision-ownership-banner"
                  className={`p-2.5 rounded-lg border text-xs leading-relaxed font-medium ${toneStyles.banner}`}
                >
                  {duplicateEvaluation.bannerMessage}
                </div>

                {/* CASE A (Same Rep / Owner): Open directly in Call Update Drawer */}
                {duplicateEvaluation.canOpenExistingDrawer && (
                  <div
                    data-testid="collision-same-rep-drawer-action"
                    className="flex justify-end pt-0.5"
                  >
                    <button
                      type="button"
                      disabled={isSavingToCloud}
                      data-testid="open-existing-lead-drawer-btn"
                      onClick={handleOpenExistingInDrawer}
                      className="w-full sm:w-auto px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-semibold text-xs transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                      <span>Open &amp; Update in Call Update Drawer</span>
                    </button>
                  </div>
                )}

                {/* CASE B (Unreachable) & CASE C (Unassigned FRESH or Dead Lead Revival) */}
                {duplicateEvaluation.canClaim && (
                  <div
                    data-testid="collision-claim-panel"
                    className="space-y-2.5 pt-0.5"
                  >
                    <div>
                      <label
                        htmlFor="claim-new-call-status"
                        className="block text-[11px] font-semibold text-slate-700 dark:text-slate-200 mb-1"
                      >
                        {duplicateEvaluation.kind === 'CASE_C_DEAD_REQUIRES_ACTIVE_STATUS'
                          ? 'Select New Active Status to Claim'
                          : 'Select New Call Status to Claim'}{' '}
                        <span className="text-red-500">*</span>
                      </label>
                      <select
                        id="claim-new-call-status"
                        data-testid="claim-new-status-select"
                        disabled={isSavingToCloud}
                        value={selectedClaimStatus}
                        onChange={(e) => {
                          setClaimStatusSelection({
                            leadId: activeDuplicateLeadId,
                            status: e.target.value as LeadStatus | '',
                          });
                          if (formError) setFormError(null);
                        }}
                        className="w-full px-2.5 py-2 rounded-lg bg-white dark:bg-[#0B0D12] border border-slate-300 dark:border-white/15 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:border-[#E5B842] disabled:opacity-60"
                      >
                        <option value="">-- Choose new call status --</option>
                        {duplicateEvaluation.allowedClaimStatuses.map((st) => (
                          <option key={st} value={st}>
                            {formatLeadStatusDisplayLabel(st)} ({st})
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-end gap-2">
                      {onOpenExistingLeadInDrawer && (
                        <button
                          type="button"
                          data-testid="claim-and-open-drawer-btn"
                          disabled={!selectedClaimStatus || isSavingToCloud}
                          onClick={() => void handleClaimExistingLead(true)}
                          className="px-3 py-2 rounded-lg border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-amber-800 dark:text-amber-300 font-semibold text-xs transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                        >
                          {isSavingToCloud ? (
                            <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
                          ) : (
                            <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span>
                            {isSavingToCloud ? 'Saving to Cloud...' : 'Claim & Open Drawer'}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid="claim-and-update-existing-lead-btn"
                        disabled={!selectedClaimStatus || isSavingToCloud}
                        onClick={() => void handleClaimExistingLead(false)}
                        className="px-3.5 py-2 rounded-lg bg-[#7C6328] hover:bg-[#8F722E] text-white font-semibold text-xs transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                      >
                        {isSavingToCloud && (
                          <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
                        )}
                        <span>
                          {isSavingToCloud
                            ? 'Saving to Cloud...'
                            : duplicateEvaluation.kind === 'CASE_C_DEAD_REQUIRES_ACTIVE_STATUS'
                            ? 'Revive & Claim Lead'
                            : duplicateEvaluation.kind === 'CASE_C_FRESH_CLAIMABLE_UNASSIGNED'
                            ? 'Claim Lead Into My Queue'
                            : 'Claim Lead & Save Status'}
                        </span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Optional fields grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="single-alt-phone"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
                >
                  Alternative Number (Optional)
                </label>
                <input
                  id="single-alt-phone"
                  data-testid="single-alt-phone-input"
                  type="text"
                  disabled={isSavingToCloud}
                  value={altPhoneInput}
                  onChange={(e) => {
                    setAltPhoneInput(e.target.value);
                    setFirestoreBlurDuplicate(null);
                  }}
                  onBlur={() => void runFirestoreDuplicateCheck()}
                  placeholder="09429360746"
                  className="w-full px-3 py-2 rounded bg-slate-50 dark:bg-[#0B0D12] border border-slate-200 dark:border-white/10 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:border-[#E5B842] disabled:opacity-60"
                />
              </div>

              <div>
                <label
                  htmlFor="single-initial-status"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
                >
                  Status / Disposition
                </label>
                <select
                  id="single-initial-status"
                  data-testid="single-initial-status-select"
                  value={initialStatus}
                  disabled={Boolean(activeDuplicateMatch) || isSavingToCloud}
                  onChange={(e) => setInitialStatus(e.target.value as LeadStatus)}
                  className="w-full px-2.5 py-2 rounded bg-slate-50 dark:bg-[#0B0D12] border border-slate-200 dark:border-white/10 text-xs font-mono text-slate-900 dark:text-white focus:outline-none focus:border-[#E5B842] disabled:opacity-50"
                >
                  {INITIAL_STATUS_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="single-state"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
                >
                  State (Optional)
                </label>
                <div className="relative">
                  <MapPin className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    id="single-state"
                    type="text"
                    disabled={isSavingToCloud}
                    value={stateVal}
                    onChange={(e) => setStateVal(e.target.value)}
                    placeholder="Gujarat"
                    className="w-full pl-8 pr-3 py-2 rounded bg-slate-50 dark:bg-[#0B0D12] border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-[#E5B842] disabled:opacity-60"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="single-city"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
                >
                  City (Optional)
                </label>
                <input
                  id="single-city"
                  type="text"
                  disabled={isSavingToCloud}
                  value={cityVal}
                  onChange={(e) => setCityVal(e.target.value)}
                  placeholder="Ahmedabad"
                  className="w-full px-3 py-2 rounded bg-slate-50 dark:bg-[#0B0D12] border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-[#E5B842] disabled:opacity-60"
                />
              </div>

              <div className="sm:col-span-2">
                <label
                  htmlFor="single-email"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
                >
                  Email (Optional)
                </label>
                <div className="relative">
                  <Mail className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    id="single-email"
                    type="email"
                    disabled={isSavingToCloud}
                    value={emailVal}
                    onChange={(e) => setEmailVal(e.target.value)}
                    placeholder="director@company.in"
                    className="w-full pl-8 pr-3 py-2 rounded bg-slate-50 dark:bg-[#0B0D12] border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-[#E5B842] disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="sm:col-span-2">
                <label
                  htmlFor="single-call-notes"
                  className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
                >
                  Call Notes / Remarks (Optional)
                </label>
                <input
                  id="single-call-notes"
                  data-testid="single-call-notes-input"
                  type="text"
                  disabled={isSavingToCloud}
                  value={notesVal}
                  onChange={(e) => setNotesVal(e.target.value)}
                  placeholder="e.g., Requested 150 kW rooftop quote, follow up Thursday"
                  className="w-full px-3 py-2 rounded bg-slate-50 dark:bg-[#0B0D12] border border-slate-200 dark:border-white/10 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-[#E5B842] disabled:opacity-60"
                />
              </div>
            </div>

            {formError && (
              <div
                role="alert"
                data-testid="add-lead-form-error"
                className="p-3 rounded bg-red-500/10 border border-red-500/30 text-red-600 dark:text-red-400 text-xs leading-relaxed"
              >
                {formError}
              </div>
            )}
          </div>

          {/* Sticky Footer Buttons: Locked into "Saving to Cloud..." until server confirms write */}
          <div className="sticky bottom-0 bg-white dark:bg-[#12151C] flex items-center justify-end gap-2 pt-3 pb-1 border-t border-slate-200 dark:border-white/10 shrink-0">
            <button
              type="button"
              disabled={isSavingToCloud}
              onClick={resetAndClose}
              className="px-3.5 py-2 sm:py-1.5 rounded-lg border border-slate-200 dark:border-white/10 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/5 transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
            >
              Cancel
            </button>
            {(!activeDuplicateMatch || isHardBlocked) && (
              <button
                type="submit"
                disabled={
                  Boolean(activeDuplicateMatch) ||
                  isCheckingDuplicate ||
                  isSavingToCloud
                }
                data-testid="save-single-lead-btn"
                className="px-4 py-2 sm:py-1.5 rounded-lg bg-[#7C6328] hover:bg-[#8F722E] text-white text-xs font-semibold transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSavingToCloud ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin text-[#E5B842]" />
                ) : sanitizedPrimary.isValid && !activeDuplicateMatch ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-[#E5B842]" />
                ) : (
                  <Plus className="w-3.5 h-3.5" />
                )}
                <span>
                  {isSavingToCloud
                    ? 'Saving to Cloud...'
                    : isHardBlocked
                    ? 'Claim Blocked'
                    : 'Save Lead'}
                </span>
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
