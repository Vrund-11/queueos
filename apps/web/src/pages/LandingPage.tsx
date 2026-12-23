import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  Clock,
  MapPin,
  MonitorPlay,
  Radio,
  ShieldCheck,
  Ticket,
} from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ErrorAlert, SkeletonCard } from '../components/ui.js';
import { queueApi } from '../lib/api.js';

export default function LandingPage() {
  const navigate = useNavigate();
  const [tokenInput, setTokenInput] = useState('');

  const branchesQuery = useQuery({
    queryKey: ['public-branches'],
    queryFn: () => queueApi.listPublicBranches(),
    retry: 1,
  });

  const handleTrackSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = tokenInput.trim();
    if (!cleaned) return;
    const tokenPart = cleaned.includes('/track/')
      ? (cleaned.split('/track/').pop() ?? cleaned)
      : cleaned;
    navigate(`/track/${encodeURIComponent(tokenPart)}`);
  };

  return (
    <div className="min-h-screen bg-[#F0F9FF] text-[#0F172A]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-[#0F172A] focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-white"
      >
        Skip to content
      </a>

      <header className="border-b border-[#E0F0F8] bg-white/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-3.5 sm:px-6">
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

          <nav aria-label="Landing navigation" className="flex items-center gap-3">
            <Link
              to="/display"
              className="hidden items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium text-[#475569] hover:bg-[#EFF7FB] hover:text-[#0F172A] sm:inline-flex"
            >
              <MonitorPlay className="h-4 w-4 text-[#0284C7]" aria-hidden="true" />
              <span>Display Board</span>
            </Link>
            <Link
              to="/login"
              className="inline-flex min-h-10 items-center rounded-lg border-2 border-[#0284C7] px-3.5 py-1.5 text-sm font-semibold text-[#0F172A] transition-colors hover:bg-[#EFF7FB]"
            >
              Staff Sign In
            </Link>
          </nav>
        </div>
      </header>

      <main id="main-content">
        {/* Screen 1: Full-Viewport Hero */}
        <section className="mx-auto flex min-h-[calc(100vh-69px)] max-w-7xl flex-col justify-center px-4 py-10 sm:px-6 lg:py-14">
          <div className="grid items-center gap-10 lg:grid-cols-12 lg:gap-12">
            <div className="lg:col-span-6">
              <div className="inline-flex items-center gap-2 rounded-full border border-[#0284C7]/30 bg-white px-3 py-1 text-xs font-semibold text-[#0F172A]">
                <Radio className="h-3.5 w-3.5 text-[#059669]" aria-hidden="true" />
                <span>DST-Safe Scheduling · Zero-PII Live Queues</span>
              </div>

              <h1 className="mt-5 font-heading text-3xl font-bold tracking-tight text-[#0F172A] sm:text-5xl sm:leading-[1.12]">
                Precision queue &amp; appointment dispatch for multi-branch clinics.
              </h1>

              <p className="mt-4 max-w-xl text-base leading-relaxed text-[#475569] sm:text-lg">
                Book conflict-free slots across timezones, issue deterministic walk-in tokens, and
                stream live counter calls to waiting-room displays without exposing visitor data.
              </p>

              <div className="mt-7 flex flex-wrap items-center gap-3">
                <Link
                  to="/book"
                  className="inline-flex min-h-12 items-center gap-2 rounded-lg bg-[#059669] px-6 py-3 text-base font-semibold text-black shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:opacity-90"
                >
                  <span>Book an appointment</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
                <Link
                  to="/join"
                  className="inline-flex min-h-12 items-center gap-2 rounded-lg border-2 border-[#0284C7] bg-white px-5 py-3 text-base font-semibold text-[#0F172A] transition-colors hover:bg-[#EFF7FB]"
                >
                  <span>Walk-In / Check-In</span>
                </Link>
              </div>

              <form
                onSubmit={handleTrackSubmit}
                className="mt-6 flex max-w-md flex-col gap-2 sm:flex-row"
              >
                <label htmlFor="hero-track-token" className="sr-only">
                  Public tracking token
                </label>
                <input
                  id="hero-track-token"
                  type="text"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  placeholder="Enter public token link or code to track"
                  className="min-h-11 flex-1 rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 text-sm text-[#0F172A] placeholder:text-[#64748B]"
                />
                <button
                  type="submit"
                  className="inline-flex min-h-11 items-center justify-center rounded-lg border-2 border-[#0284C7] bg-white px-4 py-2 text-sm font-semibold text-[#0F172A] hover:bg-[#EFF7FB]"
                >
                  Track Token
                </button>
              </form>
            </div>

            {/* Live-style Waiting-Room & Slot-Booking Preview Card */}
            <div className="lg:col-span-6">
              <div className="rounded-2xl border border-[#E0F0F8] bg-white p-5 shadow-lg sm:p-6">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E0F0F8] pb-3.5">
                  <div>
                    <div className="font-heading text-xs font-semibold uppercase tracking-wider text-[#0284C7]">
                      Live Waiting-Room &amp; Slot Preview
                    </div>
                    <div className="mt-0.5 text-sm font-semibold text-[#0F172A]">
                      North Clinic · America/New_York
                    </div>
                  </div>
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#059669]/40 bg-[#ECFDF5] px-2.5 py-1 font-heading text-xs font-semibold text-[#065F46]">
                    <span className="h-2 w-2 rounded-full bg-[#059669]" aria-hidden="true" />
                    SSE Live
                  </span>
                </div>

                <div className="mt-4 grid gap-3 sm:grid-cols-2">
                  <div className="rounded-xl bg-[#0F172A] p-4 text-white">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-[#38BDF8]">
                      Now Calling
                    </div>
                    <div className="mt-1.5 flex items-baseline justify-between">
                      <span className="font-heading text-3xl font-bold tabular-nums text-white">
                        A-014
                      </span>
                      <span className="font-heading text-sm font-semibold text-[#34D399]">
                        Counter 1
                      </span>
                    </div>
                    <div className="mt-2 font-heading text-[11px] text-slate-300">
                      appointment_priority_then_fifo · Rule v1
                    </div>
                  </div>

                  <div className="rounded-xl border border-[#E0F0F8] bg-[#EFF7FB] p-4">
                    <div className="flex items-center justify-between text-xs font-semibold text-[#475569]">
                      <span>Estimated Wait</span>
                      <span className="rounded bg-white px-1.5 py-0.5 font-heading text-[10px] text-[#0F172A]">
                        Estimate
                      </span>
                    </div>
                    <div className="mt-1.5 font-heading text-2xl font-bold tabular-nums text-[#0F172A]">
                      ~10 min
                    </div>
                    <div className="mt-2 text-xs text-[#475569]">
                      <span className="tabular-nums font-semibold text-[#0F172A]">2</span> open
                      counters · <span className="tabular-nums font-semibold text-[#0F172A]">3</span>{' '}
                      ahead
                    </div>
                  </div>
                </div>

                <div className="mt-4 rounded-xl border border-[#E0F0F8] bg-[#F8FAFC] p-4">
                  <div className="flex items-center justify-between text-xs font-semibold text-[#475569]">
                    <span>DST-Safe Slot Grid · General Intake</span>
                    <span className="font-heading text-[11px] text-[#0284C7]">UTC-04:00</span>
                  </div>
                  <div className="mt-3 grid grid-cols-3 gap-2">
                    <div className="rounded-lg border border-[#059669] bg-[#ECFDF5] px-2.5 py-2 text-center">
                      <div className="font-heading text-sm font-bold tabular-nums text-[#0F172A]">
                        09:30
                      </div>
                      <div className="text-[11px] font-medium text-[#065F46]">2 left</div>
                    </div>
                    <div className="rounded-lg border border-[#E0F0F8] bg-white px-2.5 py-2 text-center">
                      <div className="font-heading text-sm font-bold tabular-nums text-[#0F172A]">
                        10:00
                      </div>
                      <div className="text-[11px] font-medium text-[#475569]">1 left</div>
                    </div>
                    <div className="rounded-lg border border-[#E2E8F0] bg-[#F1F5F9] px-2.5 py-2 text-center opacity-70">
                      <div className="font-heading text-sm font-bold tabular-nums text-[#64748B]">
                        10:30
                      </div>
                      <div className="text-[11px] font-medium text-[#64748B]">Full</div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Screen 2: 3-Step Flow */}
        <section className="border-t border-[#E0F0F8] bg-white py-14 sm:py-16">
          <div className="mx-auto max-w-7xl px-4 sm:px-6">
            <h2 className="font-heading text-2xl font-bold text-[#0F172A] sm:text-3xl">
              Three deterministic stages from arrival to completion
            </h2>
            <div className="mt-8 grid gap-6 md:grid-cols-3">
              <div className="rounded-xl border border-[#E0F0F8] bg-[#F0F9FF] p-6">
                <div className="inline-flex h-10 w-10 items-center justify-center rounded-lg bg-[#0284C7] text-black">
                  <CalendarClock className="h-5 w-5" aria-hidden="true" />
                </div>
                <h3 className="mt-4 font-heading text-lg font-bold text-[#0F172A]">
                  1. Book or Walk-In
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-[#475569]">
                  Lock DST-aware appointment slots with capacity protection or issue idempotent
                  walk-in tokens at reception.
                </p>
                <Link
                  to="/book"
                  className="mt-4 inline-flex items-center gap-1.5 text-sm font-semibold text-[#0284C7] hover:underline"
                >
                  <span>Open booking wizard</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
              </div>

              <div className="rounded-xl border border-[#E0F0F8] bg-[#F0F9FF] p-6">
                <div className="inline-flex h-10 w-10 items-center justify-center rounded-lg bg-[#0F172A] text-white">
                  <Ticket className="h-5 w-5" aria-hidden="true" />
                </div>
                <h3 className="mt-4 font-heading text-lg font-bold text-[#0F172A]">
                  2. Call-Next Engine
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-[#475569]">
                  Agents dispatch tokens via deadlock-safe SKIP LOCKED selection with auditable
                  rule-version explanations.
                </p>
                <Link
                  to="/counter"
                  className="mt-4 inline-flex items-center gap-1.5 text-sm font-semibold text-[#0284C7] hover:underline"
                >
                  <span>View counter deck</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
              </div>

              <div className="rounded-xl border border-[#E0F0F8] bg-[#F0F9FF] p-6">
                <div className="inline-flex h-10 w-10 items-center justify-center rounded-lg bg-[#059669] text-black">
                  <ShieldCheck className="h-5 w-5" aria-hidden="true" />
                </div>
                <h3 className="mt-4 font-heading text-lg font-bold text-[#0F172A]">
                  3. Live Display &amp; Tracker
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-[#475569]">
                  Visitors follow opaque status URLs and high-contrast kiosk boards over SSE with
                  Last-Event-ID replay and zero PII.
                </p>
                <Link
                  to="/display"
                  className="mt-4 inline-flex items-center gap-1.5 text-sm font-semibold text-[#0284C7] hover:underline"
                >
                  <span>Launch display board</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </Link>
              </div>
            </div>
          </div>
        </section>

        {/* Screen 3: Public Branch Directory */}
        <section className="mx-auto max-w-7xl px-4 py-14 sm:px-6">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <h2 className="font-heading text-2xl font-bold text-[#0F172A]">
                Active Branches
              </h2>
              <p className="mt-1 text-sm text-[#475569]">
                Select a branch to book an appointment or open its waiting-room board.
              </p>
            </div>
            <Link
              to="/book"
              className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90"
            >
              <span>Schedule Visit</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </div>

          <div className="mt-6">
            {branchesQuery.isLoading ? (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <SkeletonCard lines={3} />
                <SkeletonCard lines={3} />
                <SkeletonCard lines={3} />
              </div>
            ) : branchesQuery.isError ? (
              <ErrorAlert
                error={branchesQuery.error}
                onRetry={() => void branchesQuery.refetch()}
              />
            ) : branchesQuery.data && branchesQuery.data.length > 0 ? (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {branchesQuery.data.map((branch) => (
                  <article
                    key={branch.id}
                    className="flex flex-col justify-between rounded-xl border border-[#E0F0F8] bg-white p-5 shadow-xs transition-all duration-200 hover:-translate-y-0.5 hover:shadow-md"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="font-heading text-base font-bold text-[#0F172A]">
                          {branch.name}
                        </h3>
                        <span className="inline-flex items-center gap-1 rounded-full bg-[#ECFDF5] px-2 py-0.5 text-xs font-semibold text-[#065F46]">
                          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                          <span>Active</span>
                        </span>
                      </div>
                      {branch.organisationName && (
                        <p className="mt-1 text-xs font-medium text-[#0284C7]">
                          {branch.organisationName}
                        </p>
                      )}
                      {branch.address && (
                        <p className="mt-2 flex items-center gap-1.5 text-xs text-[#475569]">
                          <MapPin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span>{branch.address}</span>
                        </p>
                      )}
                      <p className="mt-1.5 flex items-center gap-1.5 font-heading text-xs text-[#475569]">
                        <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>{branch.timezone}</span>
                      </p>
                    </div>

                    <div className="mt-5 flex items-center gap-2">
                      <Link
                        to={`/book/${branch.id}`}
                        className="inline-flex min-h-10 flex-1 items-center justify-center rounded-lg bg-[#059669] px-3 py-2 text-xs font-semibold text-black hover:opacity-90"
                      >
                        Book Slot
                      </Link>
                      <Link
                        to={`/display/${branch.id}`}
                        className="inline-flex min-h-10 items-center justify-center rounded-lg border border-[#E0F0F8] bg-[#EFF7FB] px-3 py-2 text-xs font-semibold text-[#0F172A] hover:bg-[#E0F2FE]"
                      >
                        TV Board
                      </Link>
                    </div>
                  </article>
                ))}
              </div>
            ) : (
              <div className="rounded-xl border border-[#E0F0F8] bg-white p-6 text-sm text-[#475569]">
                No public branches returned yet. Ensure the API server is running and seeded, then
                refresh or go straight to <Link to="/book" className="font-semibold text-[#0284C7] underline">Book</Link>.
              </div>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
