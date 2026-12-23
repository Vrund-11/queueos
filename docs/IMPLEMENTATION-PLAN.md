# QueueOS — Implementation Plan

**Source:** [queueos-prd-techspec.md](./queueos-prd-techspec.md) §18 · [ANTIGRAVITY-INSTRUCTIONS.md](../../ANTIGRAVITY-INSTRUCTIONS.md).
**Status:** Implemented & CI-verified (`M1–M6` complete in GitHub Actions run `51326777847`: `91/91` Vitest tests, `5/5` Playwright visual/WCAG/live E2E, `5,000` synthetic tokens/slot-buckets `EXPLAIN ANALYZE`, and k6 smoke + cap-1 booking contention). Local Windows Docker daemon was offline during M6 verification, so live PG16/Redis7/k6 checks rely on CI Linux containers; 1M-row / 500-SSE local hardware soak remains deferred (`e2e/` and `infra/k6/` hold actual suites).

| Milestone | Scope | Status |
|---|---|---|
| M1 | Foundation, auth, org/branch setup, services, counters, RBAC | `[x]` Done (CI verified) |
| M2 | Operating hours, holidays, DST-safe slots, `btree_gist` booking overlap guard | `[x]` Done (CI verified) |
| M3 | Queue sessions, atomic walk-in tokens, zero-PII public tracker & check-in | `[x]` Done (CI verified) |
| M4 | Counter dispatch (`call-next`), transfer, no-show & grace handling | `[x]` Done (CI verified) |
| M5 | SSE stream + replay, BullMQ outbox/worker queues, Mailpit, analytics | `[x]` Done (CI verified) |
| M6 | Playwright E2E/WCAG QA, 5k perf seed, EXPLAIN, k6 smoke & contention | `[x]` Done (5k CI verified; 1M/500-SSE local soak deferred) |

## Milestone 1 — Foundation, Auth, Organisations, Branches, Services & Counters
**Depends on:** None.
- [ ] Scaffold pnpm monorepo (`apps/api`, `apps/web`, `apps/worker`, `packages/contracts`, `packages/db`, `packages/config`, `infra/docker-compose.yml`).
- [ ] Add `.env.example` + strict Zod env loader rejecting `dev-only` placeholders when `NODE_ENV=production`.
- [ ] Configure Docker Compose (PostgreSQL 16, Redis 7, Mailpit) + `GET /health` & `GET /ready`.
- [ ] Create Drizzle schema + initial SQL migrations (`pgcrypto`, `btree_gist`, all core auth/catalog tables + constraints).
- [ ] Implement Pino logger with mandatory redaction, `X-Request-Id`, global error envelope, `@fastify/swagger` (`/docs`).
- [ ] Implement Argon2id auth, JWT access (`15m`), HTTP-only opaque refresh rotation with reuse detection, RBAC + tenant/branch guard.
- [ ] Implement CRUD APIs: `organisations` (platform admin), `branches` (IANA tz validation), `services`, `counters`, `counter_services`, `memberships`.
- [ ] Add minimal auth + org/branch setup UI screens + dev-only seed script (`Sunrise Demo Clinic`, `Metro Service Desk`).
- [ ] Add unit/integration tests covering login, refresh reuse, and cross-org `404` isolation.

**Exit Gate:** Clean Docker startup, migrations, seed, login/refresh/logout, cross-org isolation tests pass.

## Milestone 2 — Operating Hours, Holidays, DST-Safe Slots & Appointment Conflict Protection
**Depends on:** Milestone 1.
- [ ] Add tables/migrations: `operating_hours`, `holidays`, `queue_policies`, `customers`, `slot_buckets`, `appointments` (incl. `appointments_no_overlap_cap1` `EXCLUDE USING gist`).
- [ ] Implement pure DST-safe slot generator in `packages/contracts` (spring-forward skip, fall-back `dst_ambiguous_policy`, breaks, holidays).
- [ ] Implement `idempotency_keys` middleware/helper + transactional `outbox_events` helper.
- [ ] Implement `GET /public/branches`, `GET /public/branches/:branchId/services`, `GET /public/availability`.
- [ ] Implement `POST /appointments`, cancel, reschedule (both `slot_capacity = 1` and `> 1`, plus opaque `public_manage_token` routes).
- [ ] Build customer booking wizard (`/book/:branchId`) + `/me/appointments` + manager schedule/policy screens.
- [ ] Pass DST unit tests + concurrency tests (`slot_capacity = 1` exclusion & `slot_capacity = 3` bucket lock) + reschedule-vs-cancel race.

**Exit Gate:** Zero double-bookings under concurrent load for both capacity modes; DST test suite green.

## Milestone 3 — Queue Sessions, Atomic Walk-In Tokens & Token State Machine
**Depends on:** Milestone 2.
- [ ] Add tables/migrations: `queue_sessions`, `tokens`, `queue_events`, `sse_events`.
- [ ] Define full 10-state token + 7-state appointment transition tables in `packages/contracts`.
- [ ] Implement atomic walk-in generation (`INSERT queue_sessions ... ON CONFLICT DO NOTHING` + `SELECT ... FOR UPDATE`, CSPRNG 192-bit `public_status_token` hashed with pepper, `queue_events`, `sse_events`, `outbox_events`).
- [ ] Implement `POST /walk-ins`, `POST /public/walk-ins` (policy-gated), `GET /branches/:branchId/queues/today`, check-in (`booked → checked_in → waiting`), cancel, staff priority override.
- [ ] Implement redacted `GET /public/tokens/:publicToken/status` + authenticated `GET /tokens/:tokenId/status`.
- [ ] Build reception UI (`/reception/:branchId`) + walk-in drawer + privacy-safe `/track/:publicToken` (polling initially).
- [ ] Pass state machine matrix unit tests, first-of-day lazy session race, 100-way concurrent walk-in test, idempotency replay test, PII leak sweep.

