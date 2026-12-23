import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DstAmbiguousPolicy, OrderingMode, Role } from '@queueos/contracts';
import {
  Activity,
  Building2,
  CalendarOff,
  Check,
  Clock,
  Copy,
  Edit3,
  Layers,
  Plus,
  RefreshCw,
  Save,
  ScrollText,
  ServerCrash,
  Sliders,
  Trash2,
  Users,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AppShell, EmptyState, ErrorAlert, Modal, SkeletonCard } from '../components/ui.js';
import {
  queueApi,
  type DlqJobRecord,
  type OperatingHourEntry,
  type OrgMemberRecord,
  type PlatformOrganisationRecord,
  type PublicBranch,
  type PublicService,
  type QueuePolicyRecord,
  type CounterRecord,
} from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatDateTimeShort, todayIsoDate } from '../lib/format.js';

export type AdminTab =
  | 'branches'
  | 'services'
  | 'counters'
  | 'schedule'
  | 'policies'
  | 'members'
  | 'platform';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const DEFAULT_HOURS: OperatingHourEntry[] = WEEKDAYS.map((_, weekday) => ({
  weekday,
  isClosed: weekday === 0,
  opensAt: weekday === 0 ? null : '09:00',
  closesAt: weekday === 0 ? null : '17:00',
  breakPeriods: weekday === 0 ? [] : [{ start: '13:00', end: '13:30' }],
}));

function buildDefaultPolicyDraft(branchId: string, serviceId: string | null): QueuePolicyRecord {
  return {
    id: '',
    branchId,
    serviceId,
    ruleVersion: 1,
    orderingMode: 'appointment_priority',
    appointmentPriorityBoost: 20,
    accessibilityPriorityBoost: 30,
    maxQueueCapacity: null,
    allowPublicWalkIn: true,
    allowRequeueOnNotReady: true,
    maxRequeueCount: 1,
    noShowGraceSeconds: 180,
    checkinEarlyMinutes: 30,
    checkinLateGraceMinutes: 15,
    cancelCutoffMinutes: 60,
    rescheduleCutoffMinutes: 60,
    dstAmbiguousPolicy: 'first_occurrence_only',
    transferPolicyJson: { allowCrossService: true, preservePriority: true },
    slaTargetWaitMinutes: 20,
  };
}

