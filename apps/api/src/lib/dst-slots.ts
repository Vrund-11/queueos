import { ERROR_CODES, type DstAmbiguousPolicy } from '@queueos/contracts';
import { AppError } from './errors.js';

export interface BreakPeriod {
  start: string;
  end: string;
}

export interface HolidayRule {
  isFullDay: boolean;
  closedFrom: string | null;
  closedUntil: string | null;
}

export interface OperatingHoursRule {
  isClosed: boolean;
  opensAt: string | null;
  closesAt: string | null;
  breakPeriods: BreakPeriod[];
}

export interface GeneratedSlot {
  slotStartUtc: string;
  slotEndUtc: string;
  slotStartLocal: string;
  utcOffset: string;
  dstAdjusted: boolean;
  businessDate: string;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = dtfCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    dtfCache.set(timeZone, fmt);
  }
  return fmt;
}

/**
 * Validates an IANA timezone string against the runtime ICU database (including canonical aliases like Asia/Kolkata).
 */
export function assertValidTimezone(timeZone: string): void {
  if (!timeZone || (timeZone !== 'UTC' && !timeZone.includes('/'))) {
    throw new AppError(400, ERROR_CODES.INVALID_TIMEZONE, `Invalid IANA timezone: ${timeZone}`, {
      timezone: timeZone,
    });
  }
  try {
    getFormatter(timeZone);
  } catch {
    throw new AppError(400, ERROR_CODES.INVALID_TIMEZONE, `Invalid IANA timezone: ${timeZone}`, {
      timezone: timeZone,
    });
  }
}

function getZonedParts(utcMs: number, timeZone: string): ZonedParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(utcMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map.year ?? 0,
    month: map.month ?? 0,
    day: map.day ?? 0,
    hour: (map.hour ?? 0) % 24,
    minute: map.minute ?? 0,
    second: map.second ?? 0,
  };
}

/**
 * Returns the timezone offset in minutes (`local - utc`) at a given UTC timestamp.
 */
export function getOffsetMinutesAt(utcMs: number, timeZone: string): number {
  const p = getZonedParts(utcMs, timeZone);
  const localAsUtcMs = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
  return Math.round((localAsUtcMs - utcMs) / 60_000);
}

/**
 * Formats an offset in minutes as `±HH:MM` (e.g. `"-04:00"`, `"+05:30"`).
 */
