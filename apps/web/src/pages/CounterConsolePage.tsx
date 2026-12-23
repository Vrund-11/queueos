import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Info,
  PauseCircle,
  Play,
  PlayCircle,
  Radio,
  RotateCcw,
  UserX,
  Volume2,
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
import {
  queueApi,
  type QueueTokenItem,
  type SelectionExplanation,
} from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import {
  computeGraceCountdown,
  formatSelectionReason,
  TOKEN_SOURCE_LABELS,
} from '../lib/format.js';
import { createIdempotencyKey } from '../lib/idempotency.js';
import { useQueueSse } from '../lib/sse.js';

export default function CounterConsolePage() {
  const { counterId: routeCounterId } = useParams<{ counterId?: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { user, activeMembership, activeRole, accessToken, isBootstrapping } = useAuth();

  const [selectedBranchId, setSelectedBranchId] = useState(
    activeMembership?.branchId ?? '',
  );
  const [selectedCounterId, setSelectedCounterId] = useState(routeCounterId ?? '');
  const [lastSelection, setLastSelection] = useState<SelectionExplanation | null>(null);
  const [whyOpen, setWhyOpen] = useState(false);
  const [emptyQueueNotice, setEmptyQueueNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [noShowReasonOpen, setNoShowReasonOpen] = useState(false);
  const [noShowReason, setNoShowReason] = useState('');

  const [transferToken, setTransferToken] = useState<QueueTokenItem | null>(null);
  const [transferServiceId, setTransferServiceId] = useState('');
  const [transferCounterId, setTransferCounterId] = useState('');
  const [transferReason, setTransferReason] = useState('');
  const transferKeyRef = useRef(createIdempotencyKey('tr'));

  useEffect(() => {
    if (routeCounterId) {
      setSelectedCounterId(routeCounterId);
    }
  }, [routeCounterId]);

  const branchesQuery = useQuery({
    queryKey: ['staff-branches'],
    queryFn: () => queueApi.listBranches(),
    enabled: Boolean(user),
  });

  const isBranchLocked = Boolean(
    activeMembership?.branchId && activeRole !== 'org_admin' && !user?.isPlatformAdmin,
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

  const countersQuery = useQuery({
    queryKey: ['staff-counters', selectedBranchId],
    queryFn: () => queueApi.listCounters(selectedBranchId || undefined),
    enabled: Boolean(user),
    refetchInterval: 15_000,
  });

  useEffect(() => {
    if (countersQuery.data && countersQuery.data.length > 0) {
      if (routeCounterId && countersQuery.data.some((c) => c.id === routeCounterId)) {
        if (selectedCounterId !== routeCounterId) {
          setSelectedCounterId(routeCounterId);
        }
        return;
      }
      const exists = countersQuery.data.some((c) => c.id === selectedCounterId);
      if (!exists) {
        const preferred =
          countersQuery.data.find((c) => c.status === 'open') ?? countersQuery.data[0]!;
        setSelectedCounterId(preferred.id);
      }
    }
  }, [countersQuery.data, selectedCounterId, routeCounterId]);

  const activeCounter = useMemo(
    () => countersQuery.data?.find((c) => c.id === selectedCounterId) ?? null,
    [countersQuery.data, selectedCounterId],
  );

  const effectiveBranchId = activeCounter?.branchId ?? selectedBranchId;

  const servicesQuery = useQuery({
    queryKey: ['public-services', effectiveBranchId],
    queryFn: () => queueApi.listPublicServices(effectiveBranchId),
    enabled: Boolean(effectiveBranchId),
  });

  const todayQuery = useQuery({
    queryKey: ['counter-today-queues', effectiveBranchId],
    queryFn: () => queueApi.getTodayQueues(effectiveBranchId),
    enabled: Boolean(user && effectiveBranchId),
    refetchInterval: 10_000,
  });

  const streamUrls = useMemo(
    () =>
      (todayQuery.data?.sessions ?? []).map(
        (s) => `/api/v1/queues/${encodeURIComponent(s.queueSessionId)}/stream`,
      ),
    [todayQuery.data?.sessions],
  );

  const invalidateAll = () => {
    void qc.invalidateQueries({ queryKey: ['staff-counters', selectedBranchId] });
    void qc.invalidateQueries({ queryKey: ['counter-today-queues', effectiveBranchId] });
  };

  const { connectionState } = useQueueSse({
    streamUrls,
    accessToken,
    enabled: Boolean(user && accessToken && streamUrls.length > 0),
    onEvent: invalidateAll,
    onPollFallback: () => {
      void countersQuery.refetch();
      void todayQuery.refetch();
    },
  });

  const activeToken = useMemo<QueueTokenItem | null>(() => {
    if (!activeCounter) return null;
    if (activeCounter.activeToken) return activeCounter.activeToken;
    if (!activeCounter.activeTokenId) return null;
    return (
      todayQuery.data?.tokens.find((t) => t.id === activeCounter.activeTokenId) ?? null
    );
  }, [activeCounter, todayQuery.data?.tokens]);

  useEffect(() => {
    if (activeToken?.status !== 'called') return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeToken?.status]);

  const grace = computeGraceCountdown(
    activeToken?.calledAt,
    activeCounter?.noShowGraceSeconds ?? 180,
    nowMs,
  );

  const waitingPreview = useMemo(() => {
    const boundIds = new Set(
      activeCounter?.serviceIds ?? activeCounter?.services?.map((s) => s.id) ?? [],
    );
    return (todayQuery.data?.tokens ?? [])
      .filter(
        (t) =>
          t.status === 'waiting' && (boundIds.size === 0 || boundIds.has(t.serviceId)),
      )
      .slice(0, 10);
  }, [todayQuery.data?.tokens, activeCounter]);

  const counterStatusMut = useMutation({
    mutationFn: (action: 'open' | 'pause' | 'close') => {
      if (!activeCounter) throw new Error('No counter selected');
      if (action === 'open') return queueApi.openCounter(activeCounter.id);
      if (action === 'pause') return queueApi.pauseCounter(activeCounter.id);
      return queueApi.closeCounter(activeCounter.id);
    },
    onSuccess: invalidateAll,
  });

  const callNextMut = useMutation({
    mutationFn: () => {
      if (!activeCounter) throw new Error('No counter selected');
      setEmptyQueueNotice(null);
      return queueApi.callNext(activeCounter.id);
    },
    onSuccess: (res) => {
      if (!res.token) {
        setEmptyQueueNotice(res.reason ?? 'No eligible waiting tokens in bound queues.');
      } else if (res.selection) {
        setLastSelection(res.selection);
      }
      invalidateAll();
    },
  });

  const activeExplanation = useMemo<SelectionExplanation | null>(() => {
    if (!activeToken) return null;
    if (lastSelection && lastSelection.tokenId === activeToken.id) return lastSelection;
    return activeToken.selectionExplanation ?? null;
  }, [activeToken, lastSelection]);

  const compatibleTransferCounters = useMemo(() => {
    if (!transferServiceId) return [];
    return (countersQuery.data ?? []).filter((c) => {
      if (!c.active) return false;
      const bound = c.serviceIds ?? c.services?.map((s) => s.id) ?? [];
      return bound.includes(transferServiceId);
    });
  }, [countersQuery.data, transferServiceId]);

  const canOverrideNoShow =
    activeRole === 'branch_manager' || activeRole === 'org_admin' || Boolean(user?.isPlatformAdmin);
  const requeueExhausted = Boolean(
    activeToken &&
      (activeCounter?.allowRequeueOnNotReady === false ||
        (activeToken.requeueCount ?? 0) >= (activeCounter?.maxRequeueCount ?? 1)),
  );

  const tokenActionMut = useMutation({
    mutationFn: (vars: {
      tokenId: string;
      action: 'start' | 'complete' | 'no-show' | 'requeue' | 'abandon';
      overrideReason?: string;
    }) => {
      switch (vars.action) {
        case 'start':
          return queueApi.startToken(vars.tokenId);
        case 'complete':
          return queueApi.completeToken(vars.tokenId);
        case 'no-show':
          return queueApi.noShowToken(vars.tokenId, vars.overrideReason);
        case 'requeue':
          return queueApi.requeueToken(vars.tokenId);
        case 'abandon':
          return queueApi.abandonToken(vars.tokenId);
      }
    },
    onSuccess: () => {
      setNoShowReasonOpen(false);
      setNoShowReason('');
      invalidateAll();
    },
  });

  const transferMut = useMutation({
    mutationFn: () => {
      if (!transferToken || !transferServiceId) {
        throw new Error('Select a target service and enter transfer reason.');
      }
      return queueApi.transferToken(
        transferToken.id,
        {
          targetServiceId: transferServiceId,
          targetCounterId: transferCounterId || null,
          reason: transferReason.trim(),
        },
        transferKeyRef.current,
      );
    },
    onSuccess: () => {
      setTransferToken(null);
      setTransferReason('');
      transferKeyRef.current = createIdempotencyKey('tr');
      invalidateAll();
    },
  });

  if (!isBootstrapping && !user) {
    return (
      <AppShell title="Agent Counter Console">
        <EmptyState
          title="Agent sign-in required"
          description="Sign in as a service agent, branch manager, or admin to call and serve queue tokens."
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
      title="Agent Counter Console"
      subtitle="Call next eligible token with SKIP LOCKED fairness, grace-period tracking, and cross-service transfers."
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
            aria-label="Select branch"
            value={selectedBranchId}
            disabled={isBranchLocked}
            onChange={(e) => setSelectedBranchId(e.target.value)}
            className="min-h-11 rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm font-medium text-[#0F172A] disabled:opacity-70"
          >
            {visibleBranches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>

          <select
            aria-label="Select counter"
            value={selectedCounterId}
            onChange={(e) => {
              const id = e.target.value;
              setSelectedCounterId(id);
              if (id) navigate(`/counter/${id}`, { replace: true });
            }}
            className="min-h-11 rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 font-heading text-sm font-semibold text-[#0F172A]"
          >
            {(countersQuery.data ?? []).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.status})
              </option>
            ))}
          </select>
        </div>
      }
    >
      {(countersQuery.isError ||
        counterStatusMut.isError ||
        callNextMut.isError ||
        tokenActionMut.isError) && (
        <ErrorAlert
          error={
            countersQuery.error ??
            counterStatusMut.error ??
            callNextMut.error ??
            tokenActionMut.error
          }
          onRetry={invalidateAll}
          className="mb-6"
        />
      )}

      {countersQuery.isLoading ? (
        <SkeletonCard lines={5} />
      ) : !activeCounter ? (
        <EmptyState
          title="No counters available"
          description="Create or enable a counter in the Admin Console before dispatching tokens."
          action={
            <Link
              to="/admin/counters"
              className="inline-flex min-h-11 items-center rounded-lg bg-[#059669] px-5 py-2 text-sm font-semibold text-black"
            >
              Configure Counters
            </Link>
          }
        />
      ) : (
        <div className="space-y-6">
          {/* Counter Lifecycle Bar */}
          <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs">
            <div className="flex flex-wrap items-center gap-3">
              <div>
                <div className="font-heading text-lg font-bold text-[#0F172A]">
                  {activeCounter.name}
                </div>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {(activeCounter.services ?? []).map((s) => (
                    <span
                      key={s.id}
                      className="rounded-md bg-[#EFF7FB] px-2 py-0.5 font-heading text-xs font-medium text-[#0F172A]"
                    >
                      {s.code}
                    </span>
                  ))}
                </div>
              </div>
              <StatusBadge kind="counter" status={activeCounter.status} />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={activeCounter.status === 'open' || counterStatusMut.isPending}
                onClick={() => counterStatusMut.mutate('open')}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#059669] bg-[#ECFDF5] px-3.5 py-2 text-xs font-semibold text-[#064E3B] hover:opacity-90 disabled:opacity-40"
              >
                <PlayCircle className="h-4 w-4" aria-hidden="true" />
                <span>Open</span>
              </button>
              <button
                type="button"
                disabled={activeCounter.status === 'paused' || counterStatusMut.isPending}
                onClick={() => counterStatusMut.mutate('pause')}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#D97706] bg-[#FEF3C7] px-3.5 py-2 text-xs font-semibold text-[#78350F] hover:opacity-90 disabled:opacity-40"
              >
                <PauseCircle className="h-4 w-4" aria-hidden="true" />
                <span>Pause</span>
              </button>
              <button
                type="button"
                disabled={activeCounter.status === 'closed' || counterStatusMut.isPending}
                onClick={() => counterStatusMut.mutate('close')}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#CBD5E1] bg-[#F8FAFC] px-3.5 py-2 text-xs font-semibold text-[#0F172A] hover:bg-[#EFF7FB] disabled:opacity-40"
              >
                <XCircle className="h-4 w-4" aria-hidden="true" />
                <span>Close</span>
              </button>
            </div>
          </section>

          <div className="grid gap-6 lg:grid-cols-12">
            {/* Active Token & Call Next */}
            <section className="space-y-4 lg:col-span-7">
              <div className="rounded-2xl border border-[#E0F0F8] bg-white p-6 shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#E0F0F8] pb-4">
                  <h2 className="font-heading text-base font-bold text-[#0F172A]">
                    Active Dispatch Deck
                  </h2>
                  <button
                    type="button"
                    disabled={
                      activeCounter.status !== 'open' ||
                      Boolean(activeToken) ||
                      callNextMut.isPending
                    }
                    onClick={() => callNextMut.mutate()}
                    className="inline-flex min-h-12 items-center gap-2 rounded-xl bg-[#059669] px-6 py-3 font-heading text-sm font-bold text-black shadow-sm transition-all hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Volume2 className="h-5 w-5" aria-hidden="true" />
                    <span>{callNextMut.isPending ? 'Calling...' : 'Call Next'}</span>
                  </button>
                </div>

                {emptyQueueNotice && (
                  <div
                    role="status"
                    className="mt-4 flex items-center gap-2.5 rounded-xl border border-[#0284C7]/40 bg-[#EFF7FB] p-3.5 text-sm text-[#0F172A]"
                  >
                    <Info className="h-5 w-5 shrink-0 text-[#0284C7]" aria-hidden="true" />
                    <span>{emptyQueueNotice}</span>
                  </div>
                )}

                {activeToken ? (
                  <div className="mt-5 space-y-5">
                    <div className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-[#E0F0F8] bg-[#F0F9FF] p-5">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-heading text-4xl font-bold tabular-nums text-[#0F172A]">
                            {activeToken.displayCode}
                          </span>
                          <StatusBadge kind="token" status={activeToken.status} />
                        </div>
                        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[#475569]">
                          <span className="rounded bg-white px-2 py-0.5 font-semibold text-[#0F172A]">
                            {TOKEN_SOURCE_LABELS[activeToken.source]}
                          </span>
                          <span>Priority {activeToken.priority}</span>
                          {activeToken.customerName && <span>· {activeToken.customerName}</span>}
                        </div>
                      </div>

                      {activeToken.status === 'called' && (
                        <div className="rounded-xl border border-[#D97706]/40 bg-[#FEF3C7] px-3.5 py-2 text-right">
                          <div className="flex items-center justify-end gap-1 text-[11px] font-semibold uppercase text-[#78350F]">
                            <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>No-Show Grace</span>
                          </div>
                          <div className="font-heading text-xl font-bold tabular-nums text-[#78350F]">
                            {grace.isExpired ? 'Ready' : grace.formatted}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Action Bar */}
                    <div className="flex flex-wrap gap-2.5">
                      {activeToken.status === 'called' && (
                        <>
                          <button
                            type="button"
                            disabled={tokenActionMut.isPending}
                            onClick={() =>
                              tokenActionMut.mutate({
                                tokenId: activeToken.id,
                                action: 'start',
                              })
                            }
                            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90"
                          >
                            <Play className="h-4 w-4" aria-hidden="true" />
                            <span>Start Serving</span>
                          </button>
                          <button
                            type="button"
                            disabled={tokenActionMut.isPending || requeueExhausted}
                            title={
                              requeueExhausted
                                ? 'Requeue disabled or maximum requeue limit reached'
                                : undefined
                            }
                            onClick={() =>
                              tokenActionMut.mutate({
                                tokenId: activeToken.id,
                                action: 'requeue',
                              })
                            }
                            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#0284C7] bg-white px-4 py-2 text-sm font-semibold text-[#0F172A] hover:bg-[#EFF7FB] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <RotateCcw className="h-4 w-4" aria-hidden="true" />
                            <span>Requeue</span>
                          </button>
                          <button
                            type="button"
                            disabled={
                              tokenActionMut.isPending || (!grace.isExpired && !canOverrideNoShow)
                            }
                            onClick={() => {
                              if (!grace.isExpired && canOverrideNoShow) {
                                setNoShowReasonOpen(true);
                                return;
                              }
                              tokenActionMut.mutate({
                                tokenId: activeToken.id,
                                action: 'no-show',
                              });
                            }}
                            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#DC2626] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <UserX className="h-4 w-4" aria-hidden="true" />
                            <span>
                              {!grace.isExpired && canOverrideNoShow
                                ? 'No-Show (Override)'
                                : 'No-Show'}
                            </span>
                          </button>
                        </>
                      )}

                      {activeToken.status === 'serving' && (
                        <>
                          <button
                            type="button"
                            disabled={tokenActionMut.isPending}
                            onClick={() =>
                              tokenActionMut.mutate({
                                tokenId: activeToken.id,
                                action: 'complete',
                              })
                            }
                            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-[#059669] px-5 py-2 text-sm font-semibold text-black hover:opacity-90"
                          >
                            <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                            <span>Complete</span>
                          </button>
                          <button
                            type="button"
                            disabled={tokenActionMut.isPending}
                            onClick={() =>
                              tokenActionMut.mutate({
                                tokenId: activeToken.id,
                                action: 'abandon',
                              })
                            }
                            className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-[#DC2626]/40 bg-white px-4 py-2 text-sm font-semibold text-[#991B1B] hover:bg-[#FEF2F2]"
                          >
                            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
                            <span>Abandon</span>
                          </button>
                        </>
                      )}
                    </div>

                    {/* Why selected? Explanation Drawer */}
                    {activeExplanation && activeExplanation.tokenId === activeToken.id && (
                      <div className="rounded-xl border border-[#E0F0F8] bg-[#EFF7FB]">
                        <button
                          type="button"
                          aria-expanded={whyOpen}
                          onClick={() => setWhyOpen((v) => !v)}
                          className="flex min-h-11 w-full items-center justify-between px-4 py-2.5 text-left text-xs font-semibold text-[#0F172A]"
                        >
                          <span className="font-heading">
                            Why selected? ({formatSelectionReason(activeExplanation.reason, activeExplanation.ruleVersion)})
                          </span>
                          {whyOpen ? (
                            <ChevronUp className="h-4 w-4" aria-hidden="true" />
                          ) : (
                            <ChevronDown className="h-4 w-4" aria-hidden="true" />
                          )}
                        </button>
                        {whyOpen && (
                          <dl className="grid grid-cols-2 gap-2 border-t border-[#E0F0F8] px-4 py-3 text-xs sm:grid-cols-3">
                            <div>
                              <dt className="text-[#475569]">Ordering Mode</dt>
                              <dd className="font-heading font-semibold text-[#0F172A]">
                                {activeExplanation.factors.orderingMode}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-[#475569]">Computed Priority</dt>
                              <dd className="font-heading font-semibold tabular-nums text-[#0F172A]">
                                {activeExplanation.factors.computedPriority}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-[#475569]">Wait Seconds</dt>
                              <dd className="font-heading font-semibold tabular-nums text-[#0F172A]">
                                {activeExplanation.factors.waitingSeconds}s
                              </dd>
                            </div>
                            <div>
                              <dt className="text-[#475569]">Appointment Boost</dt>
                              <dd className="font-heading font-semibold tabular-nums text-[#0F172A]">
                                +{activeExplanation.factors.appointmentBoost}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-[#475569]">Accessibility Boost</dt>
                              <dd className="font-heading font-semibold tabular-nums text-[#0F172A]">
                                +{activeExplanation.factors.accessibilityBoost}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-[#475569]">Tie-Breaker</dt>
                              <dd className="font-heading font-semibold text-[#0F172A]">
                                {activeExplanation.factors.tieBreaker}
                              </dd>
                            </div>
                          </dl>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="mt-5 text-sm text-[#475569]">
                    {activeCounter.status === 'open'
                      ? 'Counter is ready. Press Call Next to dispatch the next eligible waiting token.'
                      : 'Open this counter before calling the next waiting token.'}
                  </p>
                )}
              </div>
            </section>

            {/* Waiting Queue Preview + Transfer */}
            <section className="rounded-2xl border border-[#E0F0F8] bg-white p-6 shadow-xs lg:col-span-5">
              <div className="flex items-center justify-between border-b border-[#E0F0F8] pb-3.5">
                <h2 className="font-heading text-base font-bold text-[#0F172A]">
                  Up Next ({waitingPreview.length})
                </h2>
                <span className="text-xs text-[#475569]">Bound services</span>
              </div>

              {waitingPreview.length === 0 ? (
                <p className="mt-5 text-sm text-[#475569]">No waiting tokens in queue.</p>
              ) : (
                <ul className="mt-4 divide-y divide-[#E0F0F8]">
                  {waitingPreview.map((tok) => (
                    <li
                      key={tok.id}
                      className="flex items-center justify-between gap-3 py-3"
                    >
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-heading text-base font-bold tabular-nums text-[#0F172A]">
                            {tok.displayCode}
                          </span>
                          <span className="rounded bg-[#EFF7FB] px-2 py-0.5 text-[11px] font-semibold text-[#475569]">
                            {TOKEN_SOURCE_LABELS[tok.source]}
                          </span>
                        </div>
                        <div className="mt-0.5 text-xs text-[#475569]">
                          {tok.serviceName ?? tok.serviceCode} · Priority {tok.priority}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          setTransferToken(tok);
                          setTransferServiceId(
                            servicesQuery.data?.[0]?.id ?? tok.serviceId,
                          );
                          setTransferCounterId('');
                          transferKeyRef.current = createIdempotencyKey('tr');
                        }}
                        className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-[#0284C7] bg-white px-3 py-1.5 text-xs font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
                      >
                        <ArrowRightLeft className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Transfer</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      )}

      {/* Transfer Modal */}
      <Modal
        open={Boolean(transferToken)}
        onClose={() => setTransferToken(null)}
        title={`Transfer Token · ${transferToken?.displayCode ?? ''}`}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            transferMut.mutate();
          }}
          className="space-y-4"
        >
          {transferMut.isError && <ErrorAlert error={transferMut.error} />}
          <div>
            <label htmlFor="tr-service" className="block text-sm font-semibold text-[#0F172A]">
              Target service
            </label>
            <select
              id="tr-service"
              value={transferServiceId}
              onChange={(e) => {
                setTransferServiceId(e.target.value);
                setTransferCounterId('');
                transferKeyRef.current = createIdempotencyKey('tr');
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
            <label htmlFor="tr-counter" className="block text-sm font-semibold text-[#0F172A]">
              Preferred counter (optional)
            </label>
            <select
              id="tr-counter"
              value={transferCounterId}
              onChange={(e) => {
                setTransferCounterId(e.target.value);
                transferKeyRef.current = createIdempotencyKey('tr');
              }}
              className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm"
            >
              <option value="">Any compatible counter</option>
              {compatibleTransferCounters.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.status})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="tr-reason" className="block text-sm font-semibold text-[#0F172A]">
              Transfer reason (required)
            </label>
            <input
              id="tr-reason"
              type="text"
              required
              minLength={2}
              value={transferReason}
              onChange={(e) => {
                setTransferReason(e.target.value);
                transferKeyRef.current = createIdempotencyKey('tr');
              }}
              placeholder="Requires lab blood draw before consultation"
              className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3.5 py-2 text-sm"
            />
          </div>

          <button
            type="submit"
            disabled={!transferServiceId || !transferReason.trim() || transferMut.isPending}
            className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90 disabled:opacity-50"
          >
            {transferMut.isPending ? 'Transferring...' : 'Confirm Transfer'}
          </button>
        </form>
      </Modal>

      <Modal
        open={noShowReasonOpen}
        onClose={() => setNoShowReasonOpen(false)}
        title={`Override No-Show Grace · ${activeToken?.displayCode ?? ''}`}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!activeToken || !noShowReason.trim()) return;
            tokenActionMut.mutate({
              tokenId: activeToken.id,
              action: 'no-show',
              overrideReason: noShowReason.trim(),
            });
          }}
          className="space-y-4"
        >
          <p className="text-xs text-[#475569]">
            Grace period ({grace.formatted} remaining) has not expired. Provide an audit override
            reason to mark no-show immediately.
          </p>
          <div>
            <label htmlFor="ns-reason" className="block text-sm font-semibold text-[#0F172A]">
              Override reason (required)
            </label>
            <input
              id="ns-reason"
              type="text"
              required
              minLength={2}
              value={noShowReason}
              onChange={(e) => setNoShowReason(e.target.value)}
              placeholder="Visitor left building"
              className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3.5 py-2 text-sm"
            />
          </div>
          <button
            type="submit"
            disabled={!noShowReason.trim() || tokenActionMut.isPending}
            className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-[#DC2626] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-50"
          >
            {tokenActionMut.isPending ? 'Confirming...' : 'Confirm Early No-Show'}
          </button>
        </form>
      </Modal>
    </AppShell>
  );
}
