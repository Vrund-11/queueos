import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpCircle,
  Check,
  CheckCircle2,
  Copy,
  PlusCircle,
  Radio,
  Search,
  Ticket,
  UserCheck,
  XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  AppShell,
  EmptyState,
  ErrorAlert,
  Modal,
  SkeletonCard,
  StatusBadge,
} from '../components/ui.js';
import { queueApi, type QueueTokenItem, type WalkInResponse } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatWaitEstimate, TOKEN_SOURCE_LABELS } from '../lib/format.js';
import { createIdempotencyKey } from '../lib/idempotency.js';
import { useQueueSse } from '../lib/sse.js';
import { extractPublicToken } from './JoinQueuePage.js';

export default function ReceptionPage() {
  const { branchId: routeBranchId } = useParams<{ branchId?: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { user, activeMembership, activeRole, accessToken, isBootstrapping } = useAuth();

  const [selectedBranchId, setSelectedBranchId] = useState<string>(
    routeBranchId ?? activeMembership?.branchId ?? '',
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [walkInOpen, setWalkInOpen] = useState(false);
  const [walkInServiceId, setWalkInServiceId] = useState('');
  const [walkInName, setWalkInName] = useState('');
  const [walkInContact, setWalkInContact] = useState('');
  const [walkInElderly, setWalkInElderly] = useState(false);
  const [issuedTicket, setIssuedTicket] = useState<WalkInResponse | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const [priorityTarget, setPriorityTarget] = useState<QueueTokenItem | null>(null);
  const [priorityBoost, setPriorityBoost] = useState(25);
  const [priorityReason, setPriorityReason] = useState('');

  const [checkInCode, setCheckInCode] = useState('');
  const walkInKeyRef = useRef(createIdempotencyKey('rcpwi'));

  useEffect(() => {
    if (routeBranchId) {
      setSelectedBranchId(routeBranchId);
    }
  }, [routeBranchId]);

  const branchesQuery = useQuery({
    queryKey: ['staff-branches'],
    queryFn: () => queueApi.listBranches(),
    enabled: Boolean(user),
  });

  const isBranchLocked = Boolean(
    activeMembership?.branchId &&
      activeRole !== 'org_admin' &&
      !user?.isPlatformAdmin,
  );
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
    } else if (isBranchLocked && activeMembership?.branchId && selectedBranchId !== activeMembership.branchId) {
      setSelectedBranchId(activeMembership.branchId);
    }
  }, [visibleBranches, selectedBranchId, isBranchLocked, activeMembership?.branchId]);

  const servicesQuery = useQuery({
    queryKey: ['public-services', selectedBranchId],
    queryFn: () => queueApi.listPublicServices(selectedBranchId),
    enabled: Boolean(selectedBranchId),
  });

  useEffect(() => {
    if (servicesQuery.data && servicesQuery.data.length > 0 && !walkInServiceId) {
      setWalkInServiceId(servicesQuery.data[0]!.id);
    }
  }, [servicesQuery.data, walkInServiceId]);

  const todayQuery = useQuery({
    queryKey: ['reception-today-queues', selectedBranchId],
    queryFn: () => queueApi.getTodayQueues(selectedBranchId),
    enabled: Boolean(user && selectedBranchId),
    refetchInterval: 15_000,
  });

  const streamUrls = useMemo(
    () =>
      (todayQuery.data?.sessions ?? []).map(
        (s) => `/api/v1/queues/${encodeURIComponent(s.queueSessionId)}/stream`,
      ),
    [todayQuery.data?.sessions],
  );

  const { connectionState } = useQueueSse({
    streamUrls,
    accessToken,
    enabled: Boolean(user && accessToken && streamUrls.length > 0),
    onEvent: () => {
      void qc.invalidateQueries({ queryKey: ['reception-today-queues', selectedBranchId] });
    },
    onPollFallback: () => {
      void todayQuery.refetch();
    },
  });

  const walkInMut = useMutation({
    mutationFn: () =>
      queueApi.createWalkIn(
        {
          branchId: selectedBranchId,
          serviceId: walkInServiceId,
          customer: {
            name: walkInName.trim(),
            phoneOrEmail: walkInContact.trim() || undefined,
            accessibilityFlags: { elderly: walkInElderly },
          },
        },
        walkInKeyRef.current,
      ),
    onSuccess: (res) => {
      setIssuedTicket(res);
      walkInKeyRef.current = createIdempotencyKey('rcpwi');
      setWalkInName('');
      setWalkInContact('');
      setWalkInElderly(false);
      void qc.invalidateQueries({ queryKey: ['reception-today-queues', selectedBranchId] });
    },
  });

  const checkInTokenMut = useMutation({
    mutationFn: (tokenId: string) =>
      queueApi.checkInToken(tokenId, undefined, createIdempotencyKey('ci')),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['reception-today-queues', selectedBranchId] });
    },
  });

  const checkInByCodeMut = useMutation({
    mutationFn: async () => {
      const code = checkInCode.trim().toUpperCase();
      if (!code || !selectedBranchId) {
        throw new Error('Select a branch and enter confirmation code.');
      }
      return queueApi.checkInPublicAppointment({
        branchId: selectedBranchId,
        confirmationCode: code,
      });
    },
    onSuccess: () => {
      setCheckInCode('');
      void qc.invalidateQueries({ queryKey: ['reception-today-queues', selectedBranchId] });
    },
  });

  const checkInApptMut = useMutation({
    mutationFn: (appointmentId: string) => queueApi.checkInMyAppointment(appointmentId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['reception-today-queues', selectedBranchId] });
    },
  });

  const sessionLifecycleMut = useMutation({
    mutationFn: (vars: {
      queueSessionId?: string;
      serviceId?: string;
      action: 'open' | 'pause' | 'close';
    }) => {
      if (vars.queueSessionId) {
        if (vars.action === 'open') return queueApi.openQueueSession(vars.queueSessionId);
        if (vars.action === 'pause') return queueApi.pauseQueueSession(vars.queueSessionId);
        return queueApi.closeQueueSession(vars.queueSessionId);
      }
      if (!selectedBranchId || !vars.serviceId) {
        throw new Error('Branch and service required to open session.');
      }
      return queueApi.openBranchQueueSession(selectedBranchId, vars.serviceId, 'open');
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['reception-today-queues', selectedBranchId] });
    },
  });

  const counterLifecycleMut = useMutation({
    mutationFn: (vars: { counterId: string; action: 'open' | 'pause' | 'close' }) => {
      if (vars.action === 'open') return queueApi.openCounter(vars.counterId);
      if (vars.action === 'pause') return queueApi.pauseCounter(vars.counterId);
      return queueApi.closeCounter(vars.counterId);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['reception-today-queues', selectedBranchId] });
    },
  });

  const cancelMut = useMutation({
    mutationFn: (tokenId: string) =>
      queueApi.cancelToken(tokenId, createIdempotencyKey('ct')),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['reception-today-queues', selectedBranchId] });
    },
  });

  const priorityMut = useMutation({
    mutationFn: () => {
      if (!priorityTarget) throw new Error('No token selected');
      return queueApi.overrideTokenPriority(
        priorityTarget.id,
        priorityBoost,
        priorityReason.trim(),
      );
    },
    onSuccess: () => {
      setPriorityTarget(null);
      setPriorityReason('');
      void qc.invalidateQueries({ queryKey: ['reception-today-queues', selectedBranchId] });
    },
  });

  const filteredTokens = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = todayQuery.data?.tokens ?? [];
    if (!q) return list;
    return list.filter(
      (t) =>
        t.displayCode.toLowerCase().includes(q) ||
        (t.confirmationCode ?? '').toLowerCase().includes(q) ||
        (t.customerName ?? '').toLowerCase().includes(q) ||
        (t.serviceName ?? '').toLowerCase().includes(q),
    );
  }, [todayQuery.data?.tokens, searchQuery]);

  const filteredAppointments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = (todayQuery.data?.appointments ?? []).filter((a) => a.status === 'booked');
    if (!q) return list;
    return list.filter(
      (a) =>
        a.confirmationCode.toLowerCase().includes(q) ||
        a.customerName.toLowerCase().includes(q) ||
        a.serviceName.toLowerCase().includes(q),
    );
  }, [todayQuery.data?.appointments, searchQuery]);

  const canManageCounters =
    activeRole === 'branch_manager' || activeRole === 'org_admin' || Boolean(user?.isPlatformAdmin);
  const canOverridePriority =
    activeRole === 'branch_manager' || activeRole === 'org_admin' || Boolean(user?.isPlatformAdmin);

  if (!isBootstrapping && !user) {
    return (
      <AppShell title="Reception Desk">
        <EmptyState
          title="Staff authentication required"
          description="Sign in as a receptionist, branch manager, or organisation admin to manage today's queues."
          action={
            <Link
              to="/login"
              className="inline-flex min-h-11 items-center rounded-lg bg-[#059669] px-5 py-2 text-sm font-semibold text-black"
            >
              Staff Sign In
            </Link>
          }
        />
      </AppShell>
    );
  }

  return (
    <AppShell
      title="Reception Desk"
      subtitle="Today's branch queues, walk-in ticket issuance, and appointment check-in."
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[#E0F0F8] bg-white px-3 py-1.5 font-heading text-xs font-semibold text-[#0F172A]">
            <Radio
              className={`h-3.5 w-3.5 ${connectionState === 'connected' ? 'text-[#059669]' : 'text-[#D97706]'}`}
              aria-hidden="true"
            />
            <span>{connectionState === 'connected' ? 'SSE Live' : 'Syncing'}</span>
          </span>

          <select
            aria-label="Reception branch"
            value={selectedBranchId}
            disabled={isBranchLocked}
            onChange={(e) => {
              const id = e.target.value;
              setSelectedBranchId(id);
              walkInKeyRef.current = createIdempotencyKey('rcpwi');
              if (id) navigate(`/reception/${id}`, { replace: true });
            }}
            className="min-h-11 rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm font-medium text-[#0F172A] disabled:opacity-70"
          >
            {visibleBranches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => {
              setIssuedTicket(null);
              walkInKeyRef.current = createIdempotencyKey('rcpwi');
              setWalkInOpen(true);
            }}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90"
          >
            <PlusCircle className="h-4 w-4" aria-hidden="true" />
            <span>Issue Walk-In</span>
          </button>
        </div>
      }
    >
      {(todayQuery.isError ||
        checkInTokenMut.isError ||
        checkInApptMut.isError ||
        cancelMut.isError ||
        checkInByCodeMut.isError ||
        sessionLifecycleMut.isError ||
        counterLifecycleMut.isError) && (
        <ErrorAlert
          error={
            todayQuery.error ??
            checkInTokenMut.error ??
            checkInApptMut.error ??
            cancelMut.error ??
            checkInByCodeMut.error ??
            sessionLifecycleMut.error ??
            counterLifecycleMut.error
          }
          onRetry={() => void todayQuery.refetch()}
          className="mb-6"
        />
      )}

      {/* Service Session Overview */}
      <section aria-label="Today's queue sessions" className="mb-6">
        {todayQuery.isLoading ? (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <SkeletonCard lines={2} />
            <SkeletonCard lines={2} />
          </div>
        ) : !todayQuery.data?.sessions.length ? (
          <EmptyState
            icon={Ticket}
            title="No active queue sessions today"
            description="Open a service queue session or issue a walk-in token to start today's queue."
            action={
              <div className="flex flex-wrap justify-center gap-2">
                {servicesQuery.data?.[0] && (
                  <button
                    type="button"
                    disabled={sessionLifecycleMut.isPending}
                    onClick={() =>
                      sessionLifecycleMut.mutate({
                        serviceId: servicesQuery.data![0]!.id,
                        action: 'open',
                      })
                    }
                    className="inline-flex min-h-11 items-center rounded-lg border border-[#0284C7] bg-white px-4 py-2 text-sm font-semibold text-[#0F172A]"
                  >
                    Open {servicesQuery.data[0].name} Session
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setIssuedTicket(null);
                    walkInKeyRef.current = createIdempotencyKey('rcpwi');
                    setWalkInOpen(true);
                  }}
                  className="inline-flex min-h-11 items-center rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black"
                >
                  Issue First Walk-In
                </button>
              </div>
            }
          />
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {todayQuery.data.sessions.map((sess) => {
              const est = formatWaitEstimate(
                sess.estimatedWaitMinutes,
                sess.openCounters,
                sess.estimateReason,
              );
              return (
                <article
                  key={sess.queueSessionId}
                  className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h2 className="font-heading text-base font-bold text-[#0F172A]">
                        {sess.serviceName}
                      </h2>
                      <div className="font-heading text-xs text-[#475569]">
                        {sess.serviceCode} · {sess.businessDate} ·{' '}
                        <span className="uppercase">{sess.status}</span>
                      </div>
                    </div>
                    <span className="rounded-full bg-[#EFF7FB] px-2.5 py-0.5 font-heading text-xs font-semibold text-[#0F172A]">
                      {sess.openCounters} open
                    </span>
                  </div>

                  <dl className="mt-4 grid grid-cols-3 gap-2 text-center">
                    <div className="rounded-lg bg-[#EFF7FB] p-2">
                      <dt className="text-[11px] font-semibold text-[#475569]">Waiting</dt>
                      <dd className="font-heading text-xl font-bold tabular-nums text-[#0F172A]">
                        {sess.waitingCount}
                      </dd>
                    </div>
                    <div className="rounded-lg bg-[#FEF3C7] p-2">
                      <dt className="text-[11px] font-semibold text-[#78350F]">Called</dt>
                      <dd className="font-heading text-xl font-bold tabular-nums text-[#78350F]">
                        {sess.calledCount}
                      </dd>
                    </div>
                    <div className="rounded-lg bg-[#ECFDF5] p-2">
                      <dt className="text-[11px] font-semibold text-[#065F46]">Serving</dt>
                      <dd className="font-heading text-xl font-bold tabular-nums text-[#065F46]">
                        {sess.servingCount}
                      </dd>
                    </div>
                  </dl>

                  <div className="mt-3 flex items-center justify-between border-t border-[#E0F0F8] pt-3 text-xs">
                    <span className="text-[#475569]">Wait Estimate</span>
                    <span className="font-heading font-semibold text-[#0F172A]">{est.text}</span>
                  </div>

                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {sess.status !== 'open' && (
                      <button
                        type="button"
                        disabled={sessionLifecycleMut.isPending}
                        onClick={() =>
                          sessionLifecycleMut.mutate({
                            queueSessionId: sess.queueSessionId,
                            action: 'open',
                          })
                        }
                        className="min-h-8 rounded border border-[#059669] bg-[#ECFDF5] px-2.5 py-1 text-[11px] font-semibold text-[#064E3B]"
                      >
                        Open
                      </button>
                    )}
                    {sess.status === 'open' && (
                      <button
                        type="button"
                        disabled={sessionLifecycleMut.isPending}
                        onClick={() =>
                          sessionLifecycleMut.mutate({
                            queueSessionId: sess.queueSessionId,
                            action: 'pause',
                          })
                        }
                        className="min-h-8 rounded border border-[#D97706] bg-[#FEF3C7] px-2.5 py-1 text-[11px] font-semibold text-[#78350F]"
                      >
                        Pause
                      </button>
                    )}
                    {sess.status !== 'closed' && (
                      <button
                        type="button"
                        disabled={sessionLifecycleMut.isPending}
                        onClick={() =>
                          sessionLifecycleMut.mutate({
                            queueSessionId: sess.queueSessionId,
                            action: 'close',
                          })
                        }
                        className="min-h-8 rounded border border-[#CBD5E1] bg-[#F8FAFC] px-2.5 py-1 text-[11px] font-semibold text-[#0F172A]"
                      >
                        Close
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Counters Overview */}
      {(todayQuery.data?.counters?.length ?? 0) > 0 && (
        <section aria-label="Branch counters status" className="mb-6 rounded-xl border border-[#E0F0F8] bg-white p-5">
          <h2 className="font-heading text-sm font-bold uppercase tracking-wide text-[#475569]">
            Branch Counters
          </h2>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {todayQuery.data!.counters!.map((ctr) => (
              <div
                key={ctr.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] px-3.5 py-2.5 text-xs"
              >
                <div>
                  <div className="font-heading font-bold text-[#0F172A]">{ctr.name}</div>
                  <div className="text-[#475569]">Status: {ctr.status}</div>
                </div>
                <div className="flex items-center gap-1.5">
                  <StatusBadge kind="counter" status={ctr.status} />
                  {canManageCounters && (
                    <>
                      {ctr.status !== 'open' && (
                        <button
                          type="button"
                          onClick={() =>
                            counterLifecycleMut.mutate({ counterId: ctr.id, action: 'open' })
                          }
                          className="rounded border border-[#059669] px-2 py-1 font-semibold text-[#065F46]"
                        >
                          Open
                        </button>
                      )}
                      {ctr.status === 'open' && (
                        <button
                          type="button"
                          onClick={() =>
                            counterLifecycleMut.mutate({ counterId: ctr.id, action: 'pause' })
                          }
                          className="rounded border border-[#D97706] px-2 py-1 font-semibold text-[#78350F]"
                        >
                          Pause
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Booked Arrivals Today */}
      {filteredAppointments.length > 0 && (
        <section aria-label="Expected booked appointments" className="mb-6 rounded-xl border border-[#E0F0F8] bg-white p-5">
          <h2 className="font-heading text-sm font-bold uppercase tracking-wide text-[#475569]">
            Booked Arrivals Today ({filteredAppointments.length})
          </h2>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {filteredAppointments.map((appt) => (
              <div
                key={appt.id}
                className="flex items-center justify-between gap-3 rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] p-3 text-xs"
              >
                <div>
                  <div className="font-heading font-bold text-[#0F172A]">
                    {appt.confirmationCode} · {appt.customerName}
                  </div>
                  <div className="text-[#475569]">
                    {appt.serviceName} ({appt.serviceCode})
                  </div>
                </div>
                <button
                  type="button"
                  disabled={checkInApptMut.isPending}
                  onClick={() => checkInApptMut.mutate(appt.id)}
                  className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-[#059669] px-3 py-1.5 font-semibold text-black hover:opacity-90"
                >
                  <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Check In</span>
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Quick Check-In + Filter */}
      <section className="mb-6 grid gap-4 rounded-xl border border-[#E0F0F8] bg-white p-5 lg:grid-cols-12">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            checkInByCodeMut.mutate();
          }}
          className="flex flex-col gap-2 sm:flex-row lg:col-span-6"
        >
          <label htmlFor="rcp-checkin-code" className="sr-only">
            Check in by confirmation code
          </label>
          <input
            id="rcp-checkin-code"
            type="text"
            value={checkInCode}
            onChange={(e) => setCheckInCode(e.target.value)}
            placeholder="Check in confirmation code (e.g. QS-SUN01)"
            className="min-h-11 flex-1 rounded-lg border border-[#CBD5E1] px-3.5 py-2 font-heading text-sm uppercase text-[#0F172A]"
          />
          <button
            type="submit"
            disabled={!checkInCode.trim() || checkInByCodeMut.isPending}
            className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg bg-[#0284C7] px-4 py-2 text-sm font-semibold text-black hover:opacity-90 disabled:opacity-50"
          >
            <UserCheck className="h-4 w-4" aria-hidden="true" />
            <span>Check In</span>
          </button>
        </form>

        <div className="relative lg:col-span-6">
          <Search
            className="pointer-events-none absolute left-3.5 top-3.5 h-4 w-4 text-[#64748B]"
            aria-hidden="true"
          />
          <label htmlFor="rcp-search" className="sr-only">
            Filter today's tokens
          </label>
          <input
            id="rcp-search"
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search token code, confirmation code, visitor name, or service"
            className="min-h-11 w-full rounded-lg border border-[#CBD5E1] pl-10 pr-3.5 py-2 text-sm text-[#0F172A]"
          />
        </div>
      </section>

      {/* Tokens Table */}
      <section className="overflow-hidden rounded-xl border border-[#E0F0F8] bg-white shadow-xs">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-[#E0F0F8] bg-[#EFF7FB] text-xs uppercase tracking-wide text-[#475569]">
              <tr>
                <th scope="col" className="px-4 py-3 font-heading">
                  Token
                </th>
                <th scope="col" className="px-4 py-3 font-heading">
                  Service
                </th>
                <th scope="col" className="px-4 py-3 font-heading">
                  Source
                </th>
                <th scope="col" className="px-4 py-3 font-heading">
                  Visitor / Ref
                </th>
                <th scope="col" className="px-4 py-3 font-heading">
                  Status
                </th>
                <th scope="col" className="px-4 py-3 font-heading">
                  Priority
                </th>
                <th scope="col" className="px-4 py-3 text-right font-heading">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E0F0F8]">
              {filteredTokens.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-sm text-[#475569]">
                    No matching queue tokens found for today.
                  </td>
                </tr>
              ) : (
                filteredTokens.map((tok) => (
                  <tr key={tok.id} className="hover:bg-[#F8FAFC]">
                    <td className="px-4 py-3 font-heading text-base font-bold tabular-nums text-[#0F172A]">
                      {tok.displayCode}
                    </td>
                    <td className="px-4 py-3 text-[#0F172A]">
                      {tok.serviceName ?? tok.serviceCode ?? '—'}
                    </td>
                    <td className="px-4 py-3 text-xs font-medium text-[#475569]">
                      {TOKEN_SOURCE_LABELS[tok.source]}
                    </td>
                    <td className="px-4 py-3 text-xs text-[#475569]">
                      <div>{tok.customerName ?? 'Visitor'}</div>
                      {tok.confirmationCode && (
                        <div className="font-heading text-[11px] text-[#0369A1]">
                          {tok.confirmationCode}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge kind="token" status={tok.status} />
                    </td>
                    <td className="px-4 py-3 font-heading text-xs tabular-nums text-[#0F172A]">
                      {tok.priority}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end gap-1.5">
                        {tok.status === 'booked' && (
                          <button
                            type="button"
                            disabled={checkInTokenMut.isPending}
                            onClick={() => checkInTokenMut.mutate(tok.id)}
                            className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-[#059669] px-2.5 py-1 text-xs font-semibold text-black hover:opacity-90"
                          >
                            <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Check In</span>
                          </button>
                        )}

                        {canOverridePriority &&
                          (tok.status === 'waiting' || tok.status === 'checked_in') && (
                            <button
                              type="button"
                              onClick={() => setPriorityTarget(tok)}
                              className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-[#0284C7] bg-white px-2.5 py-1 text-xs font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
                            >
                              <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Boost</span>
                            </button>
                          )}

                        {(tok.status === 'booked' || tok.status === 'waiting') && (
                          <button
                            type="button"
                            disabled={cancelMut.isPending}
                            onClick={() => cancelMut.mutate(tok.id)}
                            className="inline-flex min-h-9 items-center gap-1 rounded-lg border border-[#DC2626]/40 bg-white px-2.5 py-1 text-xs font-semibold text-[#991B1B] hover:bg-[#FEF2F2]"
                          >
                            <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Cancel</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Walk-In Modal */}
      <Modal
        open={walkInOpen}
        onClose={() => setWalkInOpen(false)}
        title="Issue Walk-In Queue Token"
      >
        {issuedTicket ? (
          <div className="space-y-4">
            <div className="flex items-center gap-2 text-[#065F46]">
              <CheckCircle2 className="h-6 w-6 text-[#059669]" aria-hidden="true" />
              <span className="font-heading text-base font-bold text-[#0F172A]">
                Token {issuedTicket.displayCode} Issued
              </span>
            </div>
            <div className="rounded-xl border border-[#E0F0F8] bg-[#EFF7FB] p-4">
              <div className="font-heading text-3xl font-bold tabular-nums text-[#0F172A]">
                {issuedTicket.displayCode}
              </div>
              <p className="mt-1 text-xs text-[#475569]">
                Position ahead: {issuedTicket.positionAhead}
              </p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <code className="flex-1 truncate rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] px-3 py-2 font-heading text-xs">
                {issuedTicket.publicTrackingUrl}
              </code>
              <button
                type="button"
                onClick={async () => {
                  if (navigator.clipboard) {
                    await navigator.clipboard.writeText(issuedTicket.publicTrackingUrl);
                    setCopiedUrl(true);
                    window.setTimeout(() => setCopiedUrl(false), 1800);
                  }
                }}
                className="inline-flex min-h-10 items-center justify-center gap-1 rounded-lg border border-[#0284C7] px-3 py-1.5 text-xs font-semibold"
              >
                {copiedUrl ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedUrl ? 'Copied' : 'Copy'}</span>
              </button>
              <Link
                to={`/track/${encodeURIComponent(extractPublicToken(issuedTicket.publicTrackingUrl))}`}
                className="inline-flex min-h-10 items-center justify-center rounded-lg bg-[#059669] px-3 py-1.5 text-xs font-semibold text-black"
              >
                Open Tracker
              </Link>
            </div>
          </div>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              walkInMut.mutate();
            }}
            className="space-y-4"
          >
            {walkInMut.isError && <ErrorAlert error={walkInMut.error} />}
            <div>
              <label htmlFor="rcp-wi-service" className="block text-sm font-semibold text-[#0F172A]">
                Service
              </label>
              <select
                id="rcp-wi-service"
                value={walkInServiceId}
                onChange={(e) => {
                  setWalkInServiceId(e.target.value);
                  walkInKeyRef.current = createIdempotencyKey('rcpwi');
                }}
                className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm"
              >
                {(servicesQuery.data ?? []).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.code})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label htmlFor="rcp-wi-name" className="block text-sm font-semibold text-[#0F172A]">
                Visitor name
              </label>
              <input
                id="rcp-wi-name"
                type="text"
                required
                value={walkInName}
                onChange={(e) => {
                  setWalkInName(e.target.value);
                  walkInKeyRef.current = createIdempotencyKey('rcpwi');
                }}
                className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3.5 py-2 text-sm"
              />
            </div>

            <div>
              <label htmlFor="rcp-wi-contact" className="block text-sm font-semibold text-[#0F172A]">
                Phone or email (optional)
              </label>
              <input
                id="rcp-wi-contact"
                type="text"
                value={walkInContact}
                onChange={(e) => {
                  setWalkInContact(e.target.value);
                  walkInKeyRef.current = createIdempotencyKey('rcpwi');
                }}
                className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3.5 py-2 text-sm"
              />
            </div>

            <label className="flex min-h-11 items-center gap-2.5 text-sm font-medium text-[#0F172A]">
              <input
                type="checkbox"
                checked={walkInElderly}
                onChange={(e) => {
                  setWalkInElderly(e.target.checked);
                  walkInKeyRef.current = createIdempotencyKey('rcpwi');
                }}
                className="h-4 w-4 accent-[#0284C7]"
              />
              <span>Accessibility / elderly priority</span>
            </label>

            <button
              type="submit"
              disabled={!walkInName.trim() || !walkInServiceId || walkInMut.isPending}
              className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90 disabled:opacity-50"
            >
              {walkInMut.isPending ? 'Issuing...' : 'Issue Walk-In Token'}
            </button>
          </form>
        )}
      </Modal>

      {/* Priority Override Modal */}
      <Modal
        open={Boolean(priorityTarget)}
        onClose={() => setPriorityTarget(null)}
        title={`Override Priority · ${priorityTarget?.displayCode ?? ''}`}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            priorityMut.mutate();
          }}
          className="space-y-4"
        >
          {priorityMut.isError && <ErrorAlert error={priorityMut.error} />}
          <div>
            <label htmlFor="prio-boost" className="block text-sm font-semibold text-[#0F172A]">
              Priority boost (points)
            </label>
            <input
              id="prio-boost"
              type="number"
              min={1}
              max={500}
              required
              value={priorityBoost}
              onChange={(e) => setPriorityBoost(Number(e.target.value))}
              className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
            />
          </div>
          <div>
            <label htmlFor="prio-reason" className="block text-sm font-semibold text-[#0F172A]">
              Audit reason (required)
            </label>
            <input
              id="prio-reason"
              type="text"
              required
              minLength={2}
              value={priorityReason}
              onChange={(e) => setPriorityReason(e.target.value)}
              placeholder="Medical urgency / escalation"
              className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={!priorityReason.trim() || priorityMut.isPending}
            className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90 disabled:opacity-50"
          >
            {priorityMut.isPending ? 'Saving...' : 'Apply Priority Boost'}
          </button>
        </form>
      </Modal>
    </AppShell>
  );
}
