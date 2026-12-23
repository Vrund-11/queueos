import type { Logger } from 'pino';
import type { PgPoolLike } from '../db.js';
import { getLocalDateInTimezone } from './expiry.js';

export const ANALYTICS_CACHE_TTL_SECONDS = 900;

export interface TokenAnalyticsInput {
  id: string;
  status: string;
  counterId: string | null;
  createdAt: Date;
  checkedInAt: Date | null;
  calledAt: Date | null;
  servingAt: Date | null;
  completedAt: Date | null;
}

export interface AppointmentAnalyticsInput {
  id: string;
  status: string;
  slotStart: Date;
}

export interface CounterAnalyticsInput {
  id: string;
  name: string;
}

export interface HourlyBucket {
  hour: string;
  waitingCount: number;
  completedCount: number;
}

export interface WaitTimeAggregation {
  branchId: string;
  from: string;
  to: string;
  averageWaitMinutes: number | null;
  averageServiceMinutes: number | null;
  slaComplianceRate: number | null;
  totalServed: number;
  hourly: HourlyBucket[];
}

export interface NoShowAggregation {
  branchId: string;
  from: string;
  to: string;
  totalAppointments: number;
  noShowCount: number;
  noShowRate: number | null;
  appointmentUtilisationRate: number | null;
  counterThroughput: Array<{
    counterId: string;
    counterName: string;
    servedCount: number;
  }>;
}

export interface BranchAnalyticsSnapshot {
  organisationId: string;
  branchId: string;
  businessDate: string;
  computedAt: string;
  waitTimes: WaitTimeAggregation;
  noShows: NoShowAggregation;
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function formatHourKey(instant: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      hour12: false,
    }).formatToParts(instant);
    const hourPart = parts.find((p) => p.type === 'hour')?.value ?? '00';
    return `${hourPart === '24' ? '00' : hourPart}:00`;
  } catch {
    return `${String(instant.getUTCHours()).padStart(2, '0')}:00`;
  }
}

/**
 * Pure aggregation of wait times, service durations, SLA compliance, and hourly counts.
 */
export function aggregateWaitTimeMetrics(params: {
  branchId: string;
  from: string;
  to: string;
  tokens: readonly TokenAnalyticsInput[];
  slaTargetWaitMinutes: number;
  timeZone?: string;
}): WaitTimeAggregation {
  const tz = params.timeZone ?? 'UTC';
  const waitMinutesList: number[] = [];
  const serviceMinutesList: number[] = [];
  let slaCompliantCount = 0;
  let totalServed = 0;

  const hourlyMap = new Map<string, { waitingCount: number; completedCount: number }>();
  const ensureHour = (hour: string) => {
    let bucket = hourlyMap.get(hour);
    if (!bucket) {
      bucket = { waitingCount: 0, completedCount: 0 };
      hourlyMap.set(hour, bucket);
    }
    return bucket;
  };

  for (const tok of params.tokens) {
    const waitStart = tok.checkedInAt ?? tok.createdAt;
    const entryHour = formatHourKey(waitStart, tz);
    if (tok.status !== 'booked') {
      ensureHour(entryHour).waitingCount += 1;
    }

    if (tok.status === 'completed') {
      totalServed += 1;
      const waitEnd = tok.servingAt ?? tok.calledAt;
      if (waitEnd) {
        const waitMinutes = Math.max(0, (waitEnd.getTime() - waitStart.getTime()) / 60_000);
        waitMinutesList.push(waitMinutes);
        if (waitMinutes <= params.slaTargetWaitMinutes) {
          slaCompliantCount += 1;
        }
      }
      if (tok.completedAt) {
        const doneHour = formatHourKey(tok.completedAt, tz);
        ensureHour(doneHour).completedCount += 1;
        if (tok.servingAt) {
          const serviceMinutes = Math.max(
            0,
            (tok.completedAt.getTime() - tok.servingAt.getTime()) / 60_000,
          );
          serviceMinutesList.push(serviceMinutes);
        }
      }
    }
  }

  const averageWaitMinutes =
    waitMinutesList.length > 0
      ? roundTo(
          waitMinutesList.reduce((acc, v) => acc + v, 0) / waitMinutesList.length,
          2,
        )
      : null;

  const averageServiceMinutes =
    serviceMinutesList.length > 0
      ? roundTo(
          serviceMinutesList.reduce((acc, v) => acc + v, 0) / serviceMinutesList.length,
          2,
        )
      : null;

  const slaComplianceRate =
    waitMinutesList.length > 0
      ? roundTo(slaCompliantCount / waitMinutesList.length, 4)
      : null;

  const hourly = [...hourlyMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([hour, counts]) => ({
      hour,
      waitingCount: counts.waitingCount,
      completedCount: counts.completedCount,
    }));

  return {
    branchId: params.branchId,
    from: params.from,
    to: params.to,
    averageWaitMinutes,
    averageServiceMinutes,
    slaComplianceRate,
    totalServed,
    hourly,
  };
}

