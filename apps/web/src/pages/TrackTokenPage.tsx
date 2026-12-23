import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing, Clock, MapPin, Radio, Search, ShieldCheck, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AppShell, ErrorAlert, SkeletonCard, StatusBadge } from '../components/ui.js';
import { queueApi } from '../lib/api.js';
import { formatUtcTimestamp, formatWaitEstimate } from '../lib/format.js';
import { useQueueSse } from '../lib/sse.js';
import { extractPublicToken } from './JoinQueuePage.js';

export default function TrackTokenPage() {
  const { publicToken } = useParams<{ publicToken?: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [lookupInput, setLookupInput] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const prevStatusRef = useRef<string | null>(null);
  const prevAheadRef = useRef<number | null>(null);

  const statusQuery = useQuery({
    queryKey: ['public-token-status', publicToken],
    queryFn: () => queueApi.getPublicTokenStatus(publicToken!),
    enabled: Boolean(publicToken),
    retry: 1,
  });

  const streamUrl = statusQuery.data?.queueSessionId
    ? `/api/v1/public/queues/${encodeURIComponent(statusQuery.data.queueSessionId)}/stream`
    : null;

  const { connectionState, lastEventId, lastUpdatedAt } = useQueueSse({
    streamUrl,
    enabled: Boolean(streamUrl),
    onEvent: () => {
      void qc.invalidateQueries({ queryKey: ['public-token-status', publicToken] });
    },
    onPollFallback: () => {
      void statusQuery.refetch();
    },
    pollIntervalMs: 10_000,
  });

  useEffect(() => {
    const data = statusQuery.data;
    if (!data) return;

    if (data.status === 'called' && prevStatusRef.current !== 'called') {
      setAnnouncement(
        `Token ${data.displayCode} is now called${data.counterName ? ` at ${data.counterName}` : ''}.`,
      );
    } else if (
      prevAheadRef.current !== null &&
      prevAheadRef.current !== data.positionAhead
    ) {
      setAnnouncement(`Queue position updated: ${data.positionAhead} ahead of you.`);
    }

    prevStatusRef.current = data.status;
    prevAheadRef.current = data.positionAhead;
  }, [statusQuery.data]);

  const handleLookup = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = extractPublicToken(lookupInput);
    if (cleaned) {
      navigate(`/track/${encodeURIComponent(cleaned)}`);
    }
  };

  if (!publicToken) {
    return (
      <AppShell
        title="Track Queue Status"
        subtitle="Enter your opaque tracking token or paste your QueueOS tracking link. Zero personal data is displayed."
      >
        <section className="mx-auto max-w-lg rounded-2xl border border-[#E0F0F8] bg-white p-6 shadow-md">
          <div className="flex items-center gap-2 text-[#0369A1]">
            <ShieldCheck className="h-5 w-5" aria-hidden="true" />
            <h2 className="font-heading text-base font-bold text-[#0F172A]">
              Zero-PII Public Tracker
            </h2>
          </div>
          <form onSubmit={handleLookup} className="mt-4 space-y-3">
            <label htmlFor="track-lookup" className="block text-sm font-semibold text-[#0F172A]">
              Tracking Token or URL
            </label>
            <input
              id="track-lookup"
              type="text"
              required
              value={lookupInput}
              onChange={(e) => setLookupInput(e.target.value)}
              placeholder="Paste /track/... token"
              className="min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 font-heading text-sm text-[#0F172A]"
            />
            <button
              type="submit"
              className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90"
            >
              <Search className="h-4 w-4" aria-hidden="true" />
              <span>Track Live Position</span>
            </button>
          </form>
        </section>
      </AppShell>
    );
  }

  const data = statusQuery.data;
  const estimate = data
    ? formatWaitEstimate(data.estimatedWaitMinutes, data.activeCounters, data.estimateReason)
    : null;

  return (
    <AppShell
      title="Live Queue Tracker"
      subtitle="Real-time updates with zero personal data exposed."
      actions={
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-heading text-xs font-semibold ${
              connectionState === 'connected'
                ? 'border-[#059669]/40 bg-[#ECFDF5] text-[#065F46]'
                : connectionState === 'reconnecting'
                  ? 'border-[#D97706]/50 bg-[#FEF3C7] text-[#78350F]'
                  : 'border-[#E0F0F8] bg-white text-[#475569]'
            }`}
          >
            <Radio className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {connectionState === 'connected'
                ? 'Live SSE'
                : connectionState === 'reconnecting'
                  ? `Reconnecting — last update ${formatUtcTimestamp(lastUpdatedAt ?? data?.updatedAt)}`
                  : 'Polling every 10s'}
            </span>
          </span>
          <Link
            to="/join"
            className="inline-flex min-h-10 items-center rounded-lg border border-[#E0F0F8] bg-white px-3.5 py-1.5 text-xs font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
          >
            Join Another Queue
          </Link>
        </div>
      }
    >
      <div
        role="status"
        aria-live={data?.status === 'called' ? 'assertive' : 'polite'}
        className="sr-only"
      >
        {announcement}
      </div>

      {statusQuery.isLoading ? (
        <div className="mx-auto max-w-2xl">
          <SkeletonCard lines={5} />
        </div>
      ) : statusQuery.isError ? (
        <div className="mx-auto max-w-2xl space-y-4">
          <ErrorAlert error={statusQuery.error} onRetry={() => void statusQuery.refetch()} />
          <div className="rounded-xl border border-[#E0F0F8] bg-white p-5 text-sm text-[#475569]">
            Tokens expire after your visit closes or if the opaque link is invalid.{' '}
            <Link to="/track" className="font-semibold text-[#0369A1] underline">
              Try another tracking code
            </Link>
            .
          </div>
        </div>
      ) : data && estimate ? (
        <article
          className={`mx-auto max-w-2xl rounded-2xl border bg-white p-6 shadow-md sm:p-8 ${
            data.status === 'called'
              ? 'qo-call-highlight border-[#059669]'
              : 'border-[#E0F0F8]'
          }`}
        >
          <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[#E0F0F8] pb-5">
            <div>
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-[#475569]">
                <MapPin className="h-3.5 w-3.5 text-[#0369A1]" aria-hidden="true" />
                <span>
                  {data.branchName} · {data.serviceName}
                </span>
              </div>
              <div className="mt-2 font-heading text-5xl font-bold tracking-tight tabular-nums text-[#0F172A] sm:text-6xl">
                {data.displayCode}
              </div>
            </div>
            <StatusBadge kind="token" status={data.status} className="px-3.5 py-1 text-sm" />
          </div>

          {data.status === 'called' && (
            <div className="mt-5 flex items-center gap-3 rounded-xl border border-[#059669] bg-[#ECFDF5] p-4 text-[#064E3B]">
              <BellRing className="h-6 w-6 shrink-0 text-[#059669]" aria-hidden="true" />
              <div>
                <div className="font-heading text-base font-bold">
                  Your number is called!
                </div>
                <div className="text-sm">
                  Please proceed to{' '}
                  <strong className="font-heading">
                    {data.counterName ?? 'the assigned counter'}
                  </strong>
                  .
                </div>
              </div>
            </div>
          )}

          <dl className="mt-6 grid gap-4 sm:grid-cols-3">
            <div className="rounded-xl border border-[#E0F0F8] bg-[#EFF7FB] p-4">
              <dt className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-[#475569]">
                <Users className="h-3.5 w-3.5 text-[#0369A1]" aria-hidden="true" />
                <span>Ahead in Queue</span>
              </dt>
              <dd className="mt-1.5 font-heading text-3xl font-bold tabular-nums text-[#0F172A]">
                {data.positionAhead}
              </dd>
            </div>

            <div className="rounded-xl border border-[#E0F0F8] bg-[#EFF7FB] p-4">
              <dt className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-[#475569]">
                <Clock className="h-3.5 w-3.5 text-[#0369A1]" aria-hidden="true" />
                <span>Wait Time (Estimate)</span>
              </dt>
              <dd className="mt-1.5 font-heading text-xl font-bold text-[#0F172A]">
                {estimate.text}
              </dd>
              <dd className="mt-0.5 text-[11px] text-[#475569]">{estimate.sublabel}</dd>
            </div>

            <div className="rounded-xl border border-[#E0F0F8] bg-[#EFF7FB] p-4">
              <dt className="text-xs font-semibold uppercase tracking-wide text-[#475569]">
                Assigned Counter
              </dt>
              <dd className="mt-1.5 font-heading text-xl font-bold text-[#0F172A]">
                {data.counterName ?? 'Pending'}
              </dd>
              <dd className="mt-0.5 text-[11px] tabular-nums text-[#475569]">
                {data.activeCounters} active counter{data.activeCounters === 1 ? '' : 's'}
              </dd>
            </div>
          </dl>

          <footer className="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-[#E0F0F8] pt-4 text-xs text-[#475569]">
            <span className="flex items-center gap-1.5">
              <ShieldCheck className="h-4 w-4 text-[#059669]" aria-hidden="true" />
              <span>Zero-PII public view · Last event: {lastEventId ?? data.lastEventId}</span>
            </span>
            <span className="font-heading tabular-nums">
              Updated {formatUtcTimestamp(lastUpdatedAt ?? data.updatedAt)}
            </span>
          </footer>
        </article>
      ) : null}
    </AppShell>
  );
}
