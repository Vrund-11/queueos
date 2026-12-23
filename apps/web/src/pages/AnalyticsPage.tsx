import { useQuery } from '@tanstack/react-query';
import { BarChart3, CheckCircle2, Clock, UserX } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { AppShell, EmptyState, ErrorAlert, SkeletonCard } from '../components/ui.js';
import { queueApi } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { todayIsoDate } from '../lib/format.js';

function formatRatePercent(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return `${Math.round(val * 100)}%`;
}

function formatMinutes(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return `${val.toFixed(1)} min`;
}

export default function AnalyticsPage() {
  const { branchId: routeBranchId } = useParams<{ branchId?: string }>();
  const { user, activeMembership, isBootstrapping } = useAuth();

  const [selectedBranchId, setSelectedBranchId] = useState(
    routeBranchId ?? activeMembership?.branchId ?? '',
  );
  const [fromDate, setFromDate] = useState(() => todayIsoDate());
  const [toDate, setToDate] = useState(() => todayIsoDate());
  const datesTouchedRef = useRef(false);

  const branchesQuery = useQuery({
    queryKey: ['staff-branches'],
    queryFn: () => queueApi.listBranches(),
    enabled: Boolean(user),
  });

  useEffect(() => {
    if (!selectedBranchId && branchesQuery.data && branchesQuery.data.length > 0) {
      setSelectedBranchId(activeMembership?.branchId ?? branchesQuery.data[0]!.id);
    }
  }, [branchesQuery.data, selectedBranchId, activeMembership?.branchId]);

  const selectedBranch = useMemo(
    () => branchesQuery.data?.find((b) => b.id === selectedBranchId) ?? null,
    [branchesQuery.data, selectedBranchId],
  );

  useEffect(() => {
    if (selectedBranch && !datesTouchedRef.current) {
      const branchToday = todayIsoDate(selectedBranch.timezone);
      setFromDate(branchToday);
      setToDate(branchToday);
    }
  }, [selectedBranch]);

  const waitQuery = useQuery({
    queryKey: ['analytics-wait', selectedBranchId, fromDate, toDate],
    queryFn: () => queueApi.getWaitTimeAnalytics(selectedBranchId, fromDate, toDate),
    enabled: Boolean(user && selectedBranchId && fromDate && toDate),
  });

  const noShowQuery = useQuery({
    queryKey: ['analytics-noshow', selectedBranchId, fromDate, toDate],
    queryFn: () => queueApi.getNoShowAnalytics(selectedBranchId, fromDate, toDate),
    enabled: Boolean(user && selectedBranchId && fromDate && toDate),
  });

  if (!isBootstrapping && !user) {
    return (
      <AppShell title="Queue Analytics">
        <EmptyState
          title="Manager authentication required"
          description="Sign in as a branch manager or organisation admin to inspect wait times, SLA compliance, and counter throughput."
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

  return (
    <AppShell
      title="Branch & Queue Analytics"
      subtitle="Wait-time trends, SLA compliance, no-show rate, and counter throughput."
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Analytics branch"
            value={selectedBranchId}
            onChange={(e) => setSelectedBranchId(e.target.value)}
            className="min-h-11 rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 text-sm font-medium text-[#0F172A]"
          >
            {(branchesQuery.data ?? []).map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>

          <input
            aria-label="From date"
            type="date"
            value={fromDate}
            onChange={(e) => {
              datesTouchedRef.current = true;
              setFromDate(e.target.value);
            }}
            className="min-h-11 rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 font-heading text-sm tabular-nums"
          />

          <input
            aria-label="To date"
            type="date"
            value={toDate}
            onChange={(e) => {
              datesTouchedRef.current = true;
              setToDate(e.target.value);
            }}
            className="min-h-11 rounded-lg border border-[#CBD5E1] bg-white px-3 py-2 font-heading text-sm tabular-nums"
          />
        </div>
      }
    >
      {(waitQuery.isError || noShowQuery.isError) && (
        <ErrorAlert
          error={waitQuery.error ?? noShowQuery.error}
          onRetry={() => {
            void waitQuery.refetch();
            void noShowQuery.refetch();
          }}
          className="mb-6"
        />
      )}

      {waitQuery.isLoading || noShowQuery.isLoading ? (
        <SkeletonCard lines={5} />
      ) : (
        <div className="space-y-6">
          {/* KPI Cards */}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <article className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs">
              <div className="flex items-center justify-between text-xs font-semibold text-[#475569]">
                <span>Avg Wait Time</span>
                <Clock className="h-4 w-4 text-[#0284C7]" aria-hidden="true" />
              </div>
              <div className="mt-2 font-heading text-2xl font-bold tabular-nums text-[#0F172A]">
                {formatMinutes(waitQuery.data?.averageWaitMinutes)}
              </div>
            </article>

            <article className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs">
              <div className="flex items-center justify-between text-xs font-semibold text-[#475569]">
                <span>Avg Service Time</span>
                <BarChart3 className="h-4 w-4 text-[#0284C7]" aria-hidden="true" />
              </div>
              <div className="mt-2 font-heading text-2xl font-bold tabular-nums text-[#0F172A]">
                {formatMinutes(waitQuery.data?.averageServiceMinutes)}
              </div>
            </article>

            <article className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs">
              <div className="flex items-center justify-between text-xs font-semibold text-[#475569]">
                <span>SLA Compliance</span>
                <CheckCircle2 className="h-4 w-4 text-[#059669]" aria-hidden="true" />
              </div>
              <div className="mt-2 font-heading text-2xl font-bold tabular-nums text-[#065F46]">
                {formatRatePercent(waitQuery.data?.slaComplianceRate)}
              </div>
            </article>

            <article className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs">
              <div className="flex items-center justify-between text-xs font-semibold text-[#475569]">
                <span>No-Show Rate</span>
                <UserX className="h-4 w-4 text-[#DC2626]" aria-hidden="true" />
              </div>
              <div className="mt-2 font-heading text-2xl font-bold tabular-nums text-[#0F172A]">
                {formatRatePercent(noShowQuery.data?.noShowRate)}
              </div>
            </article>

            <article className="rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs">
              <div className="flex items-center justify-between text-xs font-semibold text-[#475569]">
                <span>Slot Utilisation</span>
                <CheckCircle2 className="h-4 w-4 text-[#0284C7]" aria-hidden="true" />
              </div>
              <div className="mt-2 font-heading text-2xl font-bold tabular-nums text-[#0F172A]">
                {formatRatePercent(noShowQuery.data?.appointmentUtilisationRate)}
              </div>
            </article>
          </div>

          <div className="grid gap-6 lg:grid-cols-12">
            {/* Hourly Queue Bar Chart */}
            <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 shadow-xs lg:col-span-7">
              <h2 className="font-heading text-base font-bold text-[#0F172A]">
                Hourly Queue Volume &amp; Completions
              </h2>
              <div className="mt-4 h-72 w-full">
                {waitQuery.data?.hourly && waitQuery.data.hourly.length > 0 ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={waitQuery.data.hourly}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#E0F0F8" />
                      <XAxis dataKey="hour" tick={{ fontSize: 12, fill: '#475569' }} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 12, fill: '#475569' }} />
                      <Tooltip />
                      <Bar dataKey="waitingCount" name="Waiting" fill="#0284C7" radius={[4, 4, 0, 0]} />
                      <Bar dataKey="completedCount" name="Completed" fill="#059669" radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <div className="flex h-full items-center justify-center text-sm text-[#475569]">
                    No hourly data recorded in this date window.
                  </div>
                )}
              </div>
            </section>

            {/* Counter Throughput Table */}
            <section className="rounded-xl border border-[#E0F0F8] bg-white p-6 shadow-xs lg:col-span-5">
              <h2 className="font-heading text-base font-bold text-[#0F172A]">
                Served per Counter
              </h2>
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-[#E0F0F8] text-xs uppercase text-[#475569]">
                    <tr>
                      <th scope="col" className="pb-2 font-heading">
                        Counter
                      </th>
                      <th scope="col" className="pb-2 text-right font-heading">
                        Served
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E0F0F8]">
                    {(noShowQuery.data?.counterThroughput ?? []).length === 0 ? (
                      <tr>
                        <td colSpan={2} className="py-6 text-center text-[#475569]">
                          No counter completions recorded.
                        </td>
                      </tr>
                    ) : (
                      noShowQuery.data!.counterThroughput.map((row) => (
                        <tr key={row.counterId}>
                          <td className="py-2.5 font-medium text-[#0F172A]">{row.counterName}</td>
                          <td className="py-2.5 text-right font-heading font-bold tabular-nums text-[#0F172A]">
                            {row.servedCount}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </div>
      )}
    </AppShell>
  );
}