/**
 * Pure aggregation of appointment no-show rates, utilisation, and per-counter throughput.
 */
export function aggregateNoShowMetrics(params: {
  branchId: string;
  from: string;
  to: string;
  appointments: readonly AppointmentAnalyticsInput[];
  tokens: readonly TokenAnalyticsInput[];
  counters: readonly CounterAnalyticsInput[];
}): NoShowAggregation {
  const totalAppointments = params.appointments.length;
  let noShowCount = 0;
  let utilisedCount = 0;

  for (const appt of params.appointments) {
    if (appt.status === 'no_show') {
      noShowCount += 1;
    }
    if (appt.status === 'checked_in' || appt.status === 'completed') {
      utilisedCount += 1;
    }
  }

  const servedByCounter = new Map<string, number>();
  for (const tok of params.tokens) {
    if (tok.status === 'completed' && tok.counterId) {
      servedByCounter.set(tok.counterId, (servedByCounter.get(tok.counterId) ?? 0) + 1);
    }
  }

  const counterThroughput = params.counters
    .map((c) => ({
      counterId: c.id,
      counterName: c.name,
      servedCount: servedByCounter.get(c.id) ?? 0,
    }))
    .sort((a, b) => a.counterName.localeCompare(b.counterName));

  return {
    branchId: params.branchId,
    from: params.from,
    to: params.to,
    totalAppointments,
    noShowCount,
    noShowRate: totalAppointments > 0 ? roundTo(noShowCount / totalAppointments, 4) : null,
    appointmentUtilisationRate:
      totalAppointments > 0 ? roundTo(utilisedCount / totalAppointments, 4) : null,
    counterThroughput,
  };
}

export interface AnalyticsJobData {
  organisationId?: string;
  branchId?: string;
  businessDate?: string;
}

export interface RedisCacheClient {
  set(key: string, value: string, expiryMode: 'EX', time: number): Promise<'OK' | null>;
}

/**
 * Computes hourly/daily branch analytics rollups from PG and caches snapshots in Redis.
 */
