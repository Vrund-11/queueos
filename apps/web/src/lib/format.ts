import type { AppointmentStatus, TokenSource, TokenStatus } from '@queueos/contracts';

export interface WaitEstimateDisplay {
  text: string;
  sublabel: string;
  isPaused: boolean;
}

/**
 * Formats an estimated wait duration, explicitly handling paused/zero-counter states
 * so the UI never displays NaN, Infinity, or misleading 0 min when no counter is open.
 */
export function formatWaitEstimate(
  estimatedWaitMinutes: number | null | undefined,
  activeCounters: number | null | undefined,
  estimateReason?: 'configured_average' | 'rolling_average' | 'no_active_counters',
): WaitEstimateDisplay {
  if (
    activeCounters === 0 ||
    estimateReason === 'no_active_counters' ||
    estimatedWaitMinutes === null ||
    estimatedWaitMinutes === undefined ||
    !Number.isFinite(estimatedWaitMinutes)
  ) {
    return {
      text: 'Paused — no open counters',
      sublabel: 'Wait estimate resumes when a counter opens',
      isPaused: true,
    };
  }

  const mins = Math.max(0, Math.round(estimatedWaitMinutes));
  if (mins === 0) {
    return {
      text: '< 1 min',
      sublabel: 'Estimate · Next in line',
      isPaused: false,
    };
  }
  return {
    text: `~${mins} min`,
    sublabel:
      estimateReason === 'rolling_average'
        ? 'Estimate · Rolling average'
        : 'Estimate · Service average',
    isPaused: false,
  };
}

/**
 * Formats a slot start time in branch local calendar with UTC offset and DST indicator.
 */
export function formatSlotTime(
  slotStartLocal: string,
  utcOffset: string,
  dstAdjusted?: boolean,
): { timeLabel: string; offsetLabel: string; dstLabel: string | null } {
  const timeMatch = slotStartLocal.match(/T(\d{2}:\d{2})/) ?? slotStartLocal.match(/^(\d{2}:\d{2})/);
  const timeLabel = timeMatch?.[1] ?? slotStartLocal;
  return {
    timeLabel,
    offsetLabel: `UTC${utcOffset}`,
    dstLabel: dstAdjusted ? 'DST shift' : null,
  };
}

export function formatUtcTimestamp(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
      ...(timeZone ? { timeZone } : {}),
    }).format(date);
  } catch {
    return date.toISOString().slice(11, 19);
  }
}

export function formatDateTimeShort(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      ...(timeZone ? { timeZone } : {}),
    }).format(date);
  } catch {
    return iso;
  }
}

export function todayIsoDate(timeZone?: string): string {
  const now = new Date();
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(now);
      const y = parts.find((p) => p.type === 'year')?.value;
      const m = parts.find((p) => p.type === 'month')?.value;
      const d = parts.find((p) => p.type === 'day')?.value;
      if (y && m && d) return `${y}-${m}-${d}`;
    } catch {
      // Fallback below
    }
  }
  return now.toISOString().slice(0, 10);
}

export interface GraceCountdown {
  remainingSeconds: number;
  isExpired: boolean;
  formatted: string;
}

/**
 * Computes remaining no-show grace period from `calledAt` + `graceSeconds`.
 */
export function computeGraceCountdown(
  calledAtIso: string | null | undefined,
  graceSeconds: number,
  nowMs: number = Date.now(),
): GraceCountdown {
  if (!calledAtIso) {
    return { remainingSeconds: 0, isExpired: true, formatted: '00:00' };
  }
  const calledMs = new Date(calledAtIso).getTime();
  if (Number.isNaN(calledMs)) {
    return { remainingSeconds: 0, isExpired: true, formatted: '00:00' };
  }
  const endMs = calledMs + Math.max(0, graceSeconds) * 1000;
  const remainingSeconds = Math.max(0, Math.ceil((endMs - nowMs) / 1000));
  const mm = String(Math.floor(remainingSeconds / 60)).padStart(2, '0');
  const ss = String(remainingSeconds % 60).padStart(2, '0');
  return {
    remainingSeconds,
    isExpired: remainingSeconds <= 0,
    formatted: `${mm}:${ss}`,
  };
}

export const TOKEN_STATUS_LABELS: Record<TokenStatus, string> = {
  booked: 'Booked',
  checked_in: 'Checked In',
  waiting: 'Waiting',
  called: 'Called',
  serving: 'Serving',
  completed: 'Completed',
  no_show: 'No-Show',
  cancelled: 'Cancelled',
  transferred: 'Transferred',
  abandoned: 'Abandoned',
};

export const APPOINTMENT_STATUS_LABELS: Record<AppointmentStatus, string> = {
  booked: 'Booked',
  checked_in: 'Checked In',
  cancelled: 'Cancelled',
  rescheduled: 'Rescheduled',
  completed: 'Completed',
  no_show: 'No-Show',
  expired: 'Expired',
};

export const TOKEN_SOURCE_LABELS: Record<TokenSource, string> = {
  walk_in: 'Walk-in',
  appointment: 'Appointment',
  transfer: 'Transfer',
};

export function formatSelectionReason(reason: string | undefined, ruleVersion?: number): string {
  const clean = (reason ?? 'fifo').replace(/_/g, ' ');
  return ruleVersion !== undefined ? `${reason ?? 'fifo'} · Rule v${ruleVersion}` : clean;
}
