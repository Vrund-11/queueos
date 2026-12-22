# QueueOS — Architecture Decision Log (ADRs)

**Date initialized:** 2026-12-22 · **Status:** Pre-implementation baseline.

| ADR | Decision | Key Trade-Off |
|---|---|---|
| ADR-001 | Shared TypeScript / Fastify / Drizzle / PG 16 / Redis / BullMQ stack | Single language across contracts, API, worker, web |
| ADR-002 | Modular monolith (1 API + 1 worker + 1 SPA) | Simpler local ops; clear module borders for future extraction |
| ADR-003 | PG `queue_sessions` row lock for atomic tokens | Strict ACID w/ events & outbox; hot-queue ceiling sufficient & benchmarked |
| ADR-004 | Hybrid double-booking guard (`btree_gist` exclusion for cap=1 + `slot_buckets` lock for cap>1) | Zero gap for both 1-on-1 and pooled multi-counter slots |
| ADR-005 | Opaque 192-bit `public_status_token` (HMAC-hashed) on public tracker | Resolves spec vs security conflict; zero guessable links or PII |
| ADR-006 | Dedicated `sse_events` with lock-allocated `queue_sequence` | Gap-free `Last-Event-ID` replay (avoids `BIGSERIAL` commit-order gaps) |
| ADR-007 | Canonical deadlock-free lock order (`counters → queue_sessions asc → tokens SKIP LOCKED`) | Eliminates lock cycles across `walk-in`, `call-next`, `transfer` |
| ADR-008 | `TIMESTAMPTZ` UTC + branch IANA tz + explicit DST policy | Prevents nonexistent/ambiguous slot collisions |
| ADR-009 | Transfer transitions source `waiting → transferred` + creates linked child `waiting` | Matches spec state machine + preserves immutable session audit |
| ADR-010 | Transactional outbox + at-least-once BullMQ relay | Durable delivery without false "exactly-once" claims |
| ADR-011 | SSE + Web Audio chime over WebSockets / MP3 assets | Native `Last-Event-ID`, simpler proxy support, zero external media |
| ADR-012 | Argon2id + in-memory JWT access + HTTP-only rotating refresh cookie | Mitigates XSS/CSRF token theft; reuse detection revokes family |
| ADR-013 | Wait-time estimate v1 formula + `null` on `0` active counters | Honest estimate; avoids `Infinity`/`NaN`; clean phase-2 rolling avg hook |

## Detailed Records

### ADR-001 — Shared Technology Stack
- **Problem:** Pick one cohesive ₹0 local stack matching `00-build-playbook.md` and `ANTIGRAVITY-INSTRUCTIONS.md`.
- **Choice:** TypeScript 5, Node 22 LTS, React 19 + Vite + Tailwind CSS, Fastify 5, Drizzle ORM + PostgreSQL 16 (`pgcrypto`, `btree_gist`), Redis 7 + BullMQ, Zod, `@fastify/swagger`, Pino, Mailpit, Vitest + Supertest + Playwright, k6, Docker Compose.
- **Alternatives:** Prisma (heavier engine, less direct control over `EXCLUDE USING gist` & `SKIP LOCKED` SQL), Express (weaker built-in schema/plugin ergonomics), NestJS (unneeded abstraction per YAGNI).
- **Consequences:** Thin SQL-close ORM yields explicit locking, fast startup, and clean Drizzle Kit custom DDL migrations.

### ADR-002 — Modular Monolith
- **Problem:** Avoid premature microservices overhead while keeping worker jobs isolated.
- **Choice:** Single `apps/api`, single `apps/worker`, single `apps/web`, shared `packages/contracts`, `packages/db`, `packages/config`.
- **Alternatives:** Separate booking/queue/analytics/notification microservices (distributed transactions, higher failure surface, zero benefit at portfolio scale).
- **Consequences:** ACID transactions span appointment check-in, token creation, audit event, SSE event, and outbox atomically.

### ADR-003 — PostgreSQL Row Lock for Atomic Token Generation
- **Problem:** Spec lists PG sequence, `queue_sessions` row lock, or Redis counter.
- **Choice:** Lazy `INSERT ... ON CONFLICT DO NOTHING` + `SELECT queue_sessions ... FOR UPDATE` inside one PG transaction.
- **Alternatives:** Redis `INCR` (risks PG↔Redis divergence on rollback/crash, needs reconciliation); per-queue PG `CREATE SEQUENCE` DDL (operational sprawl for dynamic branches × services × days).
- **Consequences:** Contiguous gap-free `token_number` per queue-day; exact ACID alignment with `queue_events`, `sse_events`, `outbox_events`.

### ADR-004 — Hybrid Double-Booking Protection (`slot_capacity = 1` vs `> 1`)
- **Problem:** Spec requires DB overlap prevention, yet services can have `slot_capacity > 1` (e.g., 3-seat lab counter pool). A blanket `EXCLUDE USING gist` would wrongly reject the 2nd valid booking.
- **Choice:** Maintain `slot_buckets` (`UNIQUE (branch_id, service_id, slot_start)`, `CHECK (booked_count <= capacity)`) locked via `SELECT ... FOR UPDATE` for all capacities, **plus** partial `EXCLUDE USING gist (... tstzrange(slot_start, slot_end, '[)') WITH &&) WHERE (status IN ('booked','checked_in') AND slot_capacity_snapshot = 1)` as a DB-level safety net against overlapping single-capacity appointments.
- **Alternatives:** Capacity=1 only (breaks multi-counter clinics/banks); advisory locks only (no declarative constraint).
- **Consequences:** Zero double-booking under concurrency for both capacity=1 and capacity>1; both coexist in one `appointments` table.