export default function AdminConsolePage({ initialTab = 'branches' }: { initialTab?: AdminTab }) {
  const { branchId: routeBranchId } = useParams<{ branchId?: string }>();
  const { user, activeMembership, activeRole, isBootstrapping } = useAuth();
  const qc = useQueryClient();
  const navigate = useNavigate();

  const [tab, setTab] = useState<AdminTab>(initialTab);
  const [selectedBranchId, setSelectedBranchId] = useState(
    routeBranchId ?? activeMembership?.branchId ?? '',
  );
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (routeBranchId) {
      setSelectedBranchId(routeBranchId);
    }
  }, [routeBranchId]);

  const isOrgAdmin = activeRole === 'org_admin' || Boolean(user?.isPlatformAdmin);
  const isBranchLocked = Boolean(
    activeMembership?.branchId && activeRole !== 'org_admin' && !user?.isPlatformAdmin,
  );

  // Branch form & edit modal
  const [branchName, setBranchName] = useState('');
  const [branchSlug, setBranchSlug] = useState('');
  const [branchTz, setBranchTz] = useState('America/New_York');
  const [branchAddr, setBranchAddr] = useState('');
  const [editingBranch, setEditingBranch] = useState<PublicBranch | null>(null);

  // Service form & edit modal
  const [svcName, setSvcName] = useState('');
  const [svcCode, setSvcCode] = useState('');
  const [svcPrefix, setSvcPrefix] = useState('');
  const [svcAvgMin, setSvcAvgMin] = useState(15);
  const [svcSlotMin, setSvcSlotMin] = useState(30);
  const [svcCapacity, setSvcCapacity] = useState(1);
  const [svcCapPerDay, setSvcCapPerDay] = useState<string>('');
  const [editingService, setEditingService] = useState<PublicService | null>(null);

  // Counter form & edit modal
  const [ctrName, setCtrName] = useState('');
  const [ctrNum, setCtrNum] = useState(4);
  const [ctrServiceIds, setCtrServiceIds] = useState<string[]>([]);
  const [editingCounter, setEditingCounter] = useState<CounterRecord | null>(null);

  // Operating hours, holidays & slot bucket capacity overrides
  const [hoursDraft, setHoursDraft] = useState<OperatingHourEntry[]>(DEFAULT_HOURS);
  const [holDate, setHolDate] = useState(() => todayIsoDate());
  const [holName, setHolName] = useState('');
  const [holFullDay, setHolFullDay] = useState(true);
  const [holFrom, setHolFrom] = useState('12:00');
  const [holUntil, setHolUntil] = useState('14:00');
  const [holOrgWide, setHolOrgWide] = useState(false);

  const [bucketServiceId, setBucketServiceId] = useState('');
  const [bucketDate, setBucketDate] = useState(() => todayIsoDate());
  const [bucketEdits, setBucketEdits] = useState<Record<string, number>>({});

  // Policy draft & Audit drawer
  const [policyServiceId, setPolicyServiceId] = useState<string>('');
  const [policyDraft, setPolicyDraft] = useState<QueuePolicyRecord | null>(null);
  const [auditOpen, setAuditOpen] = useState(false);
  const holDateTouchedRef = useRef(false);

  // Member & Invitation state
  const [memEmail, setMemEmail] = useState('');
  const [memRole, setMemRole] = useState<Role>('service_agent');
  const [memBranchId, setMemBranchId] = useState('');
  const [lastInviteLink, setLastInviteLink] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [editingMember, setEditingMember] = useState<OrgMemberRecord | null>(null);

  // Platform org & DLQ state
  const [orgName, setOrgName] = useState('');
  const [orgSlug, setOrgSlug] = useState('');
  const [orgTz, setOrgTz] = useState('UTC');
  const [editingOrg, setEditingOrg] = useState<PlatformOrganisationRecord | null>(null);
  const [dlqInspectJob, setDlqInspectJob] = useState<DlqJobRecord | null>(null);
  const [dlqRetryConfirm, setDlqRetryConfirm] = useState<DlqJobRecord | null>(null);

  const branchesQuery = useQuery({
    queryKey: ['admin-branches'],
    queryFn: () => queueApi.listBranches(),
    enabled: Boolean(user),
  });

  const visibleBranches = useMemo(
    () =>
      isBranchLocked && activeMembership?.branchId
        ? (branchesQuery.data ?? []).filter((b) => b.id === activeMembership.branchId)
        : (branchesQuery.data ?? []),
    [branchesQuery.data, isBranchLocked, activeMembership?.branchId],
  );

  useEffect(() => {
    if (!selectedBranchId && visibleBranches.length > 0) {
      setSelectedBranchId(activeMembership?.branchId ?? visibleBranches[0]!.id);
    } else if (
      isBranchLocked &&
      activeMembership?.branchId &&
      selectedBranchId !== activeMembership.branchId
    ) {
      setSelectedBranchId(activeMembership.branchId);
    }
  }, [visibleBranches, selectedBranchId, isBranchLocked, activeMembership?.branchId]);

  const selectedBranch = useMemo(
    () => branchesQuery.data?.find((b) => b.id === selectedBranchId) ?? null,
    [branchesQuery.data, selectedBranchId],
  );

  useEffect(() => {
    if (selectedBranch && !holDateTouchedRef.current) {
      setHolDate(todayIsoDate(selectedBranch.timezone));
    }
  }, [selectedBranch]);

  const servicesQuery = useQuery({
    queryKey: ['admin-services'],
    queryFn: () => queueApi.listServices(),
    enabled: Boolean(user),
  });

  useEffect(() => {
    if (servicesQuery.data && servicesQuery.data.length > 0 && !bucketServiceId) {
      setBucketServiceId(servicesQuery.data[0]!.id);
    }
  }, [servicesQuery.data, bucketServiceId]);

  const countersQuery = useQuery({
    queryKey: ['admin-counters', selectedBranchId],
    queryFn: () => queueApi.listCounters(selectedBranchId || undefined),
    enabled: Boolean(user && tab === 'counters'),
  });

  const hoursQuery = useQuery({
    queryKey: ['admin-hours', selectedBranchId],
    queryFn: () => queueApi.getOperatingHours(selectedBranchId),
    enabled: Boolean(user && selectedBranchId && tab === 'schedule'),
  });

  useEffect(() => {
    if (!hoursQuery.data) return;
    if (hoursQuery.data.length === 0) {
      setHoursDraft(DEFAULT_HOURS.map((d) => ({ ...d, breakPeriods: [...d.breakPeriods] })));
      return;
    }
    const normalized = WEEKDAYS.map((_, wd) => {
      const existing = hoursQuery.data.find((h) => h.weekday === wd);
      if (!existing) {
        return {
          weekday: wd,
          isClosed: true,
          opensAt: null,
          closesAt: null,
          breakPeriods: [],
        };
      }
      return {
        weekday: wd,
        isClosed: existing.isClosed,
        opensAt: existing.isClosed ? null : (existing.opensAt?.slice(0, 5) ?? '09:00'),
        closesAt: existing.isClosed ? null : (existing.closesAt?.slice(0, 5) ?? '17:00'),
        breakPeriods: existing.isClosed ? [] : (existing.breakPeriods ?? []),
      };
    });
    setHoursDraft(normalized);
  }, [hoursQuery.data, selectedBranchId]);

  const slotAvailQuery = useQuery({
    queryKey: ['admin-slot-avail', selectedBranchId, bucketServiceId, bucketDate],
    queryFn: () => queueApi.getAvailability(selectedBranchId, bucketServiceId, bucketDate),
    enabled: Boolean(user && selectedBranchId && bucketServiceId && bucketDate && tab === 'schedule'),
  });

  const slotBucketsQuery = useQuery({
    queryKey: ['admin-slot-buckets', selectedBranchId, bucketServiceId, bucketDate],
    queryFn: () => queueApi.listSlotBuckets(selectedBranchId, bucketServiceId, bucketDate),
    enabled: Boolean(user && selectedBranchId && bucketServiceId && bucketDate && tab === 'schedule'),
  });

  const holidaysQuery = useQuery({
    queryKey: ['admin-holidays', selectedBranchId],
    queryFn: () => queueApi.listHolidays(selectedBranchId || undefined),
    enabled: Boolean(user && tab === 'schedule'),
  });

  const policiesQuery = useQuery({
    queryKey: ['admin-policies', selectedBranchId],
    queryFn: () => queueApi.listQueuePolicies(selectedBranchId || undefined),
    enabled: Boolean(user && tab === 'policies'),
  });

  useEffect(() => {
    const list = policiesQuery.data ?? [];
    if (list.length === 0) {
      setPolicyDraft(null);
      return;
    }
    const targetServiceId = policyServiceId || null;
    const match = list.find((p) => p.serviceId === targetServiceId);
    if (match) {
      setPolicyDraft(match);
    } else {
      const branchDefault = list.find((p) => p.serviceId === null) ?? list[0]!;
      setPolicyDraft({
        ...branchDefault,
        id: '',
        serviceId: targetServiceId,
        ruleVersion: 1,
      });
    }
  }, [policiesQuery.data, policyServiceId]);

  const membersQuery = useQuery({
    queryKey: ['admin-members'],
    queryFn: () => queueApi.listMemberships(),
    enabled: Boolean(user && (tab === 'members' || tab === 'counters')),
  });

  const invitationsQuery = useQuery({
    queryKey: ['admin-invitations'],
    queryFn: () => queueApi.listInvitations(),
    enabled: Boolean(user && tab === 'members'),
  });

  const auditEventsQuery = useQuery({
    queryKey: ['admin-branch-audit', selectedBranchId],
    queryFn: () => queueApi.getBranchAuditEvents(selectedBranchId),
    enabled: Boolean(user && selectedBranchId && auditOpen),
  });

  const platformOrgsQuery = useQuery({
    queryKey: ['platform-orgs'],
    queryFn: () => queueApi.listPlatformOrganisations(),
    enabled: Boolean(user?.isPlatformAdmin && tab === 'platform'),
  });

  const dlqQuery = useQuery({
    queryKey: ['platform-dlq'],
    queryFn: () => queueApi.listDlqJobs(),
    enabled: Boolean(user?.isPlatformAdmin && tab === 'platform'),
  });

  const metricsQuery = useQuery({
    queryKey: ['platform-metrics'],
    queryFn: () => queueApi.getPlatformMetrics(),
    enabled: Boolean(user?.isPlatformAdmin && tab === 'platform'),
    refetchInterval: 15_000,
  });

  // Mutations
  const createBranchMut = useMutation({
    mutationFn: () =>
      queueApi.createBranch({
        name: branchName.trim(),
        slug: branchSlug.trim().toLowerCase(),
        timezone: branchTz.trim(),
        address: branchAddr.trim() || null,
      }),
    onSuccess: () => {
      setBranchName('');
      setBranchSlug('');
      setBranchAddr('');
      setNotice('Branch created.');
      void qc.invalidateQueries({ queryKey: ['admin-branches'] });
    },
  });

  const updateBranchMut = useMutation({
    mutationFn: (vars: {
      id: string;
      name: string;
      address: string | null;
      timezone: string;
      status: string;
    }) =>
      queueApi.updateBranch(vars.id, {
        name: vars.name,
        address: vars.address,
        timezone: vars.timezone,
        status: vars.status,
      }),
    onSuccess: () => {
      setEditingBranch(null);
      setNotice('Branch updated.');
      void qc.invalidateQueries({ queryKey: ['admin-branches'] });
    },
  });

  const deleteBranchMut = useMutation({
    mutationFn: (branchId: string) => queueApi.deleteBranch(branchId),
    onSuccess: () => {
      setNotice('Branch deactivated.');
      void qc.invalidateQueries({ queryKey: ['admin-branches'] });
    },
  });

  const createServiceMut = useMutation({
    mutationFn: () =>
      queueApi.createService({
        name: svcName.trim(),
        code: svcCode.trim().toUpperCase(),
        tokenPrefix: svcPrefix.trim().toUpperCase(),
        averageDurationMinutes: svcAvgMin,
        slotDurationMinutes: svcSlotMin,
        slotCapacity: svcCapacity,
        capacityPerDay: svcCapPerDay.trim() ? Number(svcCapPerDay) : null,
      }),
    onSuccess: () => {
      setSvcName('');
      setSvcCode('');
      setSvcPrefix('');
      setSvcCapPerDay('');
      setNotice('Service created.');
      void qc.invalidateQueries({ queryKey: ['admin-services'] });
    },
  });

  const updateServiceMut = useMutation({
    mutationFn: (svc: PublicService) =>
      queueApi.updateService(svc.id, {
        name: svc.name.trim(),
        code: svc.code.trim().toUpperCase(),
        tokenPrefix: svc.tokenPrefix.trim().toUpperCase(),
        averageDurationMinutes: svc.averageDurationMinutes,
        slotDurationMinutes: svc.slotDurationMinutes,
        slotCapacity: svc.slotCapacity,
        capacityPerDay: svc.capacityPerDay ?? null,
        active: svc.active,
      }),
    onSuccess: () => {
      setEditingService(null);
      setNotice('Service updated.');
      void qc.invalidateQueries({ queryKey: ['admin-services'] });
    },
  });

  const deleteServiceMut = useMutation({
    mutationFn: (id: string) => queueApi.deleteService(id),
    onSuccess: () => {
      setNotice('Service deleted.');
      void qc.invalidateQueries({ queryKey: ['admin-services'] });
    },
  });

  const toggleServiceMut = useMutation({
    mutationFn: (vars: { id: string; active: boolean }) =>
      queueApi.updateService(vars.id, { active: vars.active }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin-services'] }),
  });

  const createCounterMut = useMutation({
    mutationFn: () =>
      queueApi.createCounter({
        branchId: selectedBranchId,
        name: ctrName.trim(),
        counterNumber: ctrNum,
        serviceIds: ctrServiceIds,
      }),
    onSuccess: () => {
      setCtrName('');
      setCtrServiceIds([]);
      setNotice('Counter created.');
      void qc.invalidateQueries({ queryKey: ['admin-counters', selectedBranchId] });
    },
  });

  const updateCounterMut = useMutation({
    mutationFn: (vars: {
      counterId: string;
      name?: string;
      active?: boolean;
      assignedUserId?: string | null;
      serviceIds?: string[];
    }) =>
      queueApi.updateCounter(vars.counterId, {
        name: vars.name,
        active: vars.active,
        assignedUserId: vars.assignedUserId,
        serviceIds: vars.serviceIds,
      }),
    onSuccess: () => {
      setEditingCounter(null);
      setNotice('Counter updated.');
      void qc.invalidateQueries({ queryKey: ['admin-counters', selectedBranchId] });
    },
  });

  const deleteCounterMut = useMutation({
    mutationFn: (counterId: string) => queueApi.deleteCounter(counterId),
    onSuccess: () => {
      setNotice('Counter deleted.');
      void qc.invalidateQueries({ queryKey: ['admin-counters', selectedBranchId] });
    },
  });

  const overrideSlotCapMut = useMutation({
    mutationFn: (vars: { slotStartUtc: string; capacity: number }) =>
      queueApi.overrideSlotBucketCapacity({
        branchId: selectedBranchId,
        serviceId: bucketServiceId,
        slotStartUtc: vars.slotStartUtc,
        capacity: vars.capacity,
      }),
    onSuccess: () => {
      setNotice('Slot capacity override saved.');
      void qc.invalidateQueries({
        queryKey: ['admin-slot-avail', selectedBranchId, bucketServiceId, bucketDate],
      });
      void qc.invalidateQueries({
        queryKey: ['admin-slot-buckets', selectedBranchId, bucketServiceId, bucketDate],
      });
    },
  });

  const initBranchDefaultsMut = useMutation({
    mutationFn: async () => {
      await queueApi.putOperatingHours(selectedBranchId, DEFAULT_HOURS);
      const defaults = buildDefaultPolicyDraft(selectedBranchId, null);
      await queueApi.createQueuePolicy(defaults);
    },
    onSuccess: () => {
      setNotice('Default operating hours and branch queue policy initialized.');
      void qc.invalidateQueries({ queryKey: ['admin-hours', selectedBranchId] });
      void qc.invalidateQueries({ queryKey: ['admin-policies', selectedBranchId] });
    },
  });

  const saveHoursMut = useMutation({
    mutationFn: () =>
      queueApi.putOperatingHours(
        selectedBranchId,
        hoursDraft.map((entry) => ({
          weekday: entry.weekday,
          isClosed: entry.isClosed,
          opensAt: entry.isClosed ? null : (entry.opensAt?.slice(0, 5) ?? '09:00'),
          closesAt: entry.isClosed ? null : (entry.closesAt?.slice(0, 5) ?? '17:00'),
          breakPeriods: entry.isClosed ? [] : (entry.breakPeriods ?? []),
        })),
      ),
    onSuccess: () => {
      setNotice('Operating hours saved.');
      void qc.invalidateQueries({ queryKey: ['admin-hours', selectedBranchId] });
    },
  });

  const createHolidayMut = useMutation({
    mutationFn: () =>
      queueApi.createHoliday({
        branchId: holOrgWide ? null : (selectedBranchId || null),
        holidayDate: holDate,
        name: holName.trim(),
        isFullDay: holFullDay,
        closedFrom: holFullDay ? null : holFrom,
        closedUntil: holFullDay ? null : holUntil,
      }),
    onSuccess: () => {
      setHolName('');
      setNotice('Holiday added.');
      void qc.invalidateQueries({ queryKey: ['admin-holidays', selectedBranchId] });
    },
  });

  const deleteHolidayMut = useMutation({
    mutationFn: (id: string) => queueApi.deleteHoliday(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin-holidays', selectedBranchId] }),
  });

  const savePolicyMut = useMutation({
    mutationFn: () => {
      if (!policyDraft) throw new Error('No policy loaded');
      const payload = {
        orderingMode: policyDraft.orderingMode,
        appointmentPriorityBoost: policyDraft.appointmentPriorityBoost,
        accessibilityPriorityBoost: policyDraft.accessibilityPriorityBoost,
        maxQueueCapacity: policyDraft.maxQueueCapacity,
        allowPublicWalkIn: policyDraft.allowPublicWalkIn,
        allowRequeueOnNotReady: policyDraft.allowRequeueOnNotReady,
        maxRequeueCount: policyDraft.maxRequeueCount,
        noShowGraceSeconds: policyDraft.noShowGraceSeconds,
        checkinEarlyMinutes: policyDraft.checkinEarlyMinutes,
        checkinLateGraceMinutes: policyDraft.checkinLateGraceMinutes,
        cancelCutoffMinutes: policyDraft.cancelCutoffMinutes,
        rescheduleCutoffMinutes: policyDraft.rescheduleCutoffMinutes,
        dstAmbiguousPolicy: policyDraft.dstAmbiguousPolicy,
        transferPolicyJson: policyDraft.transferPolicyJson,
        slaTargetWaitMinutes: policyDraft.slaTargetWaitMinutes,
      };
      if (!policyDraft.id) {
        return queueApi.createQueuePolicy({
          branchId: selectedBranchId,
          serviceId: policyServiceId || null,
          ...payload,
        });
      }
      return queueApi.updateQueuePolicy(policyDraft.id, payload);
    },
    onSuccess: () => {
      setNotice('Queue policy saved and rule version incremented for new sessions.');
      void qc.invalidateQueries({ queryKey: ['admin-policies', selectedBranchId] });
    },
  });

  const addMemberMut = useMutation({
    mutationFn: () =>
      queueApi.createMembership({
        email: memEmail.trim(),
        role: memRole,
        branchId: memBranchId || null,
      }),
    onSuccess: (res) => {
      setMemEmail('');
      setLastInviteLink(res.acceptUrl ?? null);
      setNotice(
        res.invitation
          ? `Invitation sent to ${res.invitation.email}. Staff must accept before gaining access.`
          : 'Membership updated.',
      );
      void qc.invalidateQueries({ queryKey: ['admin-members'] });
      void qc.invalidateQueries({ queryKey: ['admin-invitations'] });
    },
  });

  const revokeInviteMut = useMutation({
    mutationFn: (id: string) => queueApi.revokeInvitation(id),
    onSuccess: () => {
      setNotice('Invitation revoked.');
      void qc.invalidateQueries({ queryKey: ['admin-invitations'] });
    },
  });

  const resendInviteMut = useMutation({
    mutationFn: (id: string) => queueApi.resendInvitation(id),
    onSuccess: (res) => {
      setLastInviteLink(res.acceptUrl ?? null);
      setNotice(
        res.invitation
          ? `Invitation link regenerated and queued for ${res.invitation.email}.`
          : 'Invitation resent.',
      );
      void qc.invalidateQueries({ queryKey: ['admin-invitations'] });
    },
  });

  const revokeMemberMut = useMutation({
    mutationFn: (vars: { id: string; status: 'active' | 'revoked' }) =>
      queueApi.updateMembership(vars.id, { status: vars.status }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin-members'] }),
  });

  const updateMemberMut = useMutation({
    mutationFn: (vars: { id: string; role: Role; branchId: string | null }) =>
      queueApi.updateMembership(vars.id, { role: vars.role, branchId: vars.branchId }),
    onSuccess: () => {
      setEditingMember(null);
      setNotice('Member role and branch scope updated.');
      void qc.invalidateQueries({ queryKey: ['admin-members'] });
    },
  });

  const createOrgMut = useMutation({
    mutationFn: () =>
      queueApi.createPlatformOrganisation({
        name: orgName.trim(),
        slug: orgSlug.trim().toLowerCase(),
        timezone: orgTz.trim(),
      }),
    onSuccess: () => {
      setOrgName('');
      setOrgSlug('');
      setNotice('Tenant organisation created.');
      void qc.invalidateQueries({ queryKey: ['platform-orgs'] });
    },
  });

  const updateOrgMut = useMutation({
    mutationFn: (vars: {
      id: string;
      name: string;
      timezone: string;
      status: 'active' | 'suspended' | 'archived';
    }) =>
      queueApi.updatePlatformOrganisation(vars.id, {
        name: vars.name,
        timezone: vars.timezone,
        status: vars.status,
      }),
    onSuccess: () => {
      setEditingOrg(null);
      setNotice('Tenant organisation updated.');
      void qc.invalidateQueries({ queryKey: ['platform-orgs'] });
    },
  });

  const retryDlqMut = useMutation({
    mutationFn: (jobId: string) => queueApi.retryDlqJob(jobId),
    onSuccess: () => {
      setDlqRetryConfirm(null);
      setNotice('DLQ job re-queued for processing.');
      void qc.invalidateQueries({ queryKey: ['platform-dlq'] });
    },
  });

  if (!isBootstrapping && !user) {
    return (
      <AppShell title="Operations & Admin Console">
        <EmptyState
          title="Admin authentication required"
          description="Sign in as a branch manager, organisation admin, or platform admin to configure branches, services, schedules, and DST policies."
          action={
            <Link
              to="/login"
              className="inline-flex min-h-11 items-center rounded-lg bg-[#059669] px-5 py-2 text-sm font-semibold text-black"
            >
              Sign In
            </Link>
          }
        />
      </AppShell>
    );
  }

  const tabs: Array<{ id: AdminTab; label: string; icon: typeof Building2; path: string }> = [
    { id: 'branches', label: 'Branches', icon: Building2, path: '/admin/branches' },
    { id: 'services', label: 'Services', icon: Layers, path: '/admin/services' },
    { id: 'counters', label: 'Counters', icon: Sliders, path: '/admin/counters' },
    { id: 'schedule', label: 'Hours & Holidays', icon: Clock, path: '/admin/schedule' },
    { id: 'policies', label: 'Rules & DST', icon: CalendarOff, path: '/admin/policies' },
    { id: 'members', label: 'Staff Roles', icon: Users, path: '/admin/members' },
    ...(user?.isPlatformAdmin
      ? [{ id: 'platform' as const, label: 'Platform & DLQ', icon: ServerCrash, path: '/platform/dlq' }]
      : []),
  ];

  const activeError =
    branchesQuery.error ??
    servicesQuery.error ??
    countersQuery.error ??
    policiesQuery.error ??
    membersQuery.error ??
    platformOrgsQuery.error ??
    dlqQuery.error ??
    createBranchMut.error ??
    updateBranchMut.error ??
    deleteBranchMut.error ??
    createServiceMut.error ??
    updateServiceMut.error ??
    deleteServiceMut.error ??
    createCounterMut.error ??
    updateCounterMut.error ??
    deleteCounterMut.error ??
    saveHoursMut.error ??
    overrideSlotCapMut.error ??
    createHolidayMut.error ??
    initBranchDefaultsMut.error ??
    savePolicyMut.error ??
    addMemberMut.error ??
    resendInviteMut.error ??
    updateMemberMut.error ??
    revokeInviteMut.error ??
    createOrgMut.error ??
    updateOrgMut.error ??
    retryDlqMut.error;

  const staffAgents = useMemo(
    () =>
      (membersQuery.data ?? []).filter(
        (m) => m.status === 'active' && m.role === 'service_agent',
      ),
    [membersQuery.data],
  );

  return (
    <AppShell
      title="Manager & Admin Console"
      subtitle="Configure multi-branch timezones, services, counter bindings, operating hours, holidays, and DST queue rules."
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Scope branch"
            value={selectedBranchId}
            disabled={isBranchLocked}
            onChange={(e) => setSelectedBranchId(e.target.value)}
            className="min-h-11 rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm font-medium text-[#0F172A] disabled:opacity-70"
          >
            {visibleBranches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name} ({b.timezone})
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!selectedBranchId}
            onClick={() => setAuditOpen(true)}
            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
          >
            <ScrollText className="h-4 w-4" aria-hidden="true" />
            <span>Audit Log</span>
          </button>
          <Link
            to="/analytics"
            className="inline-flex min-h-11 items-center rounded-lg border-2 border-[#0284C7] bg-white px-3.5 py-2 text-xs font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
          >
            View Analytics
          </Link>
        </div>
      }
    >
      {/* Navigation Tabs */}
      <nav aria-label="Admin sections" className="mb-6 flex flex-wrap gap-2">
        {tabs.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => {
                setTab(t.id);
                setNotice(null);
                navigate(t.path, { replace: true });
              }}
              className={`inline-flex min-h-11 items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
                active
                  ? 'bg-[#0F172A] text-white'
                  : 'border border-[#E0F0F8] bg-white text-[#0F172A] hover:bg-[#EFF7FB]'
              }`}
            >
              <Icon className="h-4 w-4" aria-hidden="true" />
              <span>{t.label}</span>
            </button>
          );
        })}
      </nav>

      {notice && (
        <div
          role="status"
          className="mb-6 rounded-xl border border-[#059669]/40 bg-[#ECFDF5] px-4 py-3 text-sm font-semibold text-[#064E3B]"
        >
          {notice}
        </div>
      )}

      {activeError !== null && <ErrorAlert error={activeError} className="mb-6" />}

      {/* BRANCHES */}
      {tab === 'branches' && (
        <div className="grid gap-6 lg:grid-cols-12">
          <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-7">
            <h2 className="font-heading text-base font-bold text-[#0F172A]">
              Organisation Branches
            </h2>
            {branchesQuery.isLoading ? (
              <SkeletonCard lines={3} />
            ) : (
              <div className="mt-4 space-y-3">
                {(branchesQuery.data ?? []).map((b) => (
                  <div
                    key={b.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E0F0F8] bg-[#F8FAFC] p-4"
                  >
                    <div>
                      <div className="font-heading text-sm font-bold text-[#0F172A]">
                        {b.name} <span className="text-xs text-[#475569]">({b.slug})</span>
                      </div>
                      <div className="mt-1 font-heading text-xs text-[#0369A1]">{b.timezone}</div>
                      {b.address && <div className="mt-0.5 text-xs text-[#475569]">{b.address}</div>}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="rounded-full bg-[#ECFDF5] px-2.5 py-0.5 text-xs font-semibold text-[#065F46]">
                        {b.status ?? 'active'}
                      </span>
                      {isOrgAdmin && (
                        <>
                          <button
                            type="button"
                            onClick={() => setEditingBranch({ ...b })}
                            className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-[#CBD5E1] bg-white px-2.5 py-1 text-xs font-semibold text-[#0F172A]"
                          >
                            <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => deleteBranchMut.mutate(b.id)}
                            className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-[#DC2626]/40 bg-white px-2.5 py-1 text-xs font-semibold text-[#991B1B]"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Deactivate</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-5">
            <h2 className="font-heading text-base font-bold text-[#0F172A]">Add Branch</h2>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                createBranchMut.mutate();
              }}
              className="mt-4 space-y-3"
            >
              <div>
                <label htmlFor="br-name" className="block text-xs font-semibold text-[#475569]">
                  Branch Name
                </label>
                <input
                  id="br-name"
                  type="text"
                  required
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                  placeholder="Downtown Wing"
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label htmlFor="br-slug" className="block text-xs font-semibold text-[#475569]">
                  Slug (lowercase)
                </label>
                <input
                  id="br-slug"
                  type="text"
                  required
                  pattern="^[a-z0-9-]+$"
                  value={branchSlug}
                  onChange={(e) => setBranchSlug(e.target.value)}
                  placeholder="downtown-wing"
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                />
              </div>
              <div>
                <label htmlFor="br-tz" className="block text-xs font-semibold text-[#475569]">
                  IANA Timezone
                </label>
                <input
                  id="br-tz"
                  type="text"
                  required
                  value={branchTz}
                  onChange={(e) => setBranchTz(e.target.value)}
                  placeholder="America/New_York"
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                />
              </div>
              <div>
                <label htmlFor="br-addr" className="block text-xs font-semibold text-[#475569]">
                  Address (optional)
                </label>
                <input
                  id="br-addr"
                  type="text"
                  value={branchAddr}
                  onChange={(e) => setBranchAddr(e.target.value)}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 text-sm"
                />
              </div>
              <button
                type="submit"
                disabled={createBranchMut.isPending}
                className="inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>Create Branch</span>
              </button>
            </form>
          </section>
        </div>
      )}

      {/* SERVICES */}
      {tab === 'services' && (
        <div className="grid gap-6 lg:grid-cols-12">
          <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-7">
            <h2 className="font-heading text-base font-bold text-[#0F172A]">Service Catalog</h2>
            {servicesQuery.isLoading ? (
              <SkeletonCard lines={3} />
            ) : (
              <div className="mt-4 space-y-3">
                {(servicesQuery.data ?? []).map((svc) => (
                  <div
                    key={svc.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#E0F0F8] bg-[#F8FAFC] p-4"
                  >
                    <div>
                      <div className="font-heading text-sm font-bold text-[#0F172A]">
                        {svc.name}{' '}
                        <span className="rounded bg-[#EFF7FB] px-1.5 py-0.5 text-xs text-[#0369A1]">
                          {svc.code} · {svc.tokenPrefix}-###
                        </span>
                      </div>
                      <div className="mt-1 text-xs text-[#475569]">
                        Slot: {svc.slotDurationMinutes}m · Avg service: {svc.averageDurationMinutes}m ·
                        Capacity/slot: {svc.slotCapacity}
                        {svc.capacityPerDay ? ` · Daily cap: ${svc.capacityPerDay}` : ''}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          toggleServiceMut.mutate({ id: svc.id, active: svc.active === false })
                        }
                        className={`min-h-10 rounded-lg px-3 py-1.5 text-xs font-semibold ${
                          svc.active !== false
                            ? 'bg-[#ECFDF5] text-[#065F46]'
                            : 'bg-[#F1F5F9] text-[#475569]'
                        }`}
                      >
                        {svc.active !== false ? 'Active' : 'Inactive'}
                      </button>
                      {isOrgAdmin && (
                        <>
                          <button
                            type="button"
                            onClick={() => setEditingService({ ...svc })}
                            className="inline-flex min-h-10 items-center gap-1 rounded-lg border border-[#CBD5E1] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#0F172A]"
                          >
                            <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => deleteServiceMut.mutate(svc.id)}
                            className="inline-flex min-h-10 items-center gap-1 rounded-lg border border-[#DC2626]/40 bg-white px-2.5 py-1.5 text-xs font-semibold text-[#991B1B]"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Delete</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-5">
            <h2 className="font-heading text-base font-bold text-[#0F172A]">Create Service</h2>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                createServiceMut.mutate();
              }}
              className="mt-4 space-y-3"
            >
              <div>
                <label htmlFor="svc-name" className="block text-xs font-semibold text-[#475569]">
                  Name
                </label>
                <input
                  id="svc-name"
                  type="text"
                  required
                  value={svcName}
                  onChange={(e) => setSvcName(e.target.value)}
                  placeholder="Pharmacy Pickup"
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 text-sm"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="svc-code" className="block text-xs font-semibold text-[#475569]">
                    Code (2-12)
                  </label>
                  <input
                    id="svc-code"
                    type="text"
                    required
                    value={svcCode}
                    onChange={(e) => setSvcCode(e.target.value)}
                    placeholder="PHARM"
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm uppercase"
                  />
                </div>
                <div>
                  <label htmlFor="svc-prefix" className="block text-xs font-semibold text-[#475569]">
                    Token Prefix
                  </label>
                  <input
                    id="svc-prefix"
                    type="text"
                    required
                    maxLength={4}
                    value={svcPrefix}
                    onChange={(e) => setSvcPrefix(e.target.value)}
                    placeholder="P"
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm uppercase"
                  />
                </div>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label htmlFor="svc-avg" className="block text-xs font-semibold text-[#475569]">
                    Avg (min)
                  </label>
                  <input
                    id="svc-avg"
                    type="number"
                    min={1}
                    value={svcAvgMin}
                    onChange={(e) => setSvcAvgMin(Number(e.target.value))}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-2.5 py-2 font-heading text-sm"
                  />
                </div>
                <div>
                  <label htmlFor="svc-slot" className="block text-xs font-semibold text-[#475569]">
                    Slot (min)
                  </label>
                  <input
                    id="svc-slot"
                    type="number"
                    min={5}
                    value={svcSlotMin}
                    onChange={(e) => setSvcSlotMin(Number(e.target.value))}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-2.5 py-2 font-heading text-sm"
                  />
                </div>
                <div>
                  <label htmlFor="svc-cap" className="block text-xs font-semibold text-[#475569]">
                    Slot Cap
                  </label>
                  <input
                    id="svc-cap"
                    type="number"
                    min={1}
                    value={svcCapacity}
                    onChange={(e) => setSvcCapacity(Number(e.target.value))}
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-2.5 py-2 font-heading text-sm"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="svc-day-cap" className="block text-xs font-semibold text-[#475569]">
                  Capacity Per Day (optional)
                </label>
                <input
                  id="svc-day-cap"
                  type="number"
                  min={1}
                  value={svcCapPerDay}
                  onChange={(e) => setSvcCapPerDay(e.target.value)}
                  placeholder="Unlimited"
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                />
              </div>
              <button
                type="submit"
                disabled={createServiceMut.isPending}
                className="inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>Create Service</span>
              </button>
            </form>
          </section>
        </div>
      )}

      {/* COUNTERS & BINDINGS */}
      {tab === 'counters' && (
        <div className="grid gap-6 lg:grid-cols-12">
          <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-7">
            <h2 className="font-heading text-base font-bold text-[#0F172A]">
              Counters &amp; Service Matrix
            </h2>
            {countersQuery.isLoading ? (
              <SkeletonCard lines={3} />
            ) : (
              <div className="mt-4 space-y-4">
                {(countersQuery.data ?? []).map((ctr) => {
                  const currentIds =
                    ctr.serviceIds ?? ctr.services?.map((s) => s.id) ?? [];
                  const assignedAgent = (membersQuery.data ?? []).find(
                    (m) => m.userId && m.userId === ctr.assignedUserId,
                  );
                  return (
                    <div
                      key={ctr.id}
                      className="rounded-xl border border-[#E0F0F8] bg-[#F8FAFC] p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="font-heading text-sm font-bold text-[#0F172A]">
                            {ctr.name} (#{ctr.counterNumber})
                          </div>
                          <div className="text-xs text-[#475569]">
                            {assignedAgent
                              ? `Assigned: ${assignedAgent.fullName ?? assignedAgent.email}`
                              : 'Unassigned (any branch agent)'}
                            {!ctr.active ? ' · Disabled' : ''}
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-heading text-xs uppercase text-[#0369A1]">
                            {ctr.status}
                          </span>
                          <button
                            type="button"
                            onClick={() => setEditingCounter({ ...ctr })}
                            className="inline-flex min-h-8 items-center gap-1 rounded border border-[#CBD5E1] bg-white px-2.5 py-1 text-xs font-semibold text-[#0F172A]"
                          >
                            <Edit3 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => deleteCounterMut.mutate(ctr.id)}
                            className="inline-flex min-h-8 items-center gap-1 rounded border border-[#DC2626]/40 bg-white px-2.5 py-1 text-xs font-semibold text-[#991B1B]"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Delete</span>
                          </button>
                        </div>
                      </div>
                      <div className="mt-3 flex flex-wrap gap-2">
                        {(servicesQuery.data ?? []).map((svc) => {
                          const checked = currentIds.includes(svc.id);
                          return (
                            <label
                              key={svc.id}
                              className="inline-flex min-h-9 items-center gap-2 rounded-lg border border-[#E0F0F8] bg-white px-3 py-1 text-xs font-medium"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  const next = e.target.checked
                                    ? [...currentIds, svc.id]
                                    : currentIds.filter((id) => id !== svc.id);
                                  updateCounterMut.mutate({
                                    counterId: ctr.id,
                                    serviceIds: next,
                                  });
                                }}
                                className="h-4 w-4 accent-[#0284C7]"
                              />
                              <span>{svc.code}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-5">
            <h2 className="font-heading text-base font-bold text-[#0F172A]">Add Counter</h2>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                createCounterMut.mutate();
              }}
              className="mt-4 space-y-3"
            >
              <div>
                <label htmlFor="ctr-name" className="block text-xs font-semibold text-[#475569]">
                  Counter Name
                </label>
                <input
                  id="ctr-name"
                  type="text"
                  required
                  value={ctrName}
                  onChange={(e) => setCtrName(e.target.value)}
                  placeholder="Counter 4"
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 text-sm"
                />
              </div>
              <div>
                <label htmlFor="ctr-num" className="block text-xs font-semibold text-[#475569]">
                  Counter Number
                </label>
                <input
                  id="ctr-num"
                  type="number"
                  min={1}
                  required
                  value={ctrNum}
                  onChange={(e) => setCtrNum(Number(e.target.value))}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                />
              </div>
              <div>
                <div className="text-xs font-semibold text-[#475569]">Bound Services</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {(servicesQuery.data ?? []).map((s) => (
                    <label
                      key={s.id}
                      className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-[#E0F0F8] px-2.5 py-1 text-xs"
                    >
                      <input
                        type="checkbox"
                        checked={ctrServiceIds.includes(s.id)}
                        onChange={(e) =>
                          setCtrServiceIds((prev) =>
                            e.target.checked
                              ? [...prev, s.id]
                              : prev.filter((id) => id !== s.id),
                          )
                        }
                        className="h-4 w-4 accent-[#0284C7]"
                      />
                      <span>{s.name}</span>
                    </label>
                  ))}
                </div>
              </div>
              <button
                type="submit"
                disabled={!selectedBranchId || createCounterMut.isPending}
                className="inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>Create Counter</span>
              </button>
            </form>
          </section>
        </div>
      )}

      {/* SCHEDULE: OPERATING HOURS & HOLIDAYS */}
      {tab === 'schedule' && (
        <div className="grid gap-6 lg:grid-cols-12">
          <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-7">
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-heading text-base font-bold text-[#0F172A]">
                Weekly Operating Hours
              </h2>
              <button
                type="button"
                disabled={!selectedBranchId || saveHoursMut.isPending}
                onClick={() => saveHoursMut.mutate()}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-lg bg-[#059669] px-4 py-1.5 text-xs font-semibold text-black hover:opacity-90"
              >
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{saveHoursMut.isPending ? 'Saving...' : 'Save Hours'}</span>
              </button>
            </div>

            <div className="mt-4 space-y-2.5">
              {hoursDraft.map((entry, idx) => (
                <div
                  key={entry.weekday}
                  className="space-y-2 rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] p-3"
                >
                  <div className="grid items-center gap-2 sm:grid-cols-12">
                    <div className="font-heading text-xs font-bold text-[#0F172A] sm:col-span-3">
                      {WEEKDAYS[entry.weekday]}
                    </div>
                    <label className="flex items-center gap-2 text-xs sm:col-span-3">
                      <input
                        type="checkbox"
                        checked={entry.isClosed}
                        onChange={(e) => {
                          const closed = e.target.checked;
                          setHoursDraft((prev) =>
                            prev.map((row, i) =>
                              i === idx
                                ? {
                                    ...row,
                                    isClosed: closed,
                                    opensAt: closed ? null : (row.opensAt ?? '09:00'),
                                    closesAt: closed ? null : (row.closesAt ?? '17:00'),
                                  }
                                : row,
                            ),
                          );
                        }}
                        className="h-4 w-4 accent-[#0284C7]"
                      />
                      <span>Closed</span>
                    </label>
                    <div className="flex items-center gap-2 sm:col-span-6">
                      <input
                        aria-label={`${WEEKDAYS[entry.weekday]} opens at`}
                        type="time"
                        disabled={entry.isClosed}
                        value={(entry.opensAt ?? '09:00').slice(0, 5)}
                        onChange={(e) =>
                          setHoursDraft((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, opensAt: e.target.value } : row,
                            ),
                          )
                        }
                        className="min-h-10 rounded border border-[#CBD5E1] bg-white px-2 py-1 font-heading text-xs disabled:opacity-40"
                      />
                      <span className="text-xs text-[#475569]">to</span>
                      <input
                        aria-label={`${WEEKDAYS[entry.weekday]} closes at`}
                        type="time"
                        disabled={entry.isClosed}
                        value={(entry.closesAt ?? '17:00').slice(0, 5)}
                        onChange={(e) =>
                          setHoursDraft((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, closesAt: e.target.value } : row,
                            ),
                          )
                        }
                        className="min-h-10 rounded border border-[#CBD5E1] bg-white px-2 py-1 font-heading text-xs disabled:opacity-40"
                      />
                    </div>
                  </div>
                  {!entry.isClosed && (
                    <div className="flex flex-wrap items-center gap-2 pl-1">
                      <span className="text-[11px] font-semibold text-[#475569]">Breaks:</span>
                      {(entry.breakPeriods ?? []).map((brk, bIdx) => (
                        <div
                          key={bIdx}
                          className="inline-flex items-center gap-1 rounded border border-[#E0F0F8] bg-white px-2 py-1 text-[11px]"
                        >
                          <input
                            aria-label={`${WEEKDAYS[entry.weekday]} break ${bIdx + 1} start`}
                            type="time"
                            value={brk.start}
                            onChange={(e) =>
                              setHoursDraft((prev) =>
                                prev.map((row, i) =>
                                  i === idx
                                    ? {
                                        ...row,
                                        breakPeriods: row.breakPeriods.map((b, bi) =>
                                          bi === bIdx ? { ...b, start: e.target.value } : b,
                                        ),
                                      }
                                    : row,
                                ),
                              )
                            }
                            className="font-heading text-[11px]"
                          />
                          <span>–</span>
                          <input
                            aria-label={`${WEEKDAYS[entry.weekday]} break ${bIdx + 1} end`}
                            type="time"
                            value={brk.end}
                            onChange={(e) =>
                              setHoursDraft((prev) =>
                                prev.map((row, i) =>
                                  i === idx
                                    ? {
                                        ...row,
                                        breakPeriods: row.breakPeriods.map((b, bi) =>
                                          bi === bIdx ? { ...b, end: e.target.value } : b,
                                        ),
                                      }
                                    : row,
                                ),
                              )
                            }
                            className="font-heading text-[11px]"
                          />
                          <button
                            type="button"
                            aria-label={`Remove break ${bIdx + 1}`}
                            onClick={() =>
                              setHoursDraft((prev) =>
                                prev.map((row, i) =>
                                  i === idx
                                    ? {
                                        ...row,
                                        breakPeriods: row.breakPeriods.filter((_, bi) => bi !== bIdx),
                                      }
                                    : row,
                                ),
                              )
                            }
                            className="text-[#991B1B]"
                          >
                            ×
                          </button>
                        </div>
                      ))}
                      <button
                        type="button"
                        onClick={() =>
                          setHoursDraft((prev) =>
                            prev.map((row, i) =>
                              i === idx
                                ? {
                                    ...row,
                                    breakPeriods: [
                                      ...(row.breakPeriods ?? []),
                                      { start: '13:00', end: '13:30' },
                                    ],
                                  }
                                : row,
                            ),
                          )
                        }
                        className="rounded border border-[#CBD5E1] bg-white px-2 py-0.5 text-[11px] font-semibold text-[#0369A1]"
                      >
                        + Break
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-5">
            <h2 className="font-heading text-base font-bold text-[#0F172A]">Holiday Overrides</h2>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                createHolidayMut.mutate();
              }}
              className="mt-4 space-y-3 border-b border-[#E0F0F8] pb-5"
            >
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="hol-date" className="block text-xs font-semibold text-[#475569]">
                    Date
                  </label>
                  <input
                    id="hol-date"
                    type="date"
                    required
                    value={holDate}
                    onChange={(e) => {
                      holDateTouchedRef.current = true;
                      setHolDate(e.target.value);
                    }}
                    className="mt-1 min-h-10 w-full rounded-lg border border-[#CBD5E1] px-2.5 py-1.5 font-heading text-xs"
                  />
                </div>
                <div>
                  <label htmlFor="hol-name" className="block text-xs font-semibold text-[#475569]">
                    Holiday Name
                  </label>
                  <input
                    id="hol-name"
                    type="text"
                    required
                    value={holName}
                    onChange={(e) => setHolName(e.target.value)}
                    placeholder="Clinic Maintenance"
                    className="mt-1 min-h-10 w-full rounded-lg border border-[#CBD5E1] px-2.5 py-1.5 text-xs"
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-2 text-xs font-medium">
                  <input
                    type="checkbox"
                    checked={holFullDay}
                    onChange={(e) => setHolFullDay(e.target.checked)}
                    className="h-4 w-4 accent-[#0284C7]"
                  />
                  <span>Full-day closure</span>
                </label>
                <label className="flex items-center gap-2 text-xs font-medium">
                  <input
                    type="checkbox"
                    checked={holOrgWide}
                    onChange={(e) => setHolOrgWide(e.target.checked)}
                    className="h-4 w-4 accent-[#0284C7]"
                  />
                  <span>Organisation-wide (all branches)</span>
                </label>
              </div>

              {!holFullDay && (
                <div className="grid grid-cols-2 gap-2">
                  <input
                    aria-label="Closed from"
                    type="time"
                    value={holFrom}
                    onChange={(e) => setHolFrom(e.target.value)}
                    className="min-h-10 rounded border border-[#CBD5E1] px-2 font-heading text-xs"
                  />
                  <input
                    aria-label="Closed until"
                    type="time"
                    value={holUntil}
                    onChange={(e) => setHolUntil(e.target.value)}
                    className="min-h-10 rounded border border-[#CBD5E1] px-2 font-heading text-xs"
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={createHolidayMut.isPending}
                className="inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-lg bg-[#0284C7] px-3 py-1.5 text-xs font-semibold text-black"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Add Holiday</span>
              </button>
            </form>

            <ul className="mt-4 space-y-2">
              {(holidaysQuery.data ?? []).map((h) => (
                <li
                  key={h.id}
                  className="flex items-center justify-between rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] px-3 py-2 text-xs"
                >
                  <div>
                    <div className="font-semibold text-[#0F172A]">
                      {h.name}{' '}
                      <span className="rounded bg-[#EFF7FB] px-1.5 py-0.5 font-heading text-[10px] text-[#0369A1]">
                        {h.branchId ? 'Branch' : 'Org-Wide'}
                      </span>
                    </div>
                    <div className="font-heading text-[#475569]">
                      {h.holidayDate} ·{' '}
                      {h.isFullDay ? 'Full Day' : `${h.closedFrom}–${h.closedUntil}`}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Delete holiday ${h.name}`}
                    onClick={() => deleteHolidayMut.mutate(h.id)}
                    className="inline-flex min-h-9 min-w-9 items-center justify-center rounded-lg text-[#991B1B] hover:bg-[#FEE2E2]"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          </section>

          <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-12">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-heading text-base font-bold text-[#0F172A]">
                  Per-Slot Bucket Capacity Overrides
                </h2>
                <p className="text-xs text-[#475569]">
                  Override capacity on individual future slots without reducing below existing bookings.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Slot bucket service"
                  value={bucketServiceId}
                  onChange={(e) => setBucketServiceId(e.target.value)}
                  className="min-h-10 rounded-lg border border-[#CBD5E1] bg-white px-3 text-xs"
                >
                  {(servicesQuery.data ?? []).map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.code})
                    </option>
                  ))}
                </select>
                <input
                  aria-label="Slot bucket date"
                  type="date"
                  min={todayIsoDate(selectedBranch?.timezone)}
                  value={bucketDate}
                  onChange={(e) => setBucketDate(e.target.value)}
                  className="min-h-10 rounded-lg border border-[#CBD5E1] px-3 font-heading text-xs"
                />
              </div>
            </div>

            {slotAvailQuery.isLoading ? (
              <div className="mt-4">
                <SkeletonCard lines={2} />
              </div>
            ) : !(slotAvailQuery.data?.length ?? 0) ? (
              <p className="mt-4 text-xs text-[#475569]">
                No future slots generated for this date. Ensure operating hours are saved.
              </p>
            ) : (
              <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                {slotAvailQuery.data!.map((slot) => {
                  const existingBucket = (slotBucketsQuery.data ?? []).find(
                    (b) => b.slotStartUtc === slot.slotStartUtc,
                  );
                  const booked = existingBucket?.bookedCount ?? slot.capacity - slot.remaining;
                  const draftCap = bucketEdits[slot.slotStartUtc] ?? slot.capacity;
                  return (
                    <div
                      key={slot.slotStartUtc}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] p-2.5 text-xs"
                    >
                      <div>
                        <div className="font-heading font-bold text-[#0F172A]">
                          {slot.slotStartLocal.slice(11, 16)} (UTC{slot.utcOffset})
                        </div>
                        <div className="text-[11px] text-[#475569]">
                          Booked: {booked} / Cap: {slot.capacity}
                        </div>
                      </div>
                      <div className="flex items-center gap-1">
                        <input
                          aria-label={`Capacity for ${slot.slotStartLocal}`}
                          type="number"
                          min={Math.max(1, booked)}
                          max={500}
                          value={draftCap}
                          onChange={(e) =>
                            setBucketEdits((prev) => ({
                              ...prev,
                              [slot.slotStartUtc]: Number(e.target.value),
                            }))
                          }
                          className="min-h-8 w-14 rounded border border-[#CBD5E1] bg-white px-1.5 text-center font-heading text-xs"
                        />
                        <button
                          type="button"
                          disabled={overrideSlotCapMut.isPending}
                          onClick={() =>
                            overrideSlotCapMut.mutate({
                              slotStartUtc: slot.slotStartUtc,
                              capacity: draftCap,
                            })
                          }
                          className="min-h-8 rounded bg-[#0284C7] px-2 text-[11px] font-semibold text-black"
                        >
                          Set
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* QUEUE POLICIES & DST OVERRIDES */}
      {tab === 'policies' && (
        <section className="rounded-xl border border-[#E0F0F8] bg-white p-6">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-center gap-2 text-xs font-semibold text-[#475569]">
              <span>Policy Scope</span>
              <select
                aria-label="Policy scope"
                value={policyServiceId}
                onChange={(e) => setPolicyServiceId(e.target.value)}
                className="min-h-10 rounded-lg border border-[#CBD5E1] bg-white px-3 py-1.5 text-sm font-medium text-[#0F172A]"
              >
                <option value="">Branch Default (all services)</option>
                {(servicesQuery.data ?? []).map((s) => (
                  <option key={s.id} value={s.id}>
                    Service Override: {s.name} ({s.code})
                  </option>
                ))}
              </select>
            </label>
          </div>
          {policiesQuery.isLoading ? (
            <SkeletonCard lines={4} />
          ) : !policyDraft ? (
            <EmptyState
              title="No queue policy configured for this branch"
              description="Initialize a default branch policy (and default operating hours) or start editing a new branch policy."
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  <button
                    type="button"
                    disabled={!selectedBranchId || initBranchDefaultsMut.isPending}
                    onClick={() => initBranchDefaultsMut.mutate()}
                    className="inline-flex min-h-11 items-center rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black"
                  >
                    Initialize Default Hours &amp; Policy
                  </button>
                  <button
                    type="button"
                    disabled={!selectedBranchId}
                    onClick={() =>
                      setPolicyDraft(buildDefaultPolicyDraft(selectedBranchId, policyServiceId || null))
                    }
                    className="inline-flex min-h-11 items-center rounded-lg border border-[#0284C7] bg-white px-4 py-2 text-sm font-semibold text-[#0F172A]"
                  >
                    Create Policy Form
                  </button>
                </div>
              }
            />
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                savePolicyMut.mutate();
              }}
              className="space-y-5"
            >
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E0F0F8] pb-4">
                <div>
                  <h2 className="font-heading text-lg font-bold text-[#0F172A]">
                    Queue Policy &amp; DST Overrides ·{' '}
                    {policyDraft.id ? `Rule v${policyDraft.ruleVersion}` : 'New Service Override'}
                  </h2>
                  <p className="text-xs text-[#475569]">
                    Saving updates increments rule_version for newly created queue sessions.
                  </p>
                </div>
                <button
                  type="submit"
                  disabled={savePolicyMut.isPending}
                  className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#059669] px-5 py-2 text-sm font-semibold text-black hover:opacity-90"
                >
                  <Save className="h-4 w-4" aria-hidden="true" />
                  <span>
                    {savePolicyMut.isPending
                      ? 'Saving...'
                      : policyDraft.id
                        ? 'Save Policy'
                        : 'Create Service Policy'}
                  </span>
                </button>
              </div>

              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <label htmlFor="pol-order" className="block text-xs font-semibold text-[#475569]">
                    Ordering Mode
                  </label>
                  <select
                    id="pol-order"
                    value={policyDraft.orderingMode}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        orderingMode: e.target.value as OrderingMode,
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm"
                  >
                    <option value="fifo">FIFO</option>
                    <option value="appointment_priority">Appointment Priority</option>
                    <option value="weighted_priority">Weighted Priority</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="pol-dst" className="block text-xs font-semibold text-[#475569]">
                    DST Ambiguous Hour Policy
                  </label>
                  <select
                    id="pol-dst"
                    value={policyDraft.dstAmbiguousPolicy}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        dstAmbiguousPolicy: e.target.value as DstAmbiguousPolicy,
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm"
                  >
                    <option value="first_occurrence_only">First Occurrence Only</option>
                    <option value="exclude_ambiguous">Exclude Ambiguous Hour</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="pol-sla" className="block text-xs font-semibold text-[#475569]">
                    SLA Target Wait (minutes)
                  </label>
                  <input
                    id="pol-sla"
                    type="number"
                    min={1}
                    value={policyDraft.slaTargetWaitMinutes}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        slaTargetWaitMinutes: Number(e.target.value),
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                  />
                </div>

                <div>
                  <label htmlFor="pol-grace" className="block text-xs font-semibold text-[#475569]">
                    No-Show Grace (seconds)
                  </label>
                  <input
                    id="pol-grace"
                    type="number"
                    min={0}
                    value={policyDraft.noShowGraceSeconds}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        noShowGraceSeconds: Number(e.target.value),
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                  />
                </div>

                <div>
                  <label htmlFor="pol-appt-boost" className="block text-xs font-semibold text-[#475569]">
                    Appointment Boost
                  </label>
                  <input
                    id="pol-appt-boost"
                    type="number"
                    min={0}
                    value={policyDraft.appointmentPriorityBoost}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        appointmentPriorityBoost: Number(e.target.value),
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                  />
                </div>

                <div>
                  <label htmlFor="pol-acc-boost" className="block text-xs font-semibold text-[#475569]">
                    Accessibility Boost
                  </label>
                  <input
                    id="pol-acc-boost"
                    type="number"
                    min={0}
                    value={policyDraft.accessibilityPriorityBoost}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        accessibilityPriorityBoost: Number(e.target.value),
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                  />
                </div>

                <div>
                  <label htmlFor="pol-max-cap" className="block text-xs font-semibold text-[#475569]">
                    Max Queue Capacity (blank = unlimited)
                  </label>
                  <input
                    id="pol-max-cap"
                    type="number"
                    min={1}
                    value={policyDraft.maxQueueCapacity ?? ''}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        maxQueueCapacity: e.target.value ? Number(e.target.value) : null,
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                  />
                </div>

                <div>
                  <label htmlFor="pol-max-req" className="block text-xs font-semibold text-[#475569]">
                    Max Requeue Count
                  </label>
                  <input
                    id="pol-max-req"
                    type="number"
                    min={0}
                    max={10}
                    value={policyDraft.maxRequeueCount}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        maxRequeueCount: Number(e.target.value),
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                  />
                </div>

                <div>
                  <label htmlFor="pol-ci-early" className="block text-xs font-semibold text-[#475569]">
                    Check-In Early Window (min)
                  </label>
                  <input
                    id="pol-ci-early"
                    type="number"
                    min={0}
                    max={240}
                    value={policyDraft.checkinEarlyMinutes}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        checkinEarlyMinutes: Number(e.target.value),
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                  />
                </div>

                <div>
                  <label htmlFor="pol-ci-late" className="block text-xs font-semibold text-[#475569]">
                    Check-In Late Grace (min)
                  </label>
                  <input
                    id="pol-ci-late"
                    type="number"
                    min={0}
                    max={240}
                    value={policyDraft.checkinLateGraceMinutes}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        checkinLateGraceMinutes: Number(e.target.value),
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                  />
                </div>

                <div>
                  <label htmlFor="pol-cancel-cut" className="block text-xs font-semibold text-[#475569]">
                    Cancel Cutoff (min)
                  </label>
                  <input
                    id="pol-cancel-cut"
                    type="number"
                    min={0}
                    max={1440}
                    value={policyDraft.cancelCutoffMinutes}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        cancelCutoffMinutes: Number(e.target.value),
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                  />
                </div>

                <div>
                  <label htmlFor="pol-rs-cut" className="block text-xs font-semibold text-[#475569]">
                    Reschedule Cutoff (min)
                  </label>
                  <input
                    id="pol-rs-cut"
                    type="number"
                    min={0}
                    max={1440}
                    value={policyDraft.rescheduleCutoffMinutes}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        rescheduleCutoffMinutes: Number(e.target.value),
                      })
                    }
                    className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <label className="flex min-h-11 items-center gap-2 rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] px-3 text-xs font-semibold">
                  <input
                    type="checkbox"
                    checked={policyDraft.allowPublicWalkIn}
                    onChange={(e) =>
                      setPolicyDraft({ ...policyDraft, allowPublicWalkIn: e.target.checked })
                    }
                    className="h-4 w-4 accent-[#0284C7]"
                  />
                  <span>Allow Public Walk-In</span>
                </label>

                <label className="flex min-h-11 items-center gap-2 rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] px-3 text-xs font-semibold">
                  <input
                    type="checkbox"
                    checked={policyDraft.allowRequeueOnNotReady}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        allowRequeueOnNotReady: e.target.checked,
                      })
                    }
                    className="h-4 w-4 accent-[#0284C7]"
                  />
                  <span>Allow Requeue</span>
                </label>

                <label className="flex min-h-11 items-center gap-2 rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] px-3 text-xs font-semibold">
                  <input
                    type="checkbox"
                    checked={policyDraft.transferPolicyJson.allowCrossService}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        transferPolicyJson: {
                          ...policyDraft.transferPolicyJson,
                          allowCrossService: e.target.checked,
                        },
                      })
                    }
                    className="h-4 w-4 accent-[#0284C7]"
                  />
                  <span>Cross-Service Transfer</span>
                </label>

                <label className="flex min-h-11 items-center gap-2 rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] px-3 text-xs font-semibold">
                  <input
                    type="checkbox"
                    checked={policyDraft.transferPolicyJson.preservePriority}
                    onChange={(e) =>
                      setPolicyDraft({
                        ...policyDraft,
                        transferPolicyJson: {
                          ...policyDraft.transferPolicyJson,
                          preservePriority: e.target.checked,
                        },
                      })
                    }
                    className="h-4 w-4 accent-[#0284C7]"
                  />
                  <span>Preserve Priority on Transfer</span>
                </label>
              </div>
            </form>
          )}
        </section>
      )}

      {/* STAFF MEMBERSHIPS */}
      {tab === 'members' && (
        <div className="grid gap-6 lg:grid-cols-12">
          <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-7">
            <h2 className="font-heading text-base font-bold text-[#0F172A]">Staff Memberships</h2>
            {membersQuery.isLoading ? (
              <SkeletonCard lines={3} />
            ) : (
              <div className="mt-4 space-y-2.5">
                {(membersQuery.data ?? []).map((m) => (
                  <div
                    key={m.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E0F0F8] bg-[#F8FAFC] p-3.5 text-xs"
                  >
                    <div>
                      <div className="font-semibold text-[#0F172A]">
                        {m.fullName ?? m.email ?? m.userId}
                      </div>
                      <div className="font-heading text-[#0369A1]">
                        {m.role} · {m.branchName ?? 'Org-wide'} · {m.status}
                      </div>
                    </div>
                    {isOrgAdmin && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setEditingMember({ ...m })}
                          className="min-h-9 rounded-lg border border-[#CBD5E1] bg-white px-2.5 py-1 font-semibold text-[#0F172A]"
                        >
                          Edit Role
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            revokeMemberMut.mutate({
                              id: m.id,
                              status: m.status === 'active' ? 'revoked' : 'active',
                            })
                          }
                          className="min-h-9 rounded-lg border border-[#E0F0F8] bg-white px-3 py-1 font-semibold text-[#0F172A]"
                        >
                          {m.status === 'active' ? 'Revoke' : 'Restore'}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-5">
            <h2 className="font-heading text-base font-bold text-[#0F172A]">
              {isOrgAdmin ? 'Invite Staff Member' : 'Pending Invitations'}
            </h2>
            {isOrgAdmin ? (
              <>
                <p className="mt-1 text-xs text-[#475569]">
                  Staff must explicitly accept the email invitation before gaining tenant access.
                </p>
                {lastInviteLink && (
                  <div className="mt-3 rounded-lg border border-[#0284C7]/40 bg-[#EFF7FB] p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[#0F172A]">Dev Invitation Accept URL</span>
                      <button
                        type="button"
                        onClick={async () => {
                          if (navigator.clipboard) {
                            await navigator.clipboard.writeText(lastInviteLink);
                            setCopiedInvite(true);
                            window.setTimeout(() => setCopiedInvite(false), 1800);
                          }
                        }}
                        className="inline-flex items-center gap-1 rounded border border-[#0284C7] bg-white px-2 py-0.5 text-[11px] font-semibold"
                      >
                        {copiedInvite ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        <span>{copiedInvite ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                    <code className="mt-1 block break-all font-heading text-[11px] text-[#0369A1]">
                      {lastInviteLink}
                    </code>
                  </div>
                )}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    addMemberMut.mutate();
                  }}
                  className="mt-4 space-y-3"
                >
                  <div>
                    <label htmlFor="mem-email" className="block text-xs font-semibold text-[#475569]">
                      Staff Email
                    </label>
                    <input
                      id="mem-email"
                      type="email"
                      required
                      value={memEmail}
                      onChange={(e) => setMemEmail(e.target.value)}
                      className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label htmlFor="mem-role" className="block text-xs font-semibold text-[#475569]">
                      Role
                    </label>
                    <select
                      id="mem-role"
                      value={memRole}
                      onChange={(e) => setMemRole(e.target.value as Role)}
                      className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm"
                    >
                      <option value="receptionist">Receptionist</option>
                      <option value="service_agent">Service Agent</option>
                      <option value="branch_manager">Branch Manager</option>
                      <option value="org_admin">Organisation Admin</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="mem-branch" className="block text-xs font-semibold text-[#475569]">
                      Branch Scope (optional)
                    </label>
                    <select
                      id="mem-branch"
                      value={memBranchId}
                      onChange={(e) => setMemBranchId(e.target.value)}
                      className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm"
                    >
                      <option value="">Organisation-wide</option>
                      {(branchesQuery.data ?? []).map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <button
                    type="submit"
                    disabled={addMemberMut.isPending}
                    className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90"
                  >
                    {addMemberMut.isPending ? 'Sending...' : 'Send Staff Invitation'}
                  </button>
                </form>
              </>
            ) : (
              <p className="mt-1 text-xs text-[#475569]">
                Only Organisation Admins can invite, edit, or revoke staff memberships.
              </p>
            )}

            {(invitationsQuery.data ?? []).length > 0 && (
              <div className="mt-6 border-t border-[#E0F0F8] pt-4">
                <h3 className="font-heading text-xs font-bold uppercase tracking-wide text-[#475569]">
                  Pending Invitations
                </h3>
                <div className="mt-2 space-y-2">
                  {invitationsQuery.data!.map((inv) => (
                    <div
                      key={inv.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] px-3 py-2 text-xs"
                    >
                      <div>
                        <div className="font-semibold text-[#0F172A]">{inv.email}</div>
                        <div className="font-heading text-[#475569]">
                          {inv.role} · {inv.branchName ?? 'Org-wide'}
                        </div>
                      </div>
                      {isOrgAdmin && (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={resendInviteMut.isPending}
                            onClick={() => resendInviteMut.mutate(inv.id)}
                            className="rounded border border-[#0284C7]/40 bg-white px-2.5 py-1 font-semibold text-[#0369A1]"
                          >
                            Resend / Copy Link
                          </button>
                          <button
                            type="button"
                            onClick={() => revokeInviteMut.mutate(inv.id)}
                            className="rounded border border-[#DC2626]/40 px-2.5 py-1 font-semibold text-[#991B1B]"
                          >
                            Revoke
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* PLATFORM ADMIN & DLQ */}
      {tab === 'platform' && (
        <div className="space-y-6">
          {metricsQuery.data && (
            <section className="grid gap-3 rounded-xl border border-[#E0F0F8] bg-white p-5 sm:grid-cols-4">
              <div className="flex items-center gap-2.5">
                <Activity className="h-5 w-5 text-[#059669]" aria-hidden="true" />
                <div>
                  <div className="text-[11px] font-semibold text-[#475569]">Runtime Status</div>
                  <div className="font-heading text-sm font-bold text-[#0F172A]">
                    {metricsQuery.data.status.toUpperCase()} · {metricsQuery.data.uptimeSeconds}s
                  </div>
                </div>
              </div>
              <div>
                <div className="text-[11px] font-semibold text-[#475569]">SSE Connections</div>
                <div className="font-heading text-sm font-bold tabular-nums text-[#0F172A]">
                  {metricsQuery.data.sseConnections}
                </div>
              </div>
              <div>
                <div className="text-[11px] font-semibold text-[#475569]">Outbox Queue</div>
                <div className="font-heading text-sm font-bold tabular-nums text-[#0F172A]">
                  {metricsQuery.data.outbox.pending} pending · {metricsQuery.data.outbox.failed} failed
                </div>
              </div>
              <div>
                <div className="text-[11px] font-semibold text-[#475569]">Heap Memory</div>
                <div className="font-heading text-sm font-bold tabular-nums text-[#0F172A]">
                  {Math.round(metricsQuery.data.memory.heapUsedBytes / (1024 * 1024))} MB
                </div>
              </div>
            </section>
          )}

          <div className="grid gap-6 lg:grid-cols-12">
            <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-6">
              <h2 className="font-heading text-base font-bold text-[#0F172A]">
                Tenant Organisations
              </h2>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  createOrgMut.mutate();
                }}
                className="mt-4 grid gap-2 border-b border-[#E0F0F8] pb-4 sm:grid-cols-4"
              >
                <input
                  aria-label="Organisation name"
                  type="text"
                  required
                  value={orgName}
                  onChange={(e) => setOrgName(e.target.value)}
                  placeholder="Name"
                  className="min-h-10 rounded-lg border border-[#CBD5E1] px-2.5 text-xs"
                />
                <input
                  aria-label="Organisation slug"
                  type="text"
                  required
                  value={orgSlug}
                  onChange={(e) => setOrgSlug(e.target.value)}
                  placeholder="slug"
                  className="min-h-10 rounded-lg border border-[#CBD5E1] px-2.5 font-heading text-xs"
                />
                <input
                  aria-label="Organisation timezone"
                  type="text"
                  required
                  value={orgTz}
                  onChange={(e) => setOrgTz(e.target.value)}
                  placeholder="UTC"
                  className="min-h-10 rounded-lg border border-[#CBD5E1] px-2.5 font-heading text-xs"
                />
                <button
                  type="submit"
                  className="min-h-10 rounded-lg bg-[#059669] px-3 text-xs font-semibold text-black"
                >
                  Create Org
                </button>
              </form>

              <div className="mt-4 space-y-2">
                {(platformOrgsQuery.data ?? []).map((o) => (
                  <div
                    key={o.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] p-3 text-xs"
                  >
                    <div>
                      <div className="font-semibold text-[#0F172A]">{o.name}</div>
                      <div className="font-heading text-[#475569]">
                        {o.slug} · {o.timezone} · {o.branchCount ?? 0} branches ·{' '}
                        {o.counterCount ?? 0} counters
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="rounded bg-[#ECFDF5] px-2 py-0.5 font-semibold text-[#065F46]">
                        {o.status}
                      </span>
                      <button
                        type="button"
                        onClick={() => setEditingOrg({ ...o })}
                        className="rounded border border-[#CBD5E1] bg-white px-2.5 py-1 font-semibold text-[#0F172A]"
                      >
                        Manage
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 lg:col-span-6">
              <h2 className="font-heading text-base font-bold text-[#0F172A]">
                Dead-Letter Queue (DLQ)
              </h2>
              <div className="mt-4 space-y-2.5">
                {(dlqQuery.data ?? []).length === 0 ? (
                  <p className="text-sm text-[#475569]">No failed background jobs in DLQ.</p>
                ) : (
                  dlqQuery.data!.map((job) => (
                    <div
                      key={job.id}
                      className="rounded-lg border border-[#DC2626]/30 bg-[#FEF2F2] p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-heading font-bold text-[#0F172A]">
                          {job.queue} · #{job.jobId}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setDlqInspectJob(job)}
                            className="inline-flex min-h-9 items-center rounded-lg bg-white px-2.5 py-1 font-semibold text-[#0F172A] ring-1 ring-[#CBD5E1]"
                          >
                            Payload
                          </button>
                          <button
                            type="button"
                            onClick={() => setDlqRetryConfirm(job)}
                            className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-white px-2.5 py-1 font-semibold text-[#0F172A] ring-1 ring-[#DC2626]/40"
                          >
                            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Retry</span>
                          </button>
                        </div>
                      </div>
                      <p className="mt-1 text-[#991B1B]">{job.lastError}</p>
                      <div className="mt-1 font-heading text-[11px] text-[#475569]">
                        Attempts: {job.attempts} · {formatDateTimeShort(job.failedAt)}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        </div>
      )}

      {/* MODALS & AUDIT DRAWER */}
      <Modal
        open={Boolean(editingBranch)}
        onClose={() => setEditingBranch(null)}
        title={`Edit Branch · ${editingBranch?.name ?? ''}`}
      >
        {editingBranch && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              updateBranchMut.mutate({
                id: editingBranch.id,
                name: editingBranch.name.trim(),
                address: editingBranch.address?.trim() || null,
                timezone: editingBranch.timezone.trim(),
                status: editingBranch.status ?? 'active',
              });
            }}
            className="space-y-3"
          >
            <div>
              <label htmlFor="eb-name" className="block text-xs font-semibold text-[#475569]">
                Name
              </label>
              <input
                id="eb-name"
                type="text"
                required
                value={editingBranch.name}
                onChange={(e) => setEditingBranch({ ...editingBranch, name: e.target.value })}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 text-sm"
              />
            </div>
            <div>
              <label htmlFor="eb-tz" className="block text-xs font-semibold text-[#475569]">
                IANA Timezone
              </label>
              <input
                id="eb-tz"
                type="text"
                required
                value={editingBranch.timezone}
                onChange={(e) => setEditingBranch({ ...editingBranch, timezone: e.target.value })}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 font-heading text-sm"
              />
            </div>
            <div>
              <label htmlFor="eb-addr" className="block text-xs font-semibold text-[#475569]">
                Address
              </label>
              <input
                id="eb-addr"
                type="text"
                value={editingBranch.address ?? ''}
                onChange={(e) => setEditingBranch({ ...editingBranch, address: e.target.value })}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 text-sm"
              />
            </div>
            <div>
              <label htmlFor="eb-status" className="block text-xs font-semibold text-[#475569]">
                Status
              </label>
              <select
                id="eb-status"
                value={editingBranch.status ?? 'active'}
                onChange={(e) => setEditingBranch({ ...editingBranch, status: e.target.value })}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 text-sm"
              >
                <option value="active">Active</option>
                <option value="maintenance">Maintenance</option>
                <option value="inactive">Inactive</option>
              </select>
            </div>
            <button
              type="submit"
              disabled={updateBranchMut.isPending}
              className="min-h-11 w-full rounded-lg bg-[#059669] px-4 text-sm font-semibold text-black"
            >
              Save Branch
            </button>
          </form>
        )}
      </Modal>

      <Modal
        open={Boolean(editingService)}
        onClose={() => setEditingService(null)}
        title={`Edit Service · ${editingService?.name ?? ''}`}
      >
        {editingService && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              updateServiceMut.mutate(editingService);
            }}
            className="space-y-3"
          >
            <div>
              <label htmlFor="es-name" className="block text-xs font-semibold text-[#475569]">
                Name
              </label>
              <input
                id="es-name"
                type="text"
                required
                value={editingService.name}
                onChange={(e) => setEditingService({ ...editingService, name: e.target.value })}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 text-sm"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="es-code" className="block text-xs font-semibold text-[#475569]">
                  Code
                </label>
                <input
                  id="es-code"
                  type="text"
                  required
                  value={editingService.code}
                  onChange={(e) => setEditingService({ ...editingService, code: e.target.value })}
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 font-heading text-sm uppercase"
                />
              </div>
              <div>
                <label htmlFor="es-prefix" className="block text-xs font-semibold text-[#475569]">
                  Token Prefix
                </label>
                <input
                  id="es-prefix"
                  type="text"
                  required
                  maxLength={4}
                  value={editingService.tokenPrefix}
                  onChange={(e) =>
                    setEditingService({ ...editingService, tokenPrefix: e.target.value })
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 font-heading text-sm uppercase"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="es-avg" className="block text-xs font-semibold text-[#475569]">
                  Avg Duration (min)
                </label>
                <input
                  id="es-avg"
                  type="number"
                  min={1}
                  value={editingService.averageDurationMinutes}
                  onChange={(e) =>
                    setEditingService({
                      ...editingService,
                      averageDurationMinutes: Number(e.target.value),
                    })
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 font-heading text-sm"
                />
              </div>
              <div>
                <label htmlFor="es-slot" className="block text-xs font-semibold text-[#475569]">
                  Slot Duration (min)
                </label>
                <input
                  id="es-slot"
                  type="number"
                  min={5}
                  value={editingService.slotDurationMinutes}
                  onChange={(e) =>
                    setEditingService({
                      ...editingService,
                      slotDurationMinutes: Number(e.target.value),
                    })
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 font-heading text-sm"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="es-cap" className="block text-xs font-semibold text-[#475569]">
                  Slot Capacity
                </label>
                <input
                  id="es-cap"
                  type="number"
                  min={1}
                  value={editingService.slotCapacity}
                  onChange={(e) =>
                    setEditingService({
                      ...editingService,
                      slotCapacity: Number(e.target.value),
                    })
                  }
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 font-heading text-sm"
                />
              </div>
              <div>
                <label htmlFor="es-day-cap" className="block text-xs font-semibold text-[#475569]">
                  Daily Capacity
                </label>
                <input
                  id="es-day-cap"
                  type="number"
                  min={1}
                  value={editingService.capacityPerDay ?? ''}
                  onChange={(e) =>
                    setEditingService({
                      ...editingService,
                      capacityPerDay: e.target.value ? Number(e.target.value) : null,
                    })
                  }
                  placeholder="Unlimited"
                  className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 font-heading text-sm"
                />
              </div>
            </div>
            <button
              type="submit"
              disabled={updateServiceMut.isPending}
              className="min-h-11 w-full rounded-lg bg-[#059669] px-4 text-sm font-semibold text-black"
            >
              Save Service
            </button>
          </form>
        )}
      </Modal>

      <Modal
        open={Boolean(editingCounter)}
        onClose={() => setEditingCounter(null)}
        title={`Edit Counter · ${editingCounter?.name ?? ''}`}
      >
        {editingCounter && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              updateCounterMut.mutate({
                counterId: editingCounter.id,
                name: editingCounter.name.trim(),
                active: editingCounter.active,
                assignedUserId: editingCounter.assignedUserId ?? null,
              });
            }}
            className="space-y-3"
          >
            <div>
              <label htmlFor="ec-name" className="block text-xs font-semibold text-[#475569]">
                Counter Name
              </label>
              <input
                id="ec-name"
                type="text"
                required
                value={editingCounter.name}
                onChange={(e) => setEditingCounter({ ...editingCounter, name: e.target.value })}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 text-sm"
              />
            </div>
            <div>
              <label htmlFor="ec-agent" className="block text-xs font-semibold text-[#475569]">
                Assigned Service Agent
              </label>
              <select
                id="ec-agent"
                value={editingCounter.assignedUserId ?? ''}
                onChange={(e) =>
                  setEditingCounter({
                    ...editingCounter,
                    assignedUserId: e.target.value || null,
                  })
                }
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 text-sm"
              >
                <option value="">Unassigned (any branch agent)</option>
                {staffAgents.map((a) => (
                  <option key={a.id} value={a.userId ?? ''}>
                    {a.fullName ?? a.email} ({a.branchName ?? 'Org-wide'})
                  </option>
                ))}
              </select>
            </div>
            <label className="flex min-h-10 items-center gap-2 text-xs font-semibold">
              <input
                type="checkbox"
                checked={editingCounter.active}
                onChange={(e) =>
                  setEditingCounter({ ...editingCounter, active: e.target.checked })
                }
                className="h-4 w-4 accent-[#0284C7]"
              />
              <span>Counter active</span>
            </label>
            <button
              type="submit"
              disabled={updateCounterMut.isPending}
              className="min-h-11 w-full rounded-lg bg-[#059669] px-4 text-sm font-semibold text-black"
            >
              Save Counter
            </button>
          </form>
        )}
      </Modal>

      <Modal
        open={Boolean(editingMember)}
        onClose={() => setEditingMember(null)}
        title={`Edit Membership · ${editingMember?.fullName ?? editingMember?.email ?? ''}`}
      >
        {editingMember && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              updateMemberMut.mutate({
                id: editingMember.id,
                role: editingMember.role,
                branchId: editingMember.branchId ?? null,
              });
            }}
            className="space-y-3"
          >
            <div>
              <label htmlFor="em-role" className="block text-xs font-semibold text-[#475569]">
                Role
              </label>
              <select
                id="em-role"
                value={editingMember.role}
                onChange={(e) =>
                  setEditingMember({ ...editingMember, role: e.target.value as Role })
                }
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 text-sm"
              >
                <option value="customer">Customer</option>
                <option value="receptionist">Receptionist</option>
                <option value="service_agent">Service Agent</option>
                <option value="branch_manager">Branch Manager</option>
                <option value="org_admin">Organisation Admin</option>
              </select>
            </div>
            <div>
              <label htmlFor="em-branch" className="block text-xs font-semibold text-[#475569]">
                Branch Scope
              </label>
              <select
                id="em-branch"
                value={editingMember.branchId ?? ''}
                onChange={(e) =>
                  setEditingMember({ ...editingMember, branchId: e.target.value || null })
                }
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 text-sm"
              >
                <option value="">Organisation-wide</option>
                {(branchesQuery.data ?? []).map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              disabled={updateMemberMut.isPending}
              className="min-h-11 w-full rounded-lg bg-[#059669] px-4 text-sm font-semibold text-black"
            >
              Save Membership
            </button>
          </form>
        )}
      </Modal>

      <Modal
        open={Boolean(editingOrg)}
        onClose={() => setEditingOrg(null)}
        title={`Manage Tenant · ${editingOrg?.name ?? ''}`}
      >
        {editingOrg && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              updateOrgMut.mutate({
                id: editingOrg.id,
                name: editingOrg.name.trim(),
                timezone: editingOrg.timezone.trim(),
                status: editingOrg.status,
              });
            }}
            className="space-y-3"
          >
            <div>
              <label htmlFor="eo-name" className="block text-xs font-semibold text-[#475569]">
                Organisation Name
              </label>
              <input
                id="eo-name"
                type="text"
                required
                value={editingOrg.name}
                onChange={(e) => setEditingOrg({ ...editingOrg, name: e.target.value })}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 text-sm"
              />
            </div>
            <div>
              <label htmlFor="eo-tz" className="block text-xs font-semibold text-[#475569]">
                Default Timezone
              </label>
              <input
                id="eo-tz"
                type="text"
                required
                value={editingOrg.timezone}
                onChange={(e) => setEditingOrg({ ...editingOrg, timezone: e.target.value })}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 font-heading text-sm"
              />
            </div>
            <div>
              <label htmlFor="eo-status" className="block text-xs font-semibold text-[#475569]">
                Status
              </label>
              <select
                id="eo-status"
                value={editingOrg.status}
                onChange={(e) =>
                  setEditingOrg({
                    ...editingOrg,
                    status: e.target.value as 'active' | 'suspended' | 'archived',
                  })
                }
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 text-sm"
              >
                <option value="active">Active</option>
                <option value="suspended">Suspended</option>
                <option value="archived">Archived</option>
              </select>
            </div>
            <button
              type="submit"
              disabled={updateOrgMut.isPending}
              className="min-h-11 w-full rounded-lg bg-[#059669] px-4 text-sm font-semibold text-black"
            >
              Save Organisation
            </button>
          </form>
        )}
      </Modal>

      <Modal
        open={Boolean(dlqInspectJob)}
        onClose={() => setDlqInspectJob(null)}
        title={`DLQ Payload · ${dlqInspectJob?.queue ?? ''}`}
      >
        {dlqInspectJob && (
          <div className="space-y-3 text-xs">
            <div className="font-heading font-semibold text-[#0F172A]">
              Job #{dlqInspectJob.jobId}
            </div>
            <pre className="max-h-72 overflow-auto rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] p-3 font-heading text-[11px] text-[#0F172A]">
              {JSON.stringify(dlqInspectJob.payload ?? { error: dlqInspectJob.lastError }, null, 2)}
            </pre>
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(dlqRetryConfirm)}
        onClose={() => setDlqRetryConfirm(null)}
        title="Confirm DLQ Retry"
      >
        {dlqRetryConfirm && (
          <div className="space-y-4 text-sm">
            <p className="text-[#475569]">
              Re-queue job <code className="font-heading font-semibold">{dlqRetryConfirm.jobId}</code>{' '}
              on <code className="font-heading font-semibold">{dlqRetryConfirm.queue}</code>?
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDlqRetryConfirm(null)}
                className="min-h-10 rounded-lg border border-[#CBD5E1] px-4 text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={retryDlqMut.isPending}
                onClick={() => retryDlqMut.mutate(dlqRetryConfirm.jobId)}
                className="min-h-10 rounded-lg bg-[#059669] px-4 text-xs font-semibold text-black"
              >
                {retryDlqMut.isPending ? 'Retrying...' : 'Confirm Retry'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={auditOpen}
        onClose={() => setAuditOpen(false)}
        title="Branch Queue Audit Events"
      >
        {auditEventsQuery.isLoading ? (
          <SkeletonCard lines={4} />
        ) : auditEventsQuery.isError ? (
          <ErrorAlert error={auditEventsQuery.error} />
        ) : !(auditEventsQuery.data?.length ?? 0) ? (
          <p className="text-sm text-[#475569]">No audit events recorded for this branch yet.</p>
        ) : (
          <div className="max-h-96 space-y-2 overflow-y-auto">
            {auditEventsQuery.data!.map((ev) => (
              <div
                key={ev.id}
                className="rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] p-3 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-heading font-bold text-[#0F172A]">{ev.eventType}</span>
                  <span className="font-heading text-[#475569]">
                    {formatDateTimeShort(ev.createdAt, selectedBranch?.timezone)}
                  </span>
                </div>
                <div className="mt-1 text-[#475569]">
                  {ev.fromStatus ?? 'none'} → {ev.toStatus} · Actor: {ev.actorRole ?? 'system'}
                  {ev.reason ? ` · ${ev.reason}` : ''}
                </div>
              </div>
            ))}
          </div>
        )}
      </Modal>
    </AppShell>
  );
}