**Exit Gate:** 100 concurrent walk-ins yield exact `{1..100}` with zero duplicates; zero PII on public endpoints.

## Milestone 4 — Counter Operations, `call-next`, Transfer & No-Show Handling
**Depends on:** Milestone 3.
- [ ] Implement counter lifecycle (`open`, `pause`, `close`) enforcing `active_token_id` invariant.
- [ ] Implement deadlock-safe `call-next` (canonical lock order: `counters` → peek top 5 → `queue_sessions` → `tokens FOR UPDATE SKIP LOCKED`, max 3 retries) + `selection_explanation_json`.
- [ ] Implement `start`, `complete`, `no-show` (grace check), `requeue` (policy + limit), `abandon`.
- [ ] Implement atomic `transfer` (ascending `queue_session_id` lock order, `waiting → transferred` + linked child `waiting`).
- [ ] Build service agent deck (`/staff/counter/:counterId`) with `"Why selected?"` explanation drawer, countdown grace timer, and transfer modal.
- [ ] Pass concurrency suite: double `call-next` (same counter & 2 counters), reschedule-vs-check-in, transfer-vs-no-show, reciprocal `A↔B` transfer deadlock test.

**Exit Gate:** All 5 spec race-condition tests + reciprocal deadlock test green on real PG.

## Milestone 5 — SSE Real-Time, Wait-Time Estimate, Background Jobs & Analytics
**Depends on:** Milestone 4.
- [ ] Stand up `apps/worker` with BullMQ queues: `outbox-relay`, `reminders`, `expiry`, `analytics`, `notifications`, `cleanup` + retry/backoff + DLQ.
- [ ] Wire Mailpit SMTP + in-app `notifications` (deduped by `outbox_event_id`) + `/me/notifications` & `/platform/dlq`.
- [ ] Implement SSE endpoint (`GET /public/queues/:id/stream` + auth stream), Redis pub/sub fan-out, `Last-Event-ID` replay from `sse_events`, `queue.snapshot` fallback, 15s heartbeat, `X-Accel-Buffering: no`.
- [ ] Implement wait-time estimate helper (with `active_counters = 0` → `null` + `no_active_counters`; optional phase-2 rolling avg hook).
- [ ] Implement `GET /analytics/wait-times` and `GET /analytics/no-shows` + manager/org analytics dashboard.
- [ ] Upgrade `/track/:publicToken` to SSE + build TV/kiosk display board (`/display/:branchId`) with Web Audio chime + reduced-motion highlight.
- [ ] Pass SSE replay/snapshot tests, Redis-down fallback test, worker crash/DLQ replay test, Mailpit reminder verification.

**Exit Gate:** Live end-to-end updates across tracker + TV board; reconnect replays cleanly; DLQ retry verified.

## Milestone 6 — Public API Polish, E2E, Load Testing, Docs Sync & Demo
**Depends on:** Milestone 5.
- [ ] Verify `@fastify/swagger` OpenAPI matches [API-CONTRACT.md](./API-CONTRACT.md) cleanly.
- [ ] Write & run Playwright E2E suite (full booking→complete journey, walk-in/no-show/transfer, SSE reconnect banner, `@axe-core/playwright` WCAG 2.1 AA scan).
- [ ] Write synthetic scale seed (100 branches, 1,000 counters, 1M historical tokens — batched `COPY`/insert).
- [ ] Run k6 scripts (`walk-ins-burst`, `sse-500`, `mixed-read-status`); capture real numbers + hardware specs in `docs/performance/load-test-report.md` and update [PERFORMANCE.md](./PERFORMANCE.md).
- [ ] Audit `README.md`, `API-CONTRACT.md`, `DATA-MODEL.md` against actual code; record demo walkthrough per `queueos-prd-techspec.md` §19.

**Exit Gate:** All automated checks green, measured load-test report committed, zero unverified claims in README.

## Risks & Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Lock contention / deadlock on hot queue or reciprocal transfer | Medium | High | Strict canonical lock order (`counters → queue_sessions asc → tokens SKIP LOCKED`); tested with C1–C5 concurrency tests |
| DST edge bugs silently shifting slot times | Medium | High | Pure helper in `packages/contracts` tested against IANA fixtures before wiring API |
| OS file-descriptor exhaustion during 500-SSE k6 run | Medium | Low | Document `ulimit -n` / Windows ephemeral port notes in [PERFORMANCE.md](./PERFORMANCE.md) |
| PII leak on public tracker / TV board / logs | Low | High | Allowlist Zod DTOs, HMAC-hashed opaque tokens, Pino redaction, automated leak tests |
| Scope creep (payments, WhatsApp, EHR, native apps) | Medium | Medium | Enforce v1 non-goals strictly in [PRD.md](./PRD.md) |
