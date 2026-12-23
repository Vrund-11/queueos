import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, CalendarCheck, CalendarClock, Check, LogIn, Ticket } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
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
  type AppointmentSummaryItem,
  type AvailabilitySlot,
} from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import {
  formatDateTimeShort,
  formatSlotTime,
  formatWaitEstimate,
  todayIsoDate,
} from '../lib/format.js';
import { createIdempotencyKey } from '../lib/idempotency.js';
import { extractPublicToken } from './JoinQueuePage.js';

export default function CustomerPortalPage({
  tab = 'appointments',
}: {
  tab?: 'appointments' | 'tokens' | 'notifications';
}) {
  const { user, isBootstrapping } = useAuth();
  const qc = useQueryClient();
  const [filterTab, setFilterTab] = useState<'upcoming' | 'past'>('upcoming');
  const [rescheduleTarget, setRescheduleTarget] = useState<AppointmentSummaryItem | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState('');
  const [rescheduleSlot, setRescheduleSlot] = useState<AvailabilitySlot | null>(null);
  const [rescheduleReason, setRescheduleReason] = useState('');
  const [checkInTicket, setCheckInTicket] = useState<{
    displayCode: string;
    publicTrackingUrl: string;
  } | null>(null);

  const apptsQuery = useQuery({
    queryKey: ['my-appointments'],
    queryFn: () => queueApi.listMyAppointments(),
    enabled: Boolean(user && tab === 'appointments'),
  });

  const tokensQuery = useQuery({
    queryKey: ['my-tokens'],
    queryFn: () => queueApi.listMyTokens(),
    enabled: Boolean(user && tab === 'tokens'),
    refetchInterval: 15_000,
  });

  const notificationsQuery = useQuery({
    queryKey: ['my-notifications'],
    queryFn: () => queueApi.listNotifications(),
    enabled: Boolean(user && tab === 'notifications'),
  });

  useEffect(() => {
    if (rescheduleTarget) {
      setRescheduleDate(todayIsoDate(rescheduleTarget.branchTimezone));
      setRescheduleSlot(null);
      setRescheduleReason('');
    }
  }, [rescheduleTarget]);

  const rescheduleAvailQuery = useQuery({
    queryKey: [
      'my-reschedule-availability',
      rescheduleTarget?.branchId,
      rescheduleTarget?.serviceId,
      rescheduleDate,
    ],
    queryFn: () =>
      queueApi.getAvailability(
        rescheduleTarget!.branchId,
        rescheduleTarget!.serviceId,
        rescheduleDate,
      ),
    enabled: Boolean(rescheduleTarget && rescheduleDate),
  });

  const cancelMut = useMutation({
    mutationFn: (appointmentId: string) =>
      queueApi.cancelAppointment(appointmentId, 'Cancelled by customer', createIdempotencyKey('cn')),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['my-appointments'] }),
  });

  const rescheduleMut = useMutation({
    mutationFn: () => {
      if (!rescheduleTarget || !rescheduleSlot) {
        throw new Error('Select a replacement slot.');
      }
      return queueApi.rescheduleAppointment(
        rescheduleTarget.id,
        rescheduleSlot.slotStartUtc,
        rescheduleReason.trim() || undefined,
        createIdempotencyKey('rs'),
      );
    },
    onSuccess: () => {
      setRescheduleTarget(null);
      void qc.invalidateQueries({ queryKey: ['my-appointments'] });
    },
  });

  const checkInMut = useMutation({
    mutationFn: (vars: { queueSessionId?: string | null; appointmentId: string }) =>
      vars.queueSessionId
        ? queueApi.checkInQueueAppointment(
            vars.queueSessionId,
            { appointmentId: vars.appointmentId },
            createIdempotencyKey('ci'),
          )
        : queueApi.checkInMyAppointment(vars.appointmentId),
    onSuccess: (res) => {
      const displayCode = typeof res.displayCode === 'string' ? res.displayCode : '';
      const publicTrackingUrl =
        typeof res.publicTrackingUrl === 'string' ? res.publicTrackingUrl : '';
      if (displayCode || publicTrackingUrl) {
        setCheckInTicket({ displayCode, publicTrackingUrl });
      }
      void qc.invalidateQueries({ queryKey: ['my-appointments'] });
      void qc.invalidateQueries({ queryKey: ['my-tokens'] });
    },
  });

  const markReadMut = useMutation({
    mutationFn: (id: string) => queueApi.markNotificationRead(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['my-notifications'] }),
  });

  if (!isBootstrapping && !user) {
    return (
      <AppShell title="Customer Portal">
        <EmptyState
          icon={LogIn}
          title="Sign in to view your bookings"
          description="Access your upcoming appointments, check-in status, and notifications."
          action={
            <Link
              to="/login"
              className="inline-flex min-h-11 items-center rounded-lg bg-[#059669] px-5 py-2 text-sm font-semibold text-black"
            >
              Sign in
            </Link>
          }
        />
      </AppShell>
    );
  }

  return (
    <AppShell
      title={
        tab === 'notifications'
          ? 'My Notifications'
          : tab === 'tokens'
            ? 'My Queue Tokens'
            : 'My Appointments'
      }
      subtitle="Manage upcoming visits, self check-in, and queue alerts."
      actions={
        <div className="flex flex-wrap gap-2">
          <Link
            to="/me/appointments"
            className={`inline-flex min-h-10 items-center rounded-lg px-3.5 py-1.5 text-xs font-semibold ${
              tab === 'appointments'
                ? 'bg-[#0F172A] text-white'
                : 'border border-[#E0F0F8] bg-white text-[#0F172A]'
            }`}
          >
            Appointments
          </Link>
          <Link
            to="/me/tokens"
            className={`inline-flex min-h-10 items-center rounded-lg px-3.5 py-1.5 text-xs font-semibold ${
              tab === 'tokens'
                ? 'bg-[#0F172A] text-white'
                : 'border border-[#E0F0F8] bg-white text-[#0F172A]'
            }`}
          >
            Active Tokens
          </Link>
          <Link
            to="/me/notifications"
            className={`inline-flex min-h-10 items-center rounded-lg px-3.5 py-1.5 text-xs font-semibold ${
              tab === 'notifications'
                ? 'bg-[#0F172A] text-white'
                : 'border border-[#E0F0F8] bg-white text-[#0F172A]'
            }`}
          >
            Notifications
          </Link>
        </div>
      }
    >
      {tab === 'appointments' ? (
        <div className="space-y-4">
          <div className="flex items-center gap-2">
            {(['upcoming', 'past'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setFilterTab(mode)}
                className={`min-h-10 rounded-lg px-4 py-1.5 text-xs font-semibold capitalize ${
                  filterTab === mode
                    ? 'bg-[#0284C7] text-black'
                    : 'border border-[#E0F0F8] bg-white text-[#475569]'
                }`}
              >
                {mode}
              </button>
            ))}
          </div>

          {checkInTicket && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#059669]/40 bg-[#ECFDF5] p-4 text-sm text-[#064E3B]"
            >
              <div>
                <span className="font-heading font-bold">
                  Checked in! Token {checkInTicket.displayCode}
                </span>{' '}
                is now in the queue.
              </div>
              {checkInTicket.publicTrackingUrl && (
                <Link
                  to={`/track/${encodeURIComponent(extractPublicToken(checkInTicket.publicTrackingUrl))}`}
                  className="inline-flex min-h-9 items-center rounded-lg bg-[#059669] px-3 py-1.5 text-xs font-semibold text-black"
                >
                  Track Live Position
                </Link>
              )}
            </div>
          )}

          {(cancelMut.isError || checkInMut.isError) && (
            <ErrorAlert error={cancelMut.error ?? checkInMut.error} />
          )}

          {apptsQuery.isLoading ? (
            <SkeletonCard lines={4} />
          ) : apptsQuery.isError ? (
            <ErrorAlert error={apptsQuery.error} onRetry={() => void apptsQuery.refetch()} />
          ) : (
            (() => {
              const items = (apptsQuery.data ?? []).filter((a) =>
                filterTab === 'upcoming'
                  ? a.status === 'booked' || a.status === 'checked_in'
                  : a.status !== 'booked' && a.status !== 'checked_in',
              );
              if (items.length === 0) {
                return (
                  <EmptyState
                    icon={CalendarCheck}
                    title={`No ${filterTab} appointments`}
                    description="Book a new time slot whenever you are ready."
                    action={
                      <Link
                        to="/book"
                        className="inline-flex min-h-10 items-center rounded-lg bg-[#059669] px-4 py-2 text-xs font-semibold text-black"
                      >
                        Book Appointment
                      </Link>
                    }
                  />
                );
              }
              return (
                <div className="grid gap-4 md:grid-cols-2">
                  {items.map((appt) => (
                    <article
                      key={appt.id}
                      className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="font-heading text-lg font-bold tabular-nums text-[#0F172A]">
                            {appt.confirmationCode}
                          </div>
                          {(appt.branchName || appt.serviceName) && (
                            <div className="mt-0.5 text-xs font-medium text-[#0F172A]">
                              {[appt.branchName, appt.serviceName].filter(Boolean).join(' · ')}
                            </div>
                          )}
                          <div className="mt-1 text-xs text-[#475569]">
                            {formatDateTimeShort(appt.slotStartUtc, appt.branchTimezone)} (UTC
                            {appt.slotUtcOffset})
                            {appt.branchTimezone ? ` · ${appt.branchTimezone}` : ''}
                          </div>
                        </div>
                        <StatusBadge kind="appointment" status={appt.status} />
                      </div>

                      {appt.status === 'booked' && (
                        <div className="mt-4 flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={checkInMut.isPending}
                            onClick={() =>
                              checkInMut.mutate({
                                queueSessionId: appt.queueSessionId,
                                appointmentId: appt.id,
                              })
                            }
                            className="inline-flex min-h-10 items-center rounded-lg bg-[#059669] px-3.5 py-1.5 text-xs font-semibold text-black hover:opacity-90"
                          >
                            Self Check-In
                          </button>
                          <button
                            type="button"
                            onClick={() => setRescheduleTarget(appt)}
                            className="inline-flex min-h-10 items-center gap-1 rounded-lg border border-[#0284C7] bg-white px-3.5 py-1.5 text-xs font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
                          >
                            <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Reschedule</span>
                          </button>
                          <button
                            type="button"
                            disabled={cancelMut.isPending}
                            onClick={() => cancelMut.mutate(appt.id)}
                            className="inline-flex min-h-10 items-center rounded-lg border border-[#DC2626]/40 bg-white px-3.5 py-1.5 text-xs font-semibold text-[#991B1B] hover:bg-[#FEF2F2]"
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              );
            })()
          )}
        </div>
      ) : tab === 'tokens' ? (
        <div className="space-y-4">
          {tokensQuery.isLoading ? (
            <SkeletonCard lines={4} />
          ) : tokensQuery.isError ? (
            <ErrorAlert error={tokensQuery.error} onRetry={() => void tokensQuery.refetch()} />
          ) : !tokensQuery.data?.length ? (
            <EmptyState
              icon={Ticket}
              title="No active or recent tokens"
              description="Join a branch walk-in queue or check in for an appointment to track your token here."
              action={
                <Link
                  to="/join"
                  className="inline-flex min-h-10 items-center rounded-lg bg-[#059669] px-4 py-2 text-xs font-semibold text-black"
                >
                  Join Walk-In Queue
                </Link>
              }
            />
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {tokensQuery.data.map((tok) => {
                const est = formatWaitEstimate(
                  tok.estimatedWaitMinutes,
                  tok.activeCounters,
                  tok.estimateReason,
                );
                return (
                  <article
                    key={tok.id}
                    className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="font-heading text-2xl font-bold tabular-nums text-[#0F172A]">
                          {tok.displayCode}
                        </div>
                        <div className="mt-0.5 text-xs font-medium text-[#0F172A]">
                          {tok.branchName} · {tok.serviceName}
                        </div>
                        <div className="mt-1 text-xs text-[#475569]">
                          {formatDateTimeShort(tok.createdAt, tok.branchTimezone)} ·{' '}
                          {tok.counterName ?? (tok.status === 'waiting' ? `${tok.positionAhead} ahead · ${est.text}` : tok.status)}
                        </div>
                      </div>
                      <StatusBadge kind="token" status={tok.status} />
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {notificationsQuery.isLoading ? (
            <SkeletonCard lines={4} />
          ) : notificationsQuery.isError ? (
            <ErrorAlert
              error={notificationsQuery.error}
              onRetry={() => void notificationsQuery.refetch()}
            />
          ) : !notificationsQuery.data?.length ? (
            <EmptyState
              icon={Bell}
              title="No notifications yet"
              description="Booking confirmations and queue turn reminders appear here."
            />
          ) : (
            notificationsQuery.data.map((note) => (
              <article
                key={note.id}
                className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-[#E0F0F8] bg-white p-4"
              >
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-heading text-sm font-bold text-[#0F172A]">
                      {note.subject}
                    </span>
                    {!note.readAt && (
                      <span className="rounded-full bg-[#0284C7] px-2 py-0.5 text-[10px] font-bold text-black">
                        Unread
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-sm text-[#475569]">{note.body}</p>
                  <div className="mt-2 font-heading text-xs text-[#64748B]">
                    {formatDateTimeShort(note.createdAt)} · {note.channel}
                  </div>
                </div>
                {!note.readAt && (
                  <button
                    type="button"
                    disabled={markReadMut.isPending}
                    onClick={() => markReadMut.mutate(note.id)}
                    className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-[#E0F0F8] bg-[#EFF7FB] px-3 py-1.5 text-xs font-semibold text-[#0F172A]"
                  >
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Mark read</span>
                  </button>
                )}
              </article>
            ))
          )}
        </div>
      )}

      <Modal
        open={Boolean(rescheduleTarget)}
        onClose={() => setRescheduleTarget(null)}
        title={`Reschedule ${rescheduleTarget?.confirmationCode ?? ''}`}
      >
        {rescheduleTarget && (
          <div className="space-y-4">
            {rescheduleMut.isError && <ErrorAlert error={rescheduleMut.error} />}
            <div className="text-xs text-[#475569]">
              {[rescheduleTarget.branchName, rescheduleTarget.serviceName]
                .filter(Boolean)
                .join(' · ')}
            </div>
            <div>
              <label htmlFor="me-rs-date" className="block text-xs font-semibold text-[#475569]">
                New Date ({rescheduleTarget.branchTimezone ?? 'branch local'})
              </label>
              <input
                id="me-rs-date"
                type="date"
                min={todayIsoDate(rescheduleTarget.branchTimezone)}
                value={rescheduleDate}
                onChange={(e) => {
                  setRescheduleDate(e.target.value);
                  setRescheduleSlot(null);
                }}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 font-heading text-sm"
              />
            </div>

            {rescheduleAvailQuery.isLoading ? (
              <SkeletonCard lines={2} />
            ) : (
              <div className="grid max-h-48 grid-cols-2 gap-2 overflow-y-auto sm:grid-cols-3">
                {(rescheduleAvailQuery.data ?? []).map((slot) => {
                  const fmt = formatSlotTime(
                    slot.slotStartLocal,
                    slot.utcOffset,
                    slot.dstAdjusted,
                  );
                  const disabled = !slot.available || slot.remaining <= 0;
                  const active = rescheduleSlot?.slotStartUtc === slot.slotStartUtc;
                  return (
                    <button
                      key={slot.slotStartUtc}
                      type="button"
                      disabled={disabled}
                      onClick={() => setRescheduleSlot(slot)}
                      className={`min-h-12 rounded-lg border p-2 text-left text-xs ${
                        disabled
                          ? 'cursor-not-allowed bg-[#F1F5F9] opacity-50'
                          : active
                            ? 'border-2 border-[#059669] bg-[#ECFDF5]'
                            : 'border-[#E0F0F8] bg-white hover:border-[#0284C7]'
                      }`}
                    >
                      <div className="font-heading font-bold tabular-nums">{fmt.timeLabel}</div>
                      <div className="text-[11px] text-[#475569]">
                        {disabled ? 'Full' : `${slot.remaining} left`}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            <div>
              <label htmlFor="me-rs-reason" className="block text-xs font-semibold text-[#475569]">
                Reason (optional)
              </label>
              <input
                id="me-rs-reason"
                type="text"
                value={rescheduleReason}
                onChange={(e) => setRescheduleReason(e.target.value)}
                className="mt-1 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3 py-2 text-sm"
              />
            </div>

            <button
              type="button"
              disabled={!rescheduleSlot || rescheduleMut.isPending}
              onClick={() => rescheduleMut.mutate()}
              className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90 disabled:opacity-50"
            >
              {rescheduleMut.isPending ? 'Rescheduling...' : 'Confirm Reschedule'}
            </button>
          </div>
        )}
      </Modal>
    </AppShell>
  );
}