export async function processAnalyticsJob(
  pool: PgPoolLike,
  redis: RedisCacheClient | null,
  data: AnalyticsJobData = {},
  options: { now?: Date; logger?: Logger } = {},
): Promise<{ branchesProcessed: number; snapshots: BranchAnalyticsSnapshot[] }> {
  const now = options.now ?? new Date();

  const branchQuery = data.branchId
    ? await pool.query<{ id: string; organisation_id: string; timezone: string }>(
        `SELECT id, organisation_id, timezone
         FROM branches
         WHERE id = $1 AND deleted_at IS NULL AND status = 'active'`,
        [data.branchId],
      )
    : data.organisationId
      ? await pool.query<{ id: string; organisation_id: string; timezone: string }>(
          `SELECT id, organisation_id, timezone
           FROM branches
           WHERE organisation_id = $1 AND deleted_at IS NULL AND status = 'active'`,
          [data.organisationId],
        )
      : await pool.query<{ id: string; organisation_id: string; timezone: string }>(
          `SELECT id, organisation_id, timezone
           FROM branches
           WHERE deleted_at IS NULL AND status = 'active'`,
        );

  const snapshots: BranchAnalyticsSnapshot[] = [];

  for (const branch of branchQuery.rows) {
    const businessDate = data.businessDate ?? getLocalDateInTimezone(now, branch.timezone);

    const [policyRes, tokensRes, apptsRes, countersRes] = await Promise.all([
      pool.query<{ sla_target_wait_minutes: number }>(
        `SELECT sla_target_wait_minutes
         FROM queue_policies
         WHERE organisation_id = $1
           AND branch_id = $2
           AND service_id IS NULL
           AND active = true
         LIMIT 1`,
        [branch.organisation_id, branch.id],
      ),
      pool.query<{
        id: string;
        status: string;
        counter_id: string | null;
        created_at: Date;
        checked_in_at: Date | null;
        called_at: Date | null;
        serving_at: Date | null;
        completed_at: Date | null;
      }>(
        `SELECT
           t.id,
           t.status,
           t.counter_id,
           t.created_at,
           t.checked_in_at,
           t.called_at,
           t.serving_at,
           t.completed_at
         FROM tokens t
         INNER JOIN queue_sessions qs ON qs.id = t.queue_session_id
         WHERE t.organisation_id = $1
           AND t.branch_id = $2
           AND qs.business_date = $3::date`,
        [branch.organisation_id, branch.id, businessDate],
      ),
      pool.query<{ id: string; status: string; slot_start: Date }>(
        `SELECT id, status, slot_start
         FROM appointments
         WHERE organisation_id = $1
           AND branch_id = $2
           AND business_date = $3::date`,
        [branch.organisation_id, branch.id, businessDate],
      ),
      pool.query<{ id: string; name: string }>(
        `SELECT id, name
         FROM counters
         WHERE organisation_id = $1
           AND branch_id = $2
           AND deleted_at IS NULL
         ORDER BY counter_number ASC`,
        [branch.organisation_id, branch.id],
      ),
    ]);

    const slaTarget = policyRes.rows[0]?.sla_target_wait_minutes ?? 20;
    const mappedTokens: TokenAnalyticsInput[] = tokensRes.rows.map((r) => ({
      id: r.id,
      status: r.status,
      counterId: r.counter_id,
      createdAt: new Date(r.created_at),
      checkedInAt: r.checked_in_at ? new Date(r.checked_in_at) : null,
      calledAt: r.called_at ? new Date(r.called_at) : null,
      servingAt: r.serving_at ? new Date(r.serving_at) : null,
      completedAt: r.completed_at ? new Date(r.completed_at) : null,
    }));
    const mappedAppts: AppointmentAnalyticsInput[] = apptsRes.rows.map((r) => ({
      id: r.id,
      status: r.status,
      slotStart: new Date(r.slot_start),
    }));

    const waitTimes = aggregateWaitTimeMetrics({
      branchId: branch.id,
      from: businessDate,
      to: businessDate,
      tokens: mappedTokens,
      slaTargetWaitMinutes: slaTarget,
      timeZone: branch.timezone,
    });

    const noShows = aggregateNoShowMetrics({
      branchId: branch.id,
      from: businessDate,
      to: businessDate,
      appointments: mappedAppts,
      tokens: mappedTokens,
      counters: countersRes.rows,
    });

    const snapshot: BranchAnalyticsSnapshot = {
      organisationId: branch.organisation_id,
      branchId: branch.id,
      businessDate,
      computedAt: now.toISOString(),
      waitTimes,
      noShows,
    };
    snapshots.push(snapshot);

    if (redis) {
      const cacheKey = `queueos:analytics:${branch.organisation_id}:${branch.id}:${businessDate}`;
      await redis.set(cacheKey, JSON.stringify(snapshot), 'EX', ANALYTICS_CACHE_TTL_SECONDS);
    }
  }

  options.logger?.debug({ branchesProcessed: snapshots.length }, 'Analytics rollup complete');
  return { branchesProcessed: snapshots.length, snapshots };
}
