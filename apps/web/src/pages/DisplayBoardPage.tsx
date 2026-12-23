import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MonitorPlay, Radio, Volume2, VolumeX } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ErrorAlert, SkeletonCard } from '../components/ui.js';
import { queueApi } from '../lib/api.js';
import { playCallChime, unlockAudioContext } from '../lib/chime.js';
import { formatUtcTimestamp, formatWaitEstimate } from '../lib/format.js';
import { useQueueSse } from '../lib/sse.js';

export default function DisplayBoardPage() {
  const { branchId: routeBranchId } = useParams<{ branchId?: string }>();
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [selectedBranchId, setSelectedBranchId] = useState(routeBranchId ?? '');
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [muted, setMuted] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const prevCallingCodesRef = useRef<string>('');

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

  const boardQuery = useQuery({
    queryKey: ['public-display-board', selectedBranchId],
    queryFn: () => queueApi.getDisplayBoard(selectedBranchId),
    enabled: Boolean(selectedBranchId),
    refetchInterval: 10_000,
  });

  const streamUrls = useMemo(
    () =>
      (boardQuery.data?.queueSessionIds ?? []).map(
        (id) => `/api/v1/public/queues/${encodeURIComponent(id)}/stream`,
      ),
    [boardQuery.data?.queueSessionIds],
  );

  const { connectionState, lastUpdatedAt } = useQueueSse({
    streamUrls,
    enabled: streamUrls.length > 0,
    onEvent: (frame) => {
      if (frame.eventType === 'queue.token_called' && audioUnlocked && !muted) {
        void playCallChime();
      }
      void qc.invalidateQueries({ queryKey: ['public-display-board', selectedBranchId] });
    },
    onPollFallback: () => {
      void boardQuery.refetch();
    },
    pollIntervalMs: 10_000,
  });

  useEffect(() => {
    const calling = boardQuery.data?.nowCalling ?? [];
    const signature = calling.map((c) => `${c.displayCode}@${c.counterName}`).join('|');
    if (signature && signature !== prevCallingCodesRef.current) {
      if (prevCallingCodesRef.current !== '' && audioUnlocked && !muted) {
        void playCallChime();
      }
      const first = calling[0];
      if (first) {
        setAnnouncement(`Now calling ${first.displayCode} at ${first.counterName}`);
      }
    }
    prevCallingCodesRef.current = signature;
  }, [boardQuery.data?.nowCalling, audioUnlocked, muted]);

  const handleEnableAudio = async () => {
    const ok = await unlockAudioContext();
    setAudioUnlocked(ok);
    if (ok && !muted) {
      await playCallChime();
    }
  };

  const board = boardQuery.data;

  return (
    <div className="min-h-screen bg-[#020617] text-white">
      <div role="status" aria-live="assertive" className="sr-only">
        {announcement}
      </div>

      <header className="border-b border-slate-800 bg-[#0F172A] px-4 py-4 sm:px-8">
        <div className="mx-auto flex max-w-[1800px] flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <Link
              to="/"
              className="flex items-center gap-2 font-heading text-xl font-bold text-white"
            >
              <MonitorPlay className="h-6 w-6 text-[#38BDF8]" aria-hidden="true" />
              <span>QueueOS Display</span>
            </Link>

            <label className="flex items-center gap-2">
              <span className="sr-only">Select display branch</span>
              <select
                aria-label="Select display branch"
                value={selectedBranchId}
                onChange={(e) => {
                  const id = e.target.value;
                  setSelectedBranchId(id);
                  if (id) navigate(`/display/${id}`, { replace: true });
                }}
                className="min-h-11 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm font-semibold text-white"
              >
                {(branchesQuery.data ?? []).map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {!audioUnlocked ? (
              <button
                type="button"
                onClick={() => void handleEnableAudio()}
                className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90"
              >
                <Volume2 className="h-4 w-4" aria-hidden="true" />
                <span>Enable audio chime</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setMuted((m) => !m)}
                aria-pressed={muted}
                className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
              >
                {muted ? (
                  <>
                    <VolumeX className="h-4 w-4 text-amber-400" aria-hidden="true" />
                    <span>Chime muted</span>
                  </>
                ) : (
                  <>
                    <Volume2 className="h-4 w-4 text-[#34D399]" aria-hidden="true" />
                    <span>Chime active</span>
                  </>
                )}
              </button>
            )}

            <span
              className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 font-heading text-xs font-semibold ${
                connectionState === 'connected'
                  ? 'border-emerald-500/50 bg-emerald-950 text-emerald-200'
                  : 'border-amber-500/50 bg-amber-950 text-amber-200'
              }`}
            >
              <Radio className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {connectionState === 'connected'
                  ? 'LIVE'
                  : streamUrls.length === 0 && board
                    ? `READY · ${formatUtcTimestamp(board.updatedAt)}`
                    : `SYNC ${formatUtcTimestamp(lastUpdatedAt ?? board?.updatedAt)}`}
              </span>
            </span>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1800px] px-4 py-6 sm:px-8 sm:py-8">
        {boardQuery.isLoading ? (
          <SkeletonCard lines={6} />
        ) : boardQuery.isError ? (
          <ErrorAlert error={boardQuery.error} onRetry={() => void boardQuery.refetch()} />
        ) : board ? (
          <div className="grid gap-6 lg:grid-cols-12">
            {/* Left 60%: Now Calling & Serving */}
            <section className="space-y-6 lg:col-span-7">
              <div className="rounded-2xl border border-slate-800 bg-[#0F172A] p-6">
                <div className="flex items-center justify-between border-b border-slate-800 pb-4">
                  <h1 className="font-heading text-2xl font-bold tracking-wide text-[#38BDF8] sm:text-3xl">
                    NOW CALLING
                  </h1>
                  <span className="font-heading text-sm text-slate-300">
                    {board.branchName} · Zero-PII
                  </span>
                </div>

                {board.nowCalling.length === 0 ? (
                  <p className="py-10 text-center font-heading text-lg text-slate-400">
                    No tokens currently being called
                  </p>
                ) : (
                  <div className="mt-5 grid gap-4 sm:grid-cols-2">
                    {board.nowCalling.map((item) => (
                      <div
                        key={`${item.displayCode}-${item.counterName}`}
                        className="qo-call-highlight rounded-2xl border-2 border-[#059669] bg-[#020617] p-5"
                      >
                        <div className="font-heading text-5xl font-bold tabular-nums text-white sm:text-6xl">
                          {item.displayCode}
                        </div>
                        <div className="mt-3 flex items-center justify-between text-base">
                          <span className="font-heading font-bold text-[#34D399]">
                            {item.counterName}
                          </span>
                          <span className="text-slate-300">{item.serviceName}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-2xl border border-slate-800 bg-[#0F172A] p-6">
                <h2 className="font-heading text-lg font-bold tracking-wide text-slate-200">
                  CURRENTLY SERVING
                </h2>
                {board.nowServing.length === 0 ? (
                  <p className="mt-4 text-sm text-slate-400">No counters currently serving.</p>
                ) : (
                  <div className="mt-4 overflow-x-auto">
                    <table className="w-full text-left">
                      <thead>
                        <tr className="border-b border-slate-800 text-xs uppercase tracking-wider text-slate-400">
                          <th scope="col" className="pb-2 font-heading">
                            Token
                          </th>
                          <th scope="col" className="pb-2 font-heading">
                            Counter
                          </th>
                          <th scope="col" className="pb-2 font-heading">
                            Service
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/80">
                        {board.nowServing.map((item) => (
                          <tr key={`${item.displayCode}-${item.counterName}`}>
                            <td className="py-3 font-heading text-2xl font-bold tabular-nums text-white">
                              {item.displayCode}
                            </td>
                            <td className="py-3 font-heading text-lg font-semibold text-[#38BDF8]">
                              {item.counterName}
                            </td>
                            <td className="py-3 text-base text-slate-300">{item.serviceName}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </section>

            {/* Right 40%: UP NEXT & Service Queue Summaries */}
            <section className="rounded-2xl border border-slate-800 bg-[#0F172A] p-6 lg:col-span-5">
              <h2 className="border-b border-slate-800 pb-4 font-heading text-2xl font-bold tracking-wide text-white">
                UP NEXT
              </h2>

              <div className="mt-5 space-y-4">
                {board.services.map((svc) => {
                  const est = formatWaitEstimate(svc.estimatedWaitMinutes, svc.activeCounters);
                  const upNext = svc.upNext ?? [];
                  return (
                    <div
                      key={svc.serviceId}
                      className="rounded-xl border border-slate-800 bg-[#020617] p-5"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="font-heading text-xl font-bold text-white">
                            {svc.serviceName}
                          </div>
                          <div className="mt-1 text-sm text-slate-300">
                            <span className="font-heading font-bold tabular-nums text-[#38BDF8]">
                              {svc.activeCounters}
                            </span>{' '}
                            open counter{svc.activeCounters === 1 ? '' : 's'}
                          </div>
                        </div>
                        <div className="text-right">
                          <div className="text-xs uppercase tracking-wide text-slate-400">
                            Waiting
                          </div>
                          <div className="font-heading text-3xl font-bold tabular-nums text-white">
                            {svc.waitingCount}
                          </div>
                        </div>
                      </div>

                      {upNext.length > 0 && (
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                            Next:
                          </span>
                          {upNext.map((code) => (
                            <span
                              key={code}
                              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 font-heading text-sm font-bold tabular-nums text-white"
                            >
                              {code}
                            </span>
                          ))}
                        </div>
                      )}

                      <div className="mt-4 flex items-center justify-between border-t border-slate-800 pt-3">
                        <span className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                          Wait Estimate
                        </span>
                        <span
                          className={`font-heading text-base font-bold ${
                            est.isPaused ? 'text-amber-300' : 'text-[#34D399]'
                          }`}
                        >
                          {est.text}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          </div>
        ) : null}
      </main>
    </div>
  );
}
