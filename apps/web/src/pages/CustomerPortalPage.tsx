import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, CalendarCheck, Check, LogIn } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AppShell,
  EmptyState,
  ErrorAlert,
  SkeletonCard,
  StatusBadge,
} from '../components/ui.js';
import { queueApi } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatDateTimeShort } from '../lib/format.js';
import { createIdempotencyKey } from '../lib/idempotency.js';

export default function CustomerPortalPage({
  tab = 'appointments',
}: {
  tab?: 'appointments' | 'notifications';
}) {
  const { user, isBootstrapping } = useAuth();
  const qc = useQueryClient();
  const [filterTab, setFilterTab] = useState<'upcoming' | 'past'>('upcoming');

  const apptsQuery = useQuery({
    queryKey: ['my-appointments'],
    queryFn: () => queueApi.listMyAppointments(),
    enabled: Boolean(user && tab === 'appointments'),
  });

  const notificationsQuery = useQuery({
    queryKey: ['my-notifications'],
    queryFn: () => queueApi.listNotifications(),
    enabled: Boolean(user && tab === 'notifications'),
  });

  const cancelMut = useMutation({
    mutationFn: (appointmentId: string) =>
      queueApi.cancelAppointment(appointmentId, 'Cancelled by customer', createIdempotencyKey('cn')),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['my-appointments'] }),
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
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['my-appointments'] }),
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
      title={tab === 'notifications' ? 'My Notifications' : 'My Appointments'}
      subtitle="Manage upcoming visits, self check-in, and queue alerts."
      actions={
        <div className="flex gap-2">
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
                            {formatDateTimeShort(appt.slotStartUtc)} (UTC{appt.slotUtcOffset})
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
    </AppShell>
  );
}
