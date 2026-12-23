import { useMutation, useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  CalendarCheck,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  MapPin,
  Ticket,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AppShell, ErrorAlert, SkeletonCard, StatusBadge } from '../components/ui.js';
import { queueApi, type WalkInResponse } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatWaitEstimate } from '../lib/format.js';
import { createIdempotencyKey } from '../lib/idempotency.js';

export function extractPublicToken(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return '';
  if (trimmed.includes('/track/')) {
    return trimmed.split('/track/').pop()?.split(/[?#]/)[0] ?? '';
  }
  if (trimmed.includes('/status/')) {
    return trimmed.split('/status/').pop()?.split(/[?#]/)[0] ?? '';
  }
  return trimmed;
}

export default function JoinQueuePage() {
  const { branchId: routeBranchId } = useParams<{ branchId?: string }>();
  const navigate = useNavigate();
  const { user, activeRole } = useAuth();

  const [mode, setMode] = useState<'walkin' | 'checkin'>('walkin');
  const [selectedBranchId, setSelectedBranchId] = useState<string>(routeBranchId ?? '');
  const [selectedServiceId, setSelectedServiceId] = useState<string>('');
  const [customerName, setCustomerName] = useState('');
  const [phoneOrEmail, setPhoneOrEmail] = useState('');
  const [elderlyPriority, setElderlyPriority] = useState(false);

  const [confirmationCode, setConfirmationCode] = useState('');
  const [checkInSuccess, setCheckInSuccess] = useState<string | null>(null);
  const [walkInTicket, setWalkInTicket] = useState<WalkInResponse | null>(null);
  const [copiedTrackUrl, setCopiedTrackUrl] = useState(false);

  const idempotencyKeyRef = useRef(createIdempotencyKey('wi'));

  useEffect(() => {
    if (routeBranchId) {
      setSelectedBranchId(routeBranchId);
    }
  }, [routeBranchId]);

  const branchesQuery = useQuery({
    queryKey: ['public-branches'],
    queryFn: () => queueApi.listPublicBranches(),
  });

  useEffect(() => {
    if (!selectedBranchId && branchesQuery.data && branchesQuery.data.length > 0) {
      setSelectedBranchId(branchesQuery.data[0]!.id);
    }
  }, [branchesQuery.data, selectedBranchId]);

  const selectedBranch = useMemo(
    () => branchesQuery.data?.find((b) => b.id === selectedBranchId) ?? null,
    [branchesQuery.data, selectedBranchId],
  );

  const servicesQuery = useQuery({
    queryKey: ['public-services', selectedBranchId],
    queryFn: () => queueApi.listPublicServices(selectedBranchId),
    enabled: Boolean(selectedBranchId),
  });

  useEffect(() => {
    if (servicesQuery.data && servicesQuery.data.length > 0) {
      if (!servicesQuery.data.some((s) => s.id === selectedServiceId)) {
        setSelectedServiceId(servicesQuery.data[0]!.id);
      }
    } else {
      setSelectedServiceId('');
    }
  }, [servicesQuery.data, selectedServiceId]);

  const displayBoardQuery = useQuery({
    queryKey: ['public-display', selectedBranchId],
    queryFn: () => queueApi.getDisplayBoard(selectedBranchId),
    enabled: Boolean(selectedBranchId),
    refetchInterval: 15_000,
  });

  const serviceSummary = useMemo(
    () =>
      displayBoardQuery.data?.services.find((s) => s.serviceId === selectedServiceId) ?? null,
    [displayBoardQuery.data, selectedServiceId],
  );

  const isStaff =
    Boolean(user) &&
    (activeRole === 'receptionist' ||
      activeRole === 'branch_manager' ||
      activeRole === 'org_admin');

  const joinMutation = useMutation({
    mutationFn: () => {
      if (!selectedBranchId || !selectedServiceId) {
        throw new Error('Select a branch and service before joining the queue.');
      }
      const payload = {
        branchId: selectedBranchId,
        serviceId: selectedServiceId,
        customer: {
          name: customerName.trim(),
          phoneOrEmail: phoneOrEmail.trim() || undefined,
          accessibilityFlags: { elderly: elderlyPriority },
        },
      };
      return isStaff
        ? queueApi.createWalkIn(payload, idempotencyKeyRef.current)
        : queueApi.createPublicWalkIn(payload, idempotencyKeyRef.current);
    },
    onSuccess: (res) => {
      setWalkInTicket(res);
      idempotencyKeyRef.current = createIdempotencyKey('wi');
    },
  });

  const checkInMutation = useMutation({
    mutationFn: async () => {
      const code = confirmationCode.trim().toUpperCase();
      if (!code) throw new Error('Enter your confirmation code.');
      if (!selectedBranchId) throw new Error('Select a branch.');
      const today = await queueApi.getTodayQueues(selectedBranchId);
      const matchSession =
        today.sessions.find((s) => s.serviceId === selectedServiceId) ?? today.sessions[0];
      if (!matchSession) {
        throw new Error('No open queue session found for check-in today.');
      }
      await queueApi.checkInQueueAppointment(
        matchSession.queueSessionId,
        { confirmationCode: code },
        createIdempotencyKey('ci'),
      );
      return code;
    },
    onSuccess: (code) => {
      setCheckInSuccess(`Confirmation ${code} checked into today's live queue.`);
      setConfirmationCode('');
    },
  });

  const resetIdempotency = () => {
    idempotencyKeyRef.current = createIdempotencyKey('wi');
  };

  const trackToken = extractPublicToken(walkInTicket?.publicTrackingUrl ?? '');

  const copyTrackingUrl = async () => {
    if (!walkInTicket || typeof navigator === 'undefined' || !navigator.clipboard) return;
    await navigator.clipboard.writeText(walkInTicket.publicTrackingUrl);
    setCopiedTrackUrl(true);
    window.setTimeout(() => setCopiedTrackUrl(false), 1800);
  };

  const previewEstimate = serviceSummary
    ? formatWaitEstimate(serviceSummary.estimatedWaitMinutes, serviceSummary.activeCounters)
    : null;

  return (
    <AppShell
      title="Walk-In & Live Queue Check-In"
      subtitle="Join a service queue with an opaque zero-PII tracking ticket or check in for a booked appointment."
      actions={
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setMode('walkin')}
            className={`min-h-11 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
              mode === 'walkin'
                ? 'bg-[#0284C7] text-black'
                : 'border border-[#E0F0F8] bg-white text-[#0F172A] hover:bg-[#EFF7FB]'
            }`}
          >
            Join Walk-In Queue
          </button>
          <button
            type="button"
            onClick={() => setMode('checkin')}
            className={`min-h-11 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
              mode === 'checkin'
                ? 'bg-[#0284C7] text-black'
                : 'border border-[#E0F0F8] bg-white text-[#0F172A] hover:bg-[#EFF7FB]'
            }`}
          >
            Appointment Check-In
          </button>
        </div>
      }
    >
      {walkInTicket ? (
        <section className="mx-auto max-w-2xl rounded-2xl border border-[#059669]/40 bg-white p-6 shadow-md sm:p-8">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-center gap-3">
              <CheckCircle2 className="h-7 w-7 text-[#059669]" aria-hidden="true" />
              <div>
                <h2 className="font-heading text-xl font-bold text-[#0F172A]">
                  Walk-In Token Issued
                </h2>
                <p className="text-sm text-[#475569]">
                  Keep this code handy or open your live zero-PII status tracker.
                </p>
              </div>
            </div>
            <StatusBadge kind="token" status={walkInTicket.status} />
          </div>

          <div className="mt-6 grid gap-4 rounded-xl border border-[#E0F0F8] bg-[#EFF7FB] p-5 sm:grid-cols-3">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                Token Code
              </div>
              <div className="mt-1 font-heading text-4xl font-bold tabular-nums text-[#0F172A]">
                {walkInTicket.displayCode}
              </div>
            </div>
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                Ahead in Queue
              </div>
              <div className="mt-1 font-heading text-3xl font-bold tabular-nums text-[#0F172A]">
                {walkInTicket.positionAhead}
              </div>
            </div>
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                Estimated Wait
              </div>
              {(() => {
                const est = formatWaitEstimate(
                  walkInTicket.estimatedWaitMinutes,
                  walkInTicket.estimateReason === 'no_active_counters' ? 0 : 1,
                  walkInTicket.estimateReason,
                );
                return (
                  <>
                    <div className="mt-1 font-heading text-xl font-bold text-[#0F172A]">
                      {est.text}
                    </div>
                    <div className="text-[11px] text-[#475569]">{est.sublabel}</div>
                  </>
                );
              })()}
            </div>
          </div>

          <div className="mt-5 rounded-xl border border-[#E0F0F8] bg-[#F8FAFC] p-4">
            <div className="text-xs font-semibold text-[#475569]">Public Live Tracking URL</div>
            <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
              <code className="flex-1 truncate rounded-lg border border-[#E0F0F8] bg-white px-3 py-2 font-heading text-xs text-[#0F172A]">
                {walkInTicket.publicTrackingUrl}
              </code>
              <button
                type="button"
                onClick={() => void copyTrackingUrl()}
                className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg border border-[#0284C7] bg-white px-3.5 py-2 text-xs font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
              >
                {copiedTrackUrl ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[#059669]" aria-hidden="true" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Copy URL</span>
                  </>
                )}
              </button>
              {trackToken && (
                <Link
                  to={`/track/${encodeURIComponent(trackToken)}`}
                  className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg bg-[#059669] px-4 py-2 text-xs font-semibold text-black hover:opacity-90"
                >
                  <span>Open Live Tracker</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              )}
            </div>
          </div>

          <div className="mt-6 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={() => {
                setWalkInTicket(null);
                setCustomerName('');
                setPhoneOrEmail('');
                setElderlyPriority(false);
              }}
              className="inline-flex min-h-11 items-center rounded-lg border border-[#E0F0F8] bg-white px-4 py-2 text-sm font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
            >
              Issue Another Token
            </button>
            {selectedBranchId && (
              <Link
                to={`/display/${selectedBranchId}`}
                className="inline-flex min-h-11 items-center rounded-lg bg-[#0F172A] px-4 py-2 text-sm font-semibold text-white hover:opacity-90"
              >
                View Waiting-Room TV Board
              </Link>
            )}
          </div>
        </section>
      ) : (
        <div className="grid gap-6 lg:grid-cols-12">
          <div className="space-y-6 lg:col-span-7">
            <section className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs sm:p-6">
              <h2 className="font-heading text-base font-bold text-[#0F172A]">
                1. Select Branch &amp; Service
              </h2>

              {branchesQuery.isLoading ? (
                <div className="mt-4">
                  <SkeletonCard lines={2} />
                </div>
              ) : branchesQuery.isError ? (
                <ErrorAlert
                  error={branchesQuery.error}
                  onRetry={() => void branchesQuery.refetch()}
                  className="mt-4"
                />
              ) : (
                <div className="mt-4 grid gap-4 sm:grid-cols-2">
                  <div>
                    <label
                      htmlFor="join-branch"
                      className="block text-xs font-semibold uppercase tracking-wide text-[#475569]"
                    >
                      Branch
                    </label>
                    <select
                      id="join-branch"
                      value={selectedBranchId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setSelectedBranchId(nextId);
                        resetIdempotency();
                        if (nextId) navigate(`/join/${nextId}`, { replace: true });
                      }}
                      className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A]"
                    >
                      {(branchesQuery.data ?? []).map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name} ({b.timezone})
                        </option>
                      ))}
                    </select>
                    {selectedBranch?.address && (
                      <p className="mt-1.5 flex items-center gap-1 text-xs text-[#475569]">
                        <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{selectedBranch.address}</span>
                      </p>
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="join-service"
                      className="block text-xs font-semibold uppercase tracking-wide text-[#475569]"
                    >
                      Service Queue
                    </label>
                    <select
                      id="join-service"
                      value={selectedServiceId}
                      onChange={(e) => {
                        setSelectedServiceId(e.target.value);
                        resetIdempotency();
                      }}
                      disabled={servicesQuery.isLoading || !servicesQuery.data?.length}
                      className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A]"
                    >
                      {(servicesQuery.data ?? []).map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.tokenPrefix}-series · avg {s.averageDurationMinutes}m)
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}

              {serviceSummary && previewEstimate && (
                <div className="mt-5 grid gap-3 rounded-xl border border-[#E0F0F8] bg-[#EFF7FB] p-4 sm:grid-cols-3">
                  <div>
                    <div className="text-xs font-semibold text-[#475569]">Waiting Now</div>
                    <div className="mt-1 font-heading text-2xl font-bold tabular-nums text-[#0F172A]">
                      {serviceSummary.waitingCount}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs font-semibold text-[#475569]">Open Counters</div>
                    <div className="mt-1 font-heading text-2xl font-bold tabular-nums text-[#0F172A]">
                      {serviceSummary.activeCounters}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs font-semibold text-[#475569]">Wait Estimate</div>
                    <div className="mt-1 font-heading text-base font-bold text-[#0F172A]">
                      {previewEstimate.text}
                    </div>
                    <div className="text-[11px] text-[#475569]">{previewEstimate.sublabel}</div>
                  </div>
                </div>
              )}
            </section>

            <section className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs sm:p-6">
              <div className="flex items-center gap-2">
                <Clock className="h-5 w-5 text-[#0284C7]" aria-hidden="true" />
                <h2 className="font-heading text-base font-bold text-[#0F172A]">
                  Already Have a Tracking Token?
                </h2>
              </div>
              <p className="mt-1 text-xs text-[#475569]">
                Jump directly to your live queue position without creating a duplicate ticket.
              </p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const input = form.elements.namedItem('quickTrack') as HTMLInputElement | null;
                  const token = extractPublicToken(input?.value ?? '');
                  if (token) navigate(`/track/${encodeURIComponent(token)}`);
                }}
                className="mt-3 flex flex-col gap-2 sm:flex-row"
              >
                <label htmlFor="quick-track-input" className="sr-only">
                  Tracking token or URL
                </label>
                <input
                  id="quick-track-input"
                  name="quickTrack"
                  type="text"
                  placeholder="Paste tracking link or opaque token"
                  className="min-h-11 flex-1 rounded-lg border border-[#CBD5E1] px-3.5 py-2 text-sm text-[#0F172A]"
                />
                <button
                  type="submit"
                  className="inline-flex min-h-11 items-center justify-center rounded-lg border-2 border-[#0284C7] bg-white px-4 py-2 text-sm font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
                >
                  Open Tracker
                </button>
              </form>
            </section>
          </div>

          <div className="lg:col-span-5">
            {mode === 'walkin' ? (
              <section className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs sm:p-6">
                <div className="flex items-center gap-2">
                  <Ticket className="h-5 w-5 text-[#059669]" aria-hidden="true" />
                  <h2 className="font-heading text-base font-bold text-[#0F172A]">
                    2. Visitor Walk-In Details
                  </h2>
                </div>

                {joinMutation.isError && <ErrorAlert error={joinMutation.error} className="mt-4" />}

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    joinMutation.mutate();
                  }}
                  className="mt-4 space-y-4"
                >
                  <div>
                    <label
                      htmlFor="join-name"
                      className="block text-sm font-semibold text-[#0F172A]"
                    >
                      Full name
                    </label>
                    <input
                      id="join-name"
                      type="text"
                      required
                      value={customerName}
                      onChange={(e) => {
                        setCustomerName(e.target.value);
                        resetIdempotency();
                      }}
                      placeholder="Rohan Demo"
                      className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 text-sm text-[#0F172A]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="join-contact"
                      className="block text-sm font-semibold text-[#0F172A]"
                    >
                      Email or phone (optional)
                    </label>
                    <input
                      id="join-contact"
                      type="text"
                      value={phoneOrEmail}
                      onChange={(e) => {
                        setPhoneOrEmail(e.target.value);
                        resetIdempotency();
                      }}
                      placeholder="rohan.demo@example.test"
                      className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 text-sm text-[#0F172A]"
                    />
                  </div>

                  <label className="flex min-h-11 items-center gap-3 rounded-lg border border-[#E0F0F8] bg-[#F8FAFC] px-3.5 py-2 text-sm">
                    <input
                      type="checkbox"
                      checked={elderlyPriority}
                      onChange={(e) => {
                        setElderlyPriority(e.target.checked);
                        resetIdempotency();
                      }}
                      className="h-4 w-4 accent-[#0284C7]"
                    />
                    <span className="font-medium text-[#0F172A]">
                      Accessibility / elderly priority assistance
                    </span>
                  </label>

                  <button
                    type="submit"
                    disabled={!selectedBranchId || !selectedServiceId || !customerName.trim() || joinMutation.isPending}
                    className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-lg bg-[#059669] px-5 py-2.5 text-sm font-semibold text-black transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Ticket className="h-4 w-4" aria-hidden="true" />
                    <span>{joinMutation.isPending ? 'Issuing token...' : 'Get Queue Token'}</span>
                  </button>
                </form>
              </section>
            ) : (
              <section className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs sm:p-6">
                <div className="flex items-center gap-2">
                  <CalendarCheck className="h-5 w-5 text-[#0284C7]" aria-hidden="true" />
                  <h2 className="font-heading text-base font-bold text-[#0F172A]">
                    2. Appointment Check-In
                  </h2>
                </div>
                <p className="mt-1.5 text-xs text-[#475569]">
                  Enter your booking confirmation code (for example <code className="font-heading">QS-8F3K9M</code>) within the branch check-in window.
                </p>

                {checkInSuccess && (
                  <div className="mt-4 rounded-xl border border-[#059669]/40 bg-[#ECFDF5] p-3 text-sm font-semibold text-[#064E3B]">
                    {checkInSuccess}
                  </div>
                )}

                {checkInMutation.isError && (
                  <ErrorAlert error={checkInMutation.error} className="mt-4" />
                )}

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    setCheckInSuccess(null);
                    checkInMutation.mutate();
                  }}
                  className="mt-4 space-y-4"
                >
                  <div>
                    <label
                      htmlFor="checkin-code"
                      className="block text-sm font-semibold text-[#0F172A]"
                    >
                      Confirmation code
                    </label>
                    <input
                      id="checkin-code"
                      type="text"
                      required
                      value={confirmationCode}
                      onChange={(e) => setConfirmationCode(e.target.value)}
                      placeholder="QS-SUN01"
                      className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 font-heading text-sm uppercase text-[#0F172A]"
                    />
                  </div>

                  {!user && (
                    <p className="rounded-lg border border-[#E0F0F8] bg-[#EFF7FB] p-3 text-xs text-[#475569]">
                      Signed-in customers can also self-check-in under{' '}
                      <Link to="/me/appointments" className="font-semibold text-[#0284C7] underline">
                        My Appointments
                      </Link>
                      .
                    </p>
                  )}

                  <button
                    type="submit"
                    disabled={!confirmationCode.trim() || checkInMutation.isPending}
                    className="inline-flex min-h-12 w-full items-center justify-center rounded-lg bg-[#059669] px-5 py-2.5 text-sm font-semibold text-black hover:opacity-90 disabled:opacity-50"
                  >
                    {checkInMutation.isPending ? 'Checking in...' : 'Check In to Queue'}
                  </button>
                </form>
              </section>
            )}
          </div>
        </div>
      )}
    </AppShell>
  );
}
