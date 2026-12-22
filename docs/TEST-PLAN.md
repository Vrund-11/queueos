# QueueOS — Test Plan

**Runners:** Vitest (unit + integration), Supertest / Fastify `.inject()` (HTTP), Playwright + `@axe-core/playwright` (E2E + WCAG AA), k6 (load).
**Status:** Planned — **zero tests exist or have been executed yet**.

## 1. Unit Tests (`packages/contracts`, domain services)

| Suite | Scenarios | Expected Outcome |
|---|---|---|
| Token state machine | Every pair in `10 x 10` status matrix (`booked`, `checked_in`, `waiting`, `called`, `serving`, `completed`, `no_show`, `cancelled`, `transferred`, `abandoned`) | Only permitted transitions pass; all others throw `INVALID_TRANSITION`; terminal states reject everything |
| Appointment state machine | Every pair in `7 x 7` status matrix | Only documented transitions pass |
| DST slot generation | `America/New_York` spring-forward (`2026-03-08`), fall-back (`2026-11-01`) in both `first_occurrence_only` and `exclude_ambiguous`; `Europe/London`; `Asia/Kolkata` (no DST); UTC midnight boundary | Nonexistent slots omitted (no silent shift); fall-back duration remains `slot_duration_minutes`; unique UTC start instants; `slotUtcOffset` accurate |
| Schedule exclusions | Closed weekday, full-day holiday, partial-day holiday, multiple break periods, past-slot filtering | Excluded slots never emitted |
| Priority & FIFO selection | `fifo`, `appointment_priority`, `weighted_priority` aging cap (`+25`), accessibility boost, staff override, `preferred_counter_id`, tie-break `created_at ASC, id ASC` | Deterministic winner + exact explanation JSON (`reason`, `ruleVersion`, `factors`) |
| Wait-time estimate | Normal queues, `called`/`serving` (`0`), `active_counters = 0` | Returns integer `ceil(...)` with `isEstimate: true`; zero active counters returns `null` + `reason: "no_active_counters"` (never `NaN`/`Infinity`) |
| Opaque token crypto | `public_status_token` generation & HMAC-SHA256 hashing | `>= 192 bits` entropy, URL-safe base64url, deterministic keyed hash |
| Config validation | `NODE_ENV=production` with `dev-only` secret | Throws startup validation error |

## 2. Integration Tests (Real Docker PostgreSQL 16 + Redis 7)

| Suite | Scenarios | Expected Outcome |
|---|---|---|
| Migrations | Apply all Drizzle migrations on empty DB | `btree_gist` & `pgcrypto` enabled; all 21 tables + exclusion + partial unique + `CHECK` constraints present |
| Atomic token seq | Sequential & batched walk-ins; daily cap; `max_queue_capacity` | `token_number` contiguous `1..N`; cap exceeded returns `409` without incrementing `current_sequence` |
| First-of-day lazy session race | 20 concurrent walk-ins when zero `queue_sessions` row exists for `business_date` | Exactly 1 `queue_sessions` row created; 20 unique tokens `1..20`; zero `23505` failures surfaced |
| Double-booking (`slot_capacity = 1`) | Concurrent bookings on identical AND partially overlapping slots | 1 succeeds (`201`), others fail `409 SLOT_FULL`; PG `EXCLUDE USING gist` blocks raw overlapping SQL insert (`23P01`) |
| Double-booking (`slot_capacity = 3`) | 10 concurrent bookings on same slot | Exactly 3 succeed (`201`), 7 fail `409 SLOT_FULL`, `slot_buckets.booked_count = 3` |
| Cancel / reschedule / expiry release | Cancel or expire `booked` slot; rebook freed slot | `booked_count` decremented once; rescheduled old row freed atomically; full target slot leaves old booking intact |
| Atomic outbox | Force error after `INSERT tokens` before `COMMIT` | Zero token rows, zero `queue_events`, zero `sse_events`, zero `outbox_events` persisted |
| Idempotency | Timeout retry with identical body; reuse key with modified body; scoped across users | First returns `201`, replay returns `201` + `X-Idempotent-Replay: true`, mismatch returns `409 IDEMPOTENCY_CONFLICT` |
| Grace & cutoff rules | `no_show` before `no_show_grace_seconds`; customer cancel after `cancel_cutoff_minutes`; requeue past `max_requeue_count` | Returns `409 GRACE_PERIOD_ACTIVE` / `409 CUTOFF_EXCEEDED` / `409 INVALID_TRANSITION` |
| Analytics queries | Known synthetic seed dataset | Exact avg wait, avg service time, no-show rate, SLA %, served/counter, queue length/hour, appointment utilisation |

## 3. Concurrency & Race-Condition Matrix

| # | Scenario | Parallel Pattern | Pass Invariant |
|---|---|---|---|
| C1 | Double walk-in (2 receptionists & 100-way burst) | `Promise.all` 100 `POST /walk-ins` on same `(branch, service, date)` | 100 `201`s, `token_number` set equals `{1..100}`, zero duplicates |
| C2a | Double `call-next` on **same counter** | 2 simultaneous `POST /counters/:c1/call-next` | 1 gets token, other gets `409 COUNTER_BUSY` (or serialized) — never same token twice |
| C2b | Double `call-next` across **2 counters** on same queue | 20 waiting tokens; 2 counters hammer `call-next` concurrently | Union of returned token IDs has zero duplicates, count = 20 |
| C3 | Reschedule vs check-in | Simultaneous `POST /appointments/:id/reschedule` and `POST /tokens/:id/check-in` | Exactly 1 succeeds (`200`), loser gets `409 INVALID_TRANSITION`; DB status & `slot_buckets.booked_count` consistent |
| C4 | Transfer vs no-show | Simultaneous `POST /tokens/:id/transfer` (requires `waiting`) and `POST /tokens/:id/no-show` (requires `called`) | Mutual exclusion; loser returns `409 INVALID_TRANSITION`; zero orphaned child token |
| C5 | Reciprocal cross-service transfer | `A→B` and `B→A` executed concurrently (10 iterations) | Zero PG deadlocks (`40P01`); both succeed with linked child tokens |
| C6 | Network timeout retry | Client sends request, simulates dropped response, retries with same `Idempotency-Key` | Exactly 1 token/appointment created; identical JSON returned |

