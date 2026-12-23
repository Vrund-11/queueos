import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, Check, MailCheck, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AppShell, EmptyState, ErrorAlert, SkeletonCard } from '../components/ui.js';
import { queueApi } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { formatDateTimeShort } from '../lib/format.js';

export default function NotificationsPage() {
  const { user, isBootstrapping } = useAuth();
  const qc = useQueryClient();
  const [unreadOnly, setUnreadOnly] = useState(false);

  const notificationsQuery = useQuery({
    queryKey: ['notifications-feed'],
    queryFn: () => queueApi.listNotifications(),
    enabled: Boolean(user),
  });

  const markReadMut = useMutation({
    mutationFn: (id: string) => queueApi.markNotificationRead(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['notifications-feed'] }),
  });

  if (!isBootstrapping && !user) {
    return (
      <AppShell title="Notifications & Audit">
        <EmptyState
          icon={ShieldAlert}
          title="Sign in to inspect notifications"
          description="Booking reminders, queue turn alerts, and operational notices appear here once signed in."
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

  const items = (notificationsQuery.data ?? []).filter((n) =>
    unreadOnly ? !n.readAt : true,
  );

  return (
    <AppShell
      title="Notifications & Audit Feed"
      subtitle="In-app delivery log for queue turn calls, appointment confirmations, and system notices."
      actions={
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-pressed={unreadOnly}
            onClick={() => setUnreadOnly((v) => !v)}
            className={`min-h-11 rounded-lg px-4 py-2 text-xs font-semibold ${
              unreadOnly
                ? 'bg-[#0284C7] text-black'
                : 'border border-[#E0F0F8] bg-white text-[#0F172A]'
            }`}
          >
            {unreadOnly ? 'Showing Unread' : 'Filter Unread'}
          </button>
          {user?.isPlatformAdmin && (
            <Link
              to="/platform/dlq"
              className="inline-flex min-h-11 items-center rounded-lg bg-[#0F172A] px-4 py-2 text-xs font-semibold text-white"
            >
              Platform DLQ
            </Link>
          )}
        </div>
      }
    >
      {notificationsQuery.isError && (
        <ErrorAlert
          error={notificationsQuery.error}
          onRetry={() => void notificationsQuery.refetch()}
          className="mb-6"
        />
      )}

      {notificationsQuery.isLoading ? (
        <SkeletonCard lines={4} />
      ) : items.length === 0 ? (
        <EmptyState
          icon={unreadOnly ? MailCheck : Bell}
          title={unreadOnly ? 'All notifications read' : 'No notifications recorded'}
          description="Appointment confirmations, queue turn alerts, and reminders appear here."
        />
      ) : (
        <div className="space-y-3">
          {items.map((note) => (
            <article
              key={note.id}
              className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs"
            >
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-heading text-sm font-bold text-[#0F172A]">
                    {note.subject}
                  </h2>
                  <span className="rounded bg-[#EFF7FB] px-2 py-0.5 font-heading text-[11px] font-medium text-[#475569]">
                    {note.templateKey}
                  </span>
                  {!note.readAt && (
                    <span className="rounded-full bg-[#0284C7] px-2 py-0.5 text-[10px] font-bold text-black">
                      Unread
                    </span>
                  )}
                </div>
                <p className="mt-1.5 text-sm text-[#475569]">{note.body}</p>
                <div className="mt-2 font-heading text-xs text-[#64748B]">
                  {formatDateTimeShort(note.createdAt)} · {note.channel} · {note.status}
                </div>
              </div>

              {!note.readAt && (
                <button
                  type="button"
                  disabled={markReadMut.isPending}
                  onClick={() => markReadMut.mutate(note.id)}
                  className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-[#E0F0F8] bg-[#EFF7FB] px-3.5 py-1.5 text-xs font-semibold text-[#0F172A] hover:bg-[#E0F2FE]"
                >
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Mark read</span>
                </button>
              )}
            </article>
          ))}
        </div>
      )}
    </AppShell>
  );
}