### ADR-005 — Opaque Public Tracking Token (Conflict Resolution)
- **Problem:** `queueos-prd-techspec.md` §10 lists unauthenticated `GET /tokens/:tokenId/status`, which conflicts with `ANTIGRAVITY-INSTRUCTIONS.md` ("Do not expose customer information through guessable public token links").
- **Choice:** Keep authenticated `GET /api/v1/tokens/:tokenId/status` for owners/staff. Add unauthenticated `GET /api/v1/public/tokens/:publicToken/status` accepting only a CSPRNG 192-bit `public_status_token` (stored HMAC-SHA256 hashed with TTL) returning a strict zero-PII allowlist DTO. Same pattern (`public_manage_token`) for public cancel/reschedule.
- **Alternatives:** Short `confirmation_code` or UUIDv4 alone (insufficient security intent / conflates internal ID with bearer secret).
- **Consequences:** Authority order honored; zero customer PII leak even if internal IDs are known.

### ADR-006 — Dedicated `sse_events` Log with Lock-Allocated `queue_sequence`
- **Problem:** `BIGSERIAL` IDs can commit out of order across concurrent transactions, causing `WHERE id > lastEventId` replay to permanently skip slower-committing events.
- **Choice:** Store public zero-PII SSE payloads in `sse_events` keyed by `(queue_session_id, queue_sequence)`, allocating `queue_sequence` from `queue_sessions.last_event_sequence` under the same row lock used for state mutations. `Last-Event-ID` is `<queueSessionId>:<queueSequence>`; gaps `> 500` or expired IDs send explicit `queue.snapshot`.
- **Alternatives:** Redis Streams only (non-authoritative vs PG tx rollback); `BIGSERIAL` cursor (vulnerable to commit-order skip bug).
- **Consequences:** Strictly monotonic gap-free replay per queue session; PG remains single source of truth.

### ADR-007 — Canonical Lock Order (`counters → queue_sessions asc → tokens SKIP LOCKED`)
- **Problem:** `call-next` spans multiple services/sessions; naive `tokens → queue_sessions` locking can deadlock with `transfer` (`queue_sessions → tokens`).
- **Choice:** Enforce global lock order: `idempotency_keys` → `slot_buckets` (sorted) → `appointments` (sorted) → `counters` → `queue_sessions` (sorted asc) → `tokens` (`FOR UPDATE SKIP LOCKED`). `call-next` peeks top 5 unlocked candidates, locks the candidate's `queue_session`, re-verifies token eligibility with `SKIP LOCKED`, retrying up to 3 times.
- **Alternatives:** Single global branch lock (kills concurrency across services).
- **Consequences:** Deadlock-free concurrency across walk-in, `call-next`, check-in, cancel, and reciprocal `A↔B` transfers.

### ADR-008 — Time Zones & DST Resolution
- **Problem:** Local wall times vanish during spring-forward and duplicate during fall-back; UTC dates mismatch branch business days.
- **Choice:** IANA tz per branch (authoritative); store `TIMESTAMPTZ` UTC; compute `business_date` in branch tz; skip nonexistent spring-forward slots; resolve fall-back via `queue_policies.dst_ambiguous_policy` (`first_occurrence_only` default or `exclude_ambiguous`); compute `slot_end` in UTC elapsed minutes; store `slot_utc_offset`.
- **Alternatives:** Server local timezone (broken for multi-region orgs); ignore DST (double/missing slots twice a year).
- **Consequences:** Deterministic schedules across all IANA time zones.

### ADR-009 — Linked Child Token on Transfer
- **Problem:** Spec lists `waiting → transferred` as a transition; transferred customers still need to sit in a target queue and be called.
- **Choice:** Transition source token `waiting → transferred` (terminal, audit preserved) and atomically insert a linked child token (`source='transfer'`, `transferred_from_token_id`, `status='waiting'`, optional `preferred_counter_id`) in the target session.
- **Alternatives:** Mutate `queue_session_id` in place (breaks `(queue_session_id, token_number)` ticket history and confuses customers holding printed numbers).
- **Consequences:** Clean immutable ticket trail; zero confusion across sessions; `transfer` vs `no_show` resolves cleanly via status check under lock.

### ADR-010 — Transactional Outbox & At-Least-Once Delivery
- **Choice:** Commit `outbox_events` in the same PG transaction as domain writes; `apps/worker` polls (`FOR UPDATE SKIP LOCKED`) and publishes to Redis/BullMQ with `jobId = outbox_event.id`; consumers deduplicate (`notifications.outbox_event_id` unique).
- **Consequences:** Zero lost notifications on Redis/worker restart; explicitly documented as at-least-once.

### ADR-011 — SSE Over WebSockets + Web Audio API Chime
- **Choice:** Unidirectional SSE for queue/display updates + REST POST for mutations; Web Audio API synthesized chime on TV board (user-gesture unlocked, muted fallback).
- **Consequences:** Simpler auth, HTTP caching/proxy headers, native reconnect, zero binary asset licensing.

### ADR-012 — Session Auth Design
- **Choice:** Argon2id passwords, 15m in-memory JWT access token, 7d opaque 256-bit HTTP-only rotating refresh cookie stored SHA-256 hashed with family reuse revocation.
- **Consequences:** Reduces XSS token theft and limits stolen-refresh replay window.

### ADR-013 — Honest Wait-Time Estimate
- **Choice:** `ceil((eligible_tokens_ahead * average_duration_minutes) / active_counters)` labeled `isEstimate: true`; returns `null` + `"no_active_counters"` when `active_counters = 0`. Phase-2 upgrades to bounded 7-day rolling average.
- **Consequences:** Zero divide-by-zero bugs and no overstated accuracy guarantees.