## 4. SSE Reconnect & Fallback Tests

- Open stream without `Last-Event-ID` → receives initial `queue.snapshot` then live `queue.token_created`.
- Disconnect, emit 5 events, reconnect with `Last-Event-ID: <session>:<seq>` → replays exact 5 events in order with zero duplicates/gaps.
- Reconnect with purged/expired `Last-Event-ID` (`< oldestRetainedSeq`) → emits fresh `queue.snapshot`.
- Reconnect with gap `> 500` events → emits fresh `queue.snapshot`.
- Reconnect with mismatched `queueSessionId` or garbage header → emits fresh `queue.snapshot`.
- Assert `X-Accel-Buffering: no`, `Cache-Control: no-cache, no-transform`, heartbeat comment emitted within interval.
- Simulate Redis stopped → core writes still commit; `GET /public/queues/:id/summary` returns current state.

## 5. Security, PII Leak & Isolation Tests

- **Cross-org isolation:** Create Org A (Sunrise) + Org B (Metro). Verify Org A tokens/users receive `404 NOT_FOUND` on every Org B endpoint (`branches`, `services`, `counters`, `appointments`, `tokens`, `analytics`, `policies`, `memberships`).
- **Branch scoping:** `service_agent` on North Clinic cannot open/call South Annex counter (`403`/`404`).
- **Public PII leak sweep:** Recursively assert JSON keys and string values on `/public/tokens/:publicToken/status`, `/public/branches/:id/display`, `/public/queues/:id/stream`, `/public/queues/:id/summary` contain **none** of: `name`, `phone`, `email`, `phoneOrEmail`, `customerId`, `userId`, `accessibilityFlags`, or seeded customer name/email strings.
- **Public token guessing:** Numeric `tokenNumber`, DB `token.id` UUID, `confirmationCode`, and expired token all return `404` on `/public/tokens/:x/status`.
- **Auth session security:** Expired access JWT → `401 TOKEN_EXPIRED`; replayed rotated refresh cookie → `401 REFRESH_REUSED` and subsequent valid refresh in same family also fails; revoked membership blocked immediately.
- **Log redaction:** Capture Pino JSON output during login + walk-in + status calls; assert passwords, cookies, bearer JWTs, `publicToken`, and customer contact never appear.
- **Rate limit:** Exceed `/auth/login` and `/public/tokens/:t/status` thresholds → `429 RATE_LIMITED` with `Retry-After`.

## 6. Worker & Resilience Tests

- Mailpit unreachable → `notifications` retries with backoff, lands in DLQ after 5 attempts; `POST /platform/dlq/:id/retry` succeeds once Mailpit returns.
- Duplicate outbox relay delivery → `notifications.outbox_event_id` unique constraint prevents duplicate rows/emails.
- `expiry` job run twice concurrently → `booked_count` decremented only once.
- `cleanup` job clears expired `public_status_token_hash` and `sse_events > 24h`; tracker link returns `404` afterward.

## 7. Playwright E2E & Accessibility (`apps/web`)

1. **Core journey:** Book appointment as customer → verify Mailpit email link → receptionist checks in → agent opens counter & calls next (verify explanation drawer) → starts serving → completes → verify `/track/:publicToken` and `/display/:branchId` updated live via SSE.
2. **Walk-in + no-show + transfer:** Two reception tabs issue walk-ins → agent marks first `no_show` (after mocked/configured short grace) → transfers waiting token to another service → verifies child token appears in target queue.
3. **Resilience UI:** Abort SSE route mid-session → verify amber `"Reconnecting"` badge renders and recovers seamlessly.
4. **Error/empty/loading:** Empty branch shows onboarding CTA; forced `409` displays server message without losing form state; zero open counters shows `"Paused — no open counters"`.
5. **Accessibility (`@axe-core/playwright`):** Scan `/`, `/book/:branchId`, `/track/:publicToken`, `/display/:branchId`, `/reception/:branchId`, `/staff/counter/:counterId` — **zero** critical/serious WCAG 2.1 AA violations. Assert keyboard-only `Call Next` + focus return on modal close + `prefers-reduced-motion` style check.

## 8. Planned k6 Load Tests (See [PERFORMANCE.md](./PERFORMANCE.md))

- `tests/load/walk-ins-burst.js`: 100 concurrent VUs issuing walk-ins against one hot queue + post-test SQL duplicate check (`count(*) = count(distinct token_number)`).
- `tests/load/sse-500.js`: 500 concurrent SSE connections + background walk-in/`call-next` writer + reconnect wave measuring event latency and dropped events.
- `tests/load/mixed-read-status.js`: 500 concurrent public status viewers (`GET /public/tokens/:t/status`) + display board polls.

## 9. Planned Verification Commands (Not Yet Runnable)

```bash
pnpm typecheck
pnpm lint
pnpm test:unit
pnpm test:integration            # requires Docker Postgres 16 + Redis 7
pnpm test:concurrency            # subset of Vitest integration tests tagged @concurrency
pnpm test:security               # isolation, PII leak, redaction, refresh reuse
pnpm test:e2e                    # Playwright Chromium + axe-core
k6 run tests/load/walk-ins-burst.js
k6 run tests/load/sse-500.js
k6 run tests/load/mixed-read-status.js
```