export function formatUtcOffset(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

/**
 * Computes branch-local business date (`YYYY-MM-DD`) for a UTC instant.
 */
export function computeBusinessDate(instant: Date, timeZone: string): string {
  assertValidTimezone(timeZone);
  const p = getZonedParts(instant.getTime(), timeZone);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/**
 * Computes branch-local weekday (`0=Sun..6=Sat`) for a `YYYY-MM-DD` calendar date.
 */
export function getWeekdayForIsoDate(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
}

/**
 * Computes the UTC instant for the end of `businessDate` + 24h in `timeZone` (public token TTL).
 */
export function computePublicTokenExpiry(businessDate: string, timeZone: string): Date {
  const resolved = resolveLocalWallTime(businessDate, '23:59', timeZone, 'first_occurrence_only');
  const baseMs = resolved
    ? resolved.utcMs + 59_000
    : Date.parse(`${businessDate}T23:59:59.000Z`);
  return new Date(baseMs + 24 * 60 * 60_000);
}

function parseHhMmToMinutes(hhmm: string): number {
  const parts = hhmm.split(':');
  const h = Number(parts[0] ?? 0);
  const m = Number(parts[1] ?? 0);
  return h * 60 + m;
}

function minutesToHhMm(totalMinutes: number): string {
  const hh = String(Math.floor(totalMinutes / 60)).padStart(2, '0');
  const mm = String(totalMinutes % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function matchesLocalWallTime(
  utcMs: number,
  timeZone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): boolean {
  const p = getZonedParts(utcMs, timeZone);
  return (
    p.year === year &&
    p.month === month &&
    p.day === day &&
    p.hour === hour &&
    p.minute === minute
  );
}

export interface ResolvedWallTime {
  utcMs: number;
  offsetMinutes: number;
  isAmbiguous: boolean;
}

/**
 * Resolves a local `(YYYY-MM-DD, HH:MM)` wall time in `timeZone`, returning `null`
 * if nonexistent (spring-forward gap) or excluded by `dst_ambiguous_policy`.
 */
export function resolveLocalWallTime(
  isoDate: string,
  hhmm: string,
  timeZone: string,
  ambiguousPolicy: DstAmbiguousPolicy = 'first_occurrence_only',
): ResolvedWallTime | null {
  assertValidTimezone(timeZone);
  const [y, m, d] = isoDate.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  if (!y || !m || !d || hh === undefined || mm === undefined) {
    return null;
  }

  const naiveUtcMs = Date.UTC(y, m - 1, d, hh, mm, 0, 0);
  const approxOffset = getOffsetMinutesAt(naiveUtcMs, timeZone);
  const approxUtcMs = naiveUtcMs - approxOffset * 60_000;

  // Probe offsets 3h before and 3h after the approximate local UTC instant to detect
  // spring-forward gaps and fall-back ambiguous windows across any IANA offset (-12..+14).
  const offsetBefore = getOffsetMinutesAt(approxUtcMs - 180 * 60_000, timeZone);
  const offsetAfter = getOffsetMinutesAt(approxUtcMs + 180 * 60_000, timeZone);

  const candA = naiveUtcMs - offsetBefore * 60_000;
  const candB = naiveUtcMs - offsetAfter * 60_000;

  const validA = matchesLocalWallTime(candA, timeZone, y, m, d, hh, mm);
  const validB = matchesLocalWallTime(candB, timeZone, y, m, d, hh, mm);

  if (!validA && !validB) {
    // Nonexistent local wall time (DST spring-forward gap) -> skip slot
    return null;
  }

  if (validA && validB && candA !== candB) {
    // Ambiguous local wall time (DST fall-back)
    if (ambiguousPolicy === 'exclude_ambiguous') {
      return null;
    }
    // first_occurrence_only: pick the earlier UTC instant (larger/DST offset)
    const earlierMs = Math.min(candA, candB);
    return {
      utcMs: earlierMs,
      offsetMinutes: getOffsetMinutesAt(earlierMs, timeZone),
      isAmbiguous: true,
    };
  }

  const chosenMs = validA ? candA : candB;
  return {
    utcMs: chosenMs,
    offsetMinutes: getOffsetMinutesAt(chosenMs, timeZone),
    isAmbiguous: false,
  };
}

function intervalsOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && aEnd > bStart;
}

/**
 * Generates DST-safe appointment slots for a given local date, operating hours,
 * holidays, and service duration.
 */
export function generateDstSafeSlots(params: {
  date: string;
  timeZone: string;
  slotDurationMinutes: number;
  operatingHours: OperatingHoursRule | null;
  holidays: HolidayRule[];
  dstAmbiguousPolicy?: DstAmbiguousPolicy;
  now?: Date;
  filterPast?: boolean;
}): GeneratedSlot[] {
  const {
    date,
    timeZone,
    slotDurationMinutes,
    operatingHours,
    holidays,
    dstAmbiguousPolicy = 'first_occurrence_only',
    now = new Date(),
    filterPast = true,
  } = params;

  assertValidTimezone(timeZone);

  if (!operatingHours || operatingHours.isClosed || !operatingHours.opensAt || !operatingHours.closesAt) {
    return [];
  }

  if (holidays.some((h) => h.isFullDay)) {
    return [];
  }

  const opensMin = parseHhMmToMinutes(operatingHours.opensAt);
  const closesMin = parseHhMmToMinutes(operatingHours.closesAt);
  if (closesMin <= opensMin || slotDurationMinutes <= 0) {
    return [];
  }

  const blockedIntervals: Array<{ start: number; end: number }> = [];
  for (const br of operatingHours.breakPeriods) {
    blockedIntervals.push({
      start: parseHhMmToMinutes(br.start),
      end: parseHhMmToMinutes(br.end),
    });
  }
  for (const h of holidays) {
    if (!h.isFullDay && h.closedFrom && h.closedUntil) {
      blockedIntervals.push({
        start: parseHhMmToMinutes(h.closedFrom),
        end: parseHhMmToMinutes(h.closedUntil),
      });
    }
  }

  const slots: GeneratedSlot[] = [];
  const seenUtc = new Set<number>();
  const nowMs = now.getTime();

  for (let startMin = opensMin; startMin + slotDurationMinutes <= closesMin; startMin += slotDurationMinutes) {
    const endMin = startMin + slotDurationMinutes;
    if (blockedIntervals.some((b) => intervalsOverlap(startMin, endMin, b.start, b.end))) {
      continue;
    }

    const hhmm = minutesToHhMm(startMin);
    const resolved = resolveLocalWallTime(date, hhmm, timeZone, dstAmbiguousPolicy);
    if (!resolved) {
      continue;
    }

    if (seenUtc.has(resolved.utcMs)) {
      continue;
    }
    seenUtc.add(resolved.utcMs);

    if (filterPast && resolved.utcMs <= nowMs) {
      continue;
    }

    // Always add slot_duration_minutes in UTC elapsed milliseconds
    const endUtcMs = resolved.utcMs + slotDurationMinutes * 60_000;
    const endOffsetMinutes = getOffsetMinutesAt(endUtcMs, timeZone);

    slots.push({
      slotStartUtc: new Date(resolved.utcMs).toISOString(),
      slotEndUtc: new Date(endUtcMs).toISOString(),
      slotStartLocal: `${date}T${hhmm}:00`,
      utcOffset: formatUtcOffset(resolved.offsetMinutes),
      dstAdjusted: resolved.isAmbiguous || resolved.offsetMinutes !== endOffsetMinutes,
      businessDate: date,
    });
  }

  return slots;
}
