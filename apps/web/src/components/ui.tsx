import type { AppointmentStatus, CounterStatus, TokenStatus } from '@queueos/contracts';
import { cn } from '@queueos/ui';
import {
  AlertTriangle,
  ArrowRightLeft,
  Bell,
  CalendarCheck,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  LogOut,
  Menu,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  UserCheck,
  UserX,
  X,
  XCircle,
} from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { ApiError, queueApi } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { APPOINTMENT_STATUS_LABELS, TOKEN_STATUS_LABELS } from '../lib/format.js';
import { canSeeNavItem, PRIMARY_NAV_ITEMS } from '../lib/navigation.js';

export function AppShell({
  children,
  title,
  subtitle,
  actions,
}: {
  children: ReactNode;
  title?: string;
  subtitle?: string;
  actions?: ReactNode;
}) {
  const {
    user,
    memberships,
    activeMembership,
    activeRole,
    platformInspectedOrgId,
    setPlatformInspectedOrgId,
    setActiveMembershipId,
    logout,
  } = useAuth();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const platformOrgsQuery = useQuery({
    queryKey: ['platform-orgs'],
    queryFn: () => queueApi.listPlatformOrganisations(),
    enabled: Boolean(user?.isPlatformAdmin),
  });

  useEffect(() => {
    if (
      user?.isPlatformAdmin &&
      !platformInspectedOrgId &&
      platformOrgsQuery.data &&
      platformOrgsQuery.data.length > 0
    ) {
      const firstActive =
        platformOrgsQuery.data.find((o) => o.status === 'active') ?? platformOrgsQuery.data[0]!;
      setPlatformInspectedOrgId(firstActive.id);
    }
  }, [user?.isPlatformAdmin, platformInspectedOrgId, platformOrgsQuery.data, setPlatformInspectedOrgId]);

  const visibleNav = PRIMARY_NAV_ITEMS.filter((item) =>
    canSeeNavItem(item, activeRole, Boolean(user?.isPlatformAdmin)),
  );

  const handleLogout = async () => {
    await logout();
    navigate('/login');
  };

  return (
    <div className="min-h-screen bg-[#F0F9FF] text-[#0F172A]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-[#0F172A] focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-white"
      >
        Skip to content
      </a>

      <header className="sticky top-0 z-30 border-b border-[#E0F0F8] bg-white/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-6">
            <Link
              to="/"
              className="flex items-center gap-2.5 font-heading text-lg font-bold tracking-tight text-[#0F172A]"
            >
              <span
                aria-hidden="true"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-[#0F172A]"
              >
                <span className="h-3.5 w-2 rounded-xs bg-[#0284C7]" />
                <span className="ml-0.5 h-2.5 w-2 rounded-xs bg-[#059669]" />
              </span>
              <span>QueueOS</span>
            </Link>

            <nav aria-label="Primary navigation" className="hidden items-center gap-1 lg:flex">
              {visibleNav.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={({ isActive }) =>
                    cn(
                      'rounded-lg px-3 py-2 text-sm font-medium transition-colors duration-150',
                      isActive
                        ? 'bg-[#EFF7FB] text-[#0F172A] ring-1 ring-[#0284C7]/30'
                        : 'text-[#475569] hover:bg-[#EFF7FB] hover:text-[#0F172A]',
                    )
                  }
                >
                  {item.label}
                </NavLink>
              ))}
            </nav>
          </div>

          <div className="flex items-center gap-3">
            {user ? (
              <div className="hidden items-center gap-3 sm:flex">
                {user.isPlatformAdmin && (platformOrgsQuery.data?.length ?? 0) > 0 && (
                  <label className="flex items-center gap-2 text-xs text-[#475569]">
                    <span className="sr-only">Inspected tenant organisation</span>
                    <select
                      aria-label="Inspected tenant organisation"
                      value={platformInspectedOrgId ?? ''}
                      onChange={(e) => {
                        setPlatformInspectedOrgId(e.target.value || null);
                        void qc.invalidateQueries();
                      }}
                      className="rounded-lg border border-[#E0F0F8] bg-[#EFF7FB] px-2.5 py-1.5 text-xs font-medium text-[#0F172A]"
                    >
                      <option value="">Global (No Tenant)</option>
                      {platformOrgsQuery.data!.map((o) => (
                        <option key={o.id} value={o.id}>
                          Tenant: {o.name} ({o.status})
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                {!user.isPlatformAdmin && memberships.length > 1 && (
                  <label className="flex items-center gap-2 text-xs text-[#475569]">
                    <span className="sr-only">Active workspace</span>
                    <select
                      aria-label="Active workspace"
                      value={activeMembership?.id ?? ''}
                      onChange={(e) => {
                        setActiveMembershipId(e.target.value);
                        void qc.invalidateQueries();
                      }}
                      className="rounded-lg border border-[#E0F0F8] bg-[#EFF7FB] px-2.5 py-1.5 text-xs font-medium text-[#0F172A]"
                    >
                      {memberships.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.organisationName} ({m.role})
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <div className="text-right leading-tight">
                  <div className="text-xs font-semibold text-[#0F172A]">{user.fullName}</div>
                  <div className="font-heading text-[11px] text-[#475569]">
                    {user.isPlatformAdmin
                      ? 'platform_admin'
                      : (activeMembership?.role ?? 'member')}
                  </div>
                </div>

                <Link
                  to="/me/notifications"
                  aria-label="Notifications"
                  className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg border border-[#E0F0F8] bg-white text-[#0F172A] transition-colors hover:bg-[#EFF7FB]"
                >
                  <Bell className="h-4 w-4" aria-hidden="true" />
                </Link>

                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-[#E0F0F8] bg-white px-3 py-2 text-xs font-semibold text-[#0F172A] transition-colors hover:bg-[#EFF7FB]"
                >
                  <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Sign out</span>
                </button>
              </div>
            ) : (
              <div className="hidden items-center gap-2 sm:flex">
                <Link
                  to="/login"
                  className="inline-flex min-h-10 items-center rounded-lg border-2 border-[#0284C7] px-3.5 py-1.5 text-sm font-semibold text-[#0F172A] transition-colors hover:bg-[#EFF7FB]"
                >
                  Staff Sign In
                </Link>
                <Link
                  to="/book"
                  className="inline-flex min-h-10 items-center rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black transition-opacity hover:opacity-90"
                >
                  Book Slot
                </Link>
              </div>
            )}

            <button
              type="button"
              aria-expanded={mobileMenuOpen}
              aria-label="Toggle navigation menu"
              onClick={() => setMobileMenuOpen((v) => !v)}
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-[#E0F0F8] bg-white text-[#0F172A] lg:hidden"
            >
              {mobileMenuOpen ? (
                <X className="h-5 w-5" aria-hidden="true" />
              ) : (
                <Menu className="h-5 w-5" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {mobileMenuOpen && (
          <nav
            aria-label="Mobile navigation"
            className="border-t border-[#E0F0F8] bg-white px-4 py-3 lg:hidden"
          >
            <div className="flex flex-col gap-1">
              {visibleNav.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  onClick={() => setMobileMenuOpen(false)}
                  className={({ isActive }) =>
                    cn(
                      'min-h-11 rounded-lg px-3 py-2.5 text-sm font-medium',
                      isActive
                        ? 'bg-[#EFF7FB] font-semibold text-[#0F172A]'
                        : 'text-[#475569] hover:bg-[#EFF7FB]',
                    )
                  }
                >
                  {item.label}
                </NavLink>
              ))}
              {user ? (
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    void handleLogout();
                  }}
                  className="mt-2 flex min-h-11 items-center justify-center gap-2 rounded-lg border border-[#E0F0F8] px-3 py-2 text-sm font-semibold text-[#0F172A]"
                >
                  <LogOut className="h-4 w-4" aria-hidden="true" />
                  <span>Sign out ({user.fullName})</span>
                </button>
              ) : (
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <Link
                    to="/login"
                    onClick={() => setMobileMenuOpen(false)}
                    className="flex min-h-11 items-center justify-center rounded-lg border-2 border-[#0284C7] text-sm font-semibold text-[#0F172A]"
                  >
                    Sign In
                  </Link>
                  <Link
                    to="/book"
                    onClick={() => setMobileMenuOpen(false)}
                    className="flex min-h-11 items-center justify-center rounded-lg bg-[#059669] text-sm font-semibold text-black"
                  >
                    Book Slot
                  </Link>
                </div>
              )}
            </div>
          </nav>
        )}
      </header>

      <main id="main-content" className="mx-auto max-w-7xl px-4 py-6 sm:px-6 sm:py-8">
        {(title || actions) && (
          <div className="mb-6 flex flex-col gap-4 border-b border-[#E0F0F8] pb-5 sm:flex-row sm:items-end sm:justify-between">
            <div>
              {title && (
                <h1 className="font-heading text-2xl font-bold tracking-tight text-[#0F172A] sm:text-3xl">
                  {title}
                </h1>
              )}
              {subtitle && <p className="mt-1.5 text-sm text-[#475569]">{subtitle}</p>}
            </div>
            {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
          </div>
        )}
        {children}
      </main>
    </div>
  );
}

type StatusStyle = {
  bg: string;
  text: string;
  border: string;
  label: string;
  icon: typeof Clock;
};

const TOKEN_STYLES: Record<TokenStatus, StatusStyle> = {
  booked: {
    bg: 'bg-[#EFF7FB]',
    text: 'text-[#0F172A]',
    border: 'border-[#0284C7]/40',
    label: TOKEN_STATUS_LABELS.booked,
    icon: CalendarCheck,
  },
  checked_in: {
    bg: 'bg-[#E0F2FE]',
    text: 'text-[#0F172A]',
    border: 'border-[#0284C7]',
    label: TOKEN_STATUS_LABELS.checked_in,
    icon: UserCheck,
  },
  waiting: {
    bg: 'bg-[#EFF7FB]',
    text: 'text-[#0F172A]',
    border: 'border-[#0EA5E9]',
    label: TOKEN_STATUS_LABELS.waiting,
    icon: Clock,
  },
  called: {
    bg: 'bg-[#FEF3C7]',
    text: 'text-[#78350F]',
    border: 'border-[#D97706]',
    label: TOKEN_STATUS_LABELS.called,
    icon: Bell,
  },
  serving: {
    bg: 'bg-[#D1FAE5]',
    text: 'text-[#064E3B]',
    border: 'border-[#059669]',
    label: TOKEN_STATUS_LABELS.serving,
    icon: PlayCircle,
  },
  completed: {
    bg: 'bg-[#ECFDF5]',
    text: 'text-[#065F46]',
    border: 'border-[#059669]/50',
    label: TOKEN_STATUS_LABELS.completed,
    icon: CheckCircle2,
  },
  no_show: {
    bg: 'bg-[#FEE2E2]',
    text: 'text-[#991B1B]',
    border: 'border-[#DC2626]/50',
    label: TOKEN_STATUS_LABELS.no_show,
    icon: UserX,
  },
  cancelled: {
    bg: 'bg-[#F1F5F9]',
    text: 'text-[#475569]',
    border: 'border-[#CBD5E1]',
    label: TOKEN_STATUS_LABELS.cancelled,
    icon: XCircle,
  },
  transferred: {
    bg: 'bg-[#E0F2FE]',
    text: 'text-[#075985]',
    border: 'border-[#0284C7]/50',
    label: TOKEN_STATUS_LABELS.transferred,
    icon: ArrowRightLeft,
  },
  abandoned: {
    bg: 'bg-[#FEE2E2]',
    text: 'text-[#991B1B]',
    border: 'border-[#DC2626]/50',
    label: TOKEN_STATUS_LABELS.abandoned,
    icon: AlertTriangle,
  },
};

const APPOINTMENT_STYLES: Record<AppointmentStatus, StatusStyle> = {
  booked: TOKEN_STYLES.booked,
  checked_in: TOKEN_STYLES.checked_in,
  cancelled: TOKEN_STYLES.cancelled,
  rescheduled: TOKEN_STYLES.transferred,
  completed: TOKEN_STYLES.completed,
  no_show: TOKEN_STYLES.no_show,
  expired: {
    bg: 'bg-[#F1F5F9]',
    text: 'text-[#475569]',
    border: 'border-[#CBD5E1]',
    label: APPOINTMENT_STATUS_LABELS.expired,
    icon: Clock,
  },
};

const COUNTER_STYLES: Record<CounterStatus, StatusStyle> = {
  open: {
    bg: 'bg-[#D1FAE5]',
    text: 'text-[#064E3B]',
    border: 'border-[#059669]',
    label: 'Open',
    icon: PlayCircle,
  },
  paused: {
    bg: 'bg-[#FEF3C7]',
    text: 'text-[#78350F]',
    border: 'border-[#D97706]',
    label: 'Paused',
    icon: PauseCircle,
  },
  closed: {
    bg: 'bg-[#F1F5F9]',
    text: 'text-[#475569]',
    border: 'border-[#CBD5E1]',
    label: 'Closed',
    icon: XCircle,
  },
};

export function StatusBadge({
  kind,
  status,
  className,
}: {
  kind: 'token' | 'appointment' | 'counter';
  status: TokenStatus | AppointmentStatus | CounterStatus;
  className?: string;
}) {
  const style: StatusStyle =
    kind === 'token'
      ? (TOKEN_STYLES[status as TokenStatus] ?? TOKEN_STYLES.waiting)
      : kind === 'appointment'
        ? (APPOINTMENT_STYLES[status as AppointmentStatus] ?? APPOINTMENT_STYLES.booked)
        : (COUNTER_STYLES[status as CounterStatus] ?? COUNTER_STYLES.closed);

  const Icon = style.icon;

  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-semibold',
        style.bg,
        style.text,
        style.border,
        className,
      )}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{style.label}</span>
    </span>
  );
}

export function ErrorAlert({
  error,
  onRetry,
  className,
}: {
  error: unknown;
  onRetry?: () => void;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);

  if (!error) return null;

  const apiErr = error instanceof ApiError ? error : null;
  const message =
    apiErr?.message ?? (error instanceof Error ? error.message : 'An unexpected error occurred.');
  const code = apiErr?.code ?? 'ERROR';
  const requestId = apiErr?.requestId ?? null;
  const isConflict = apiErr?.status === 409;

  const copyId = async () => {
    if (!requestId || typeof navigator === 'undefined' || !navigator.clipboard) return;
    await navigator.clipboard.writeText(requestId);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div
      role="alert"
      className={cn(
        'rounded-xl border border-[#DC2626]/40 bg-[#FEF2F2] p-4 text-sm text-[#7F1D1D]',
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-[#DC2626]" aria-hidden="true" />
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-heading text-xs font-bold uppercase tracking-wide text-[#991B1B]">
                {code}
              </span>
              {isConflict && (
                <span className="rounded bg-[#DC2626] px-1.5 py-0.5 text-[11px] font-semibold text-white">
                  State changed — refresh recommended
                </span>
              )}
            </div>
            <p className="mt-1 font-medium text-[#0F172A]">{message}</p>
            {requestId && (
              <div className="mt-2 flex items-center gap-2 text-xs text-[#475569]">
                <span className="font-heading">Request ID: {requestId}</span>
                <button
                  type="button"
                  onClick={() => void copyId()}
                  className="inline-flex items-center gap-1 rounded border border-[#E0F0F8] bg-white px-2 py-0.5 text-xs font-medium text-[#0F172A] hover:bg-[#EFF7FB]"
                >
                  {copied ? (
                    <>
                      <Check className="h-3 w-3 text-[#059669]" aria-hidden="true" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" aria-hidden="true" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        </div>

        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-[#DC2626]/40 bg-white px-3 py-1.5 text-xs font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Retry</span>
          </button>
        )}
      </div>
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
  icon: Icon = Clock,
}: {
  title: string;
  description: string;
  action?: ReactNode;
  icon?: typeof Clock;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[#0284C7]/40 bg-white px-6 py-12 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-[#EFF7FB] text-[#0284C7]">
        <Icon className="h-6 w-6" aria-hidden="true" />
      </div>
      <h2 className="mt-4 font-heading text-base font-semibold text-[#0F172A]">{title}</h2>
      <p className="mt-1.5 max-w-md text-sm text-[#475569]">{description}</p>
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function SkeletonCard({ lines = 3 }: { lines?: number }) {
  return (
    <div
      aria-busy="true"
      aria-label="Loading content"
      className="animate-pulse rounded-xl border border-[#E0F0F8] bg-white p-6"
    >
      <div className="h-5 w-1/3 rounded bg-[#EFF7FB]" />
      <div className="mt-4 space-y-2.5">
        {Array.from({ length: lines }).map((_, idx) => (
          <div key={idx} className="h-4 rounded bg-[#EFF7FB]" />
        ))}
      </div>
    </div>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="qo-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg rounded-2xl border border-[#E0F0F8] bg-white p-6 shadow-xl">
        <div className="flex items-center justify-between gap-4 border-b border-[#E0F0F8] pb-3">
          <h2 id="qo-modal-title" className="font-heading text-lg font-bold text-[#0F172A]">
            {title}
          </h2>
          <button
            type="button"
            aria-label="Close modal"
            onClick={onClose}
            className="inline-flex min-h-10 min-w-10 items-center justify-center rounded-lg text-[#475569] hover:bg-[#EFF7FB] hover:text-[#0F172A]"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
        <div className="mt-4">{children}</div>
      </div>
    </div>
  );
}
