# QueueOS — Architecture

**Status:** Design spec (code not yet implemented). See [DATA-MODEL.md](./DATA-MODEL.md), [QUEUE-RULES-AND-SCHEDULING.md](./QUEUE-RULES-AND-SCHEDULING.md), [API-CONTRACT.md](./API-CONTRACT.md).

## 1. Style & Repository Shape

**Modular monolith** (single deployable API + single deployable worker process + static React SPA) backed by PostgreSQL 16 and Redis 7. Microservices are deferred until an independent scaling or failure boundary justifies the operational cost.

```text
apps/web      → React 19 + Vite + Tailwind CSS + TanStack Query (6 role consoles + public TV board)
apps/api      → Fastify 5 HTTP + SSE server, Zod validation, OpenAPI, Pino structured logs
apps/worker   → BullMQ workers + transactional outbox relay + scheduled jobs
packages/contracts → Shared Zod schemas, state machines, DST/slot math, SSE types, error codes
packages/db   → Drizzle ORM schema, SQL migrations (btree_gist, pgcrypto), deterministic seeds
packages/config → Env validation + Pino config
```

## 2. Component Diagram

```mermaid
flowchart LR
  subgraph Clients["Clients"]
    Pub["Public / Customer Web"]
    Board["TV / Kiosk Display Board"]
    Staff["Reception / Agent / Admin Web"]
  end

  subgraph App["QueueOS Runtime (Local / Docker)"]
    API["apps/api (Fastify 5 REST + SSE)"]
    Worker["apps/worker (BullMQ + Outbox Relay)"]
  end

  subgraph Infra["Infrastructure (Docker Compose)"]
    PG[("PostgreSQL 16 + btree_gist")]
    Redis[("Redis 7 (Pub/Sub, BullMQ, Rate Limit)")]
    Mail["Mailpit (Local SMTP)"]
  end

  Pub -->|"HTTPS REST + SSE"| API
  Board -->|"SSE (zero PII)"| API
  Staff -->|"JWT + HTTP-only Cookie"| API
  API -->|"Transactions, Locks, Reads"| PG
  API -->|"Rate Limit, SSE Fan-out Sub"| Redis
  Worker -->|"Poll / Claim outbox_events"| PG
  Worker -->|"Publish SSE Events + Jobs"| Redis
  Worker -->|"Reminder / Status Email"| Mail
```

## 3. API Module Boundaries (`apps/api/src/modules/`)

Modules communicate via typed service interfaces and database transactions; cross-module table writes are forbidden outside dedicated domain services.

| Module | Owns | Depends On |
|---|---|---|
| `auth` | Login, refresh rotation, logout, RBAC plugin, tenant scope guard | `users`, `memberships`, `refresh_sessions` |
| `organisations` | Tenant CRUD, platform admin ops | `organisations` |
| `catalog` | Branches, services, counters, `counter_services`, operating hours, holidays, `queue_policies` | `organisations` |
| `customers` | Minimal customer profile lookup/create within org | `organisations` |
| `appointments` | DST-safe availability, booking, cancel, reschedule, `slot_buckets` locking | `catalog`, `customers`, `outbox`, `idempotency` |
| `queues` | `queue_sessions`, atomic walk-in creation, check-in, state transitions, `call-next`, transfer | `catalog`, `appointments`, `outbox`, `idempotency`, `sse` |
| `realtime` | SSE endpoint, `Last-Event-ID` replay, `queue.snapshot` builder, Redis pub/sub subscriber | `queues`, `sse_events`, `redis` |
| `notifications` | In-app notification inbox read/mark-read | `notifications` |
| `analytics` | Wait time, service time, no-show, counter throughput, utilisation, SLA queries | `tokens`, `appointments`, `queue_events` |
| `platform` | `/health`, `/ready`, DLQ inspection (platform admin), OpenAPI registration | `db`, `redis`, `bullmq` |

## 4. Key Request & Event Flows

### 4.1 Atomic Walk-In Token Creation + Outbox + Live Push

```mermaid
sequenceDiagram
  participant R as Receptionist
  participant API as apps/api
  participant PG as PostgreSQL
  participant W as apps/worker
  participant RD as Redis Pub/Sub
  participant C as SSE Clients

  R->>API: POST /api/v1/walk-ins + Idempotency-Key
  API->>PG: BEGIN; check idempotency_keys
  API->>PG: INSERT queue_sessions ON CONFLICT DO NOTHING
  API->>PG: SELECT queue_sessions FOR UPDATE
  API->>PG: Check max_queue_capacity & operating hours
  API->>PG: UPDATE current_sequence+1, last_event_sequence+1
  API->>PG: INSERT tokens, queue_events, sse_events, outbox_events, idempotency_keys
  API->>PG: COMMIT
  API-->>R: 201 Created (token, estimatedWait, publicTrackingUrl)
  W->>PG: Poll/claim unpublished outbox_events (FOR UPDATE SKIP LOCKED)
  W->>RD: PUBLISH queue:events:{branchId}:{queueSessionId}
  W->>PG: UPDATE outbox_events SET status='published'
  RD-->>API: Deliver message to all API instances
  API-->>C: SSE frame (id=sessionId:seq, event=queue.token_created, zero PII)
```

### 4.2 Counter `call-next` Flow
1. Authenticate `service_agent` + verify branch membership & `counter.organisation_id = auth.orgId`.
2. In one PG transaction: lock counter (`FOR UPDATE`); verify counter is `open` and not holding an uncompleted active token (unless policy allows multi-hold — v1 default: 1 active token/counter).
3. Fetch supported `service_id`s from `counter_services`; lock eligible `waiting` token via `FOR UPDATE SKIP LOCKED` ordered by deterministic policy SQL (see [QUEUE-RULES-AND-SCHEDULING.md](./QUEUE-RULES-AND-SCHEDULING.md)).
4. Lock `queue_sessions` row to allocate monotonic `last_event_sequence` (consistent lock order: `counters` → `tokens` → `queue_sessions`? **Stop — lock-order deadlock check!** See §6 below!).
5. Update token (`status='called'`, `counter_id`, `called_at`, `version+1`, `selection_explanation_json`); insert `queue_events`, `sse_events`, `outbox_events`.
6. Commit; return `200 OK` with token + explanation JSON (or `204 No Content` / `200 { token: null, reason: "no_eligible_token" }` — standardized in `API-CONTRACT.md` as `200` with `token: null`).

### 4.3 Outbox Relay & Background Jobs (`apps/worker`)

| BullMQ Queue | Trigger / Schedule | Behavior |
|---|---|---|
| `outbox-relay` | Repeatable 250ms poller (or LISTEN/NOTIFY wakeup + 1s fallback) | Claims `outbox_events` (`status='pending'`, `FOR UPDATE SKIP LOCKED`, batch 100), publishes to Redis SSE channel and enqueues downstream jobs idempotently using `jobId = outbox_event.id` |
| `reminders` | Delayed job from `appointment.booked` / queue position threshold | Sends Mailpit email + in-app notification if appointment still `booked` |
| `expiry` | Repeatable every 60s | Marks overdue `booked` appointments `expired` (releases `slot_buckets`), expires stale `called` tokens past grace period (per policy) |
| `analytics` | Repeatable every 5m + nightly rollup | Precomputes hourly/daily branch metrics (or refreshes materialized views when dataset grows) |
| `notifications` | Enqueued by outbox relay | Delivers email via Mailpit + writes `notifications` row (deduped by `outbox_event_id`) |
| `cleanup` | Repeatable hourly | Deletes/nulls expired `public_status_token_hash`, prunes `sse_events > 24h`, `idempotency_keys > 48h`, `refresh_sessions` expired > 7d |

**Delivery guarantee:** At-least-once (NOT exactly-once). Handlers must be idempotent (dedupe by `outbox_event_id` / `jobId` / row state check).

## 5. Multi-Instance SSE Fan-Out & Reconnect

- Clients open `GET /api/v1/public/queues/:queueSessionId/stream` (public, zero PII) or authenticated stream.
- API subscribes to Redis channel `queue:events:*` (or per-active-session channel reference-counted in-memory to avoid excess subscriptions).
- Wait: if a commit completes on PG before Redis delivers (or client connects mid-flight), every SSE frame carries `id: <queueSessionId>:<queueSequence>`. Client detects sequence gap (`receivedSeq > lastSeq + 1`) and either reconnects with `Last-Event-ID` or requests snapshot fallback.
- On reconnect with `Last-Event-ID`, server reads `sse_events` directly from PG (authoritative source of truth, never Redis). If Redis is down, SSE clients still receive replay/snapshot via reconnect/poll fallback (`GET /api/v1/public/queues/:queueSessionId/summary` with `Retry-After` guidance).

## 6. Deadlock Prevention & Lock Ordering

Strict canonical lock acquisition order across all transactions:
1. `idempotency_keys` (insert/select if applicable)
2. `slot_buckets` (sorted by `(branch_id, service_id, slot_start)`)
3. `appointments` (sorted by `id`)
4. `counters` (sorted by `id`)
5. `queue_sessions` (sorted by `id`)
6. `tokens` (sorted by `id` or `FOR UPDATE SKIP LOCKED`)

**Special case (`call-next`):** A counter serving multiple services spans multiple `queue_sessions`. To prevent deadlock between `call-next` and `walk-in`, `call-next` acquires `counters` first, then selects the candidate token with `FOR UPDATE SKIP LOCKED`, and only **after** locking that single token locks its `queue_sessions` row? Wait: `walk-in` locks `queue_sessions` then inserts `tokens` (no lock on existing token). `transfer` locks `source session` (sorted), `target session` (sorted), then source token! So `call-next` locking `tokens` before `queue_sessions` could deadlock with `transfer` (`queue_sessions` → `tokens`).
**Resolved canonical rule:** Always lock `queue_sessions` **before** `tokens`! In `call-next`:
1. Lock `counters` row (`FOR UPDATE`).
2. Read candidate `token_id, queue_session_id` (unlocked peek, top 5 candidates).
3. In ascending `queue_session_id` order, lock target `queue_sessions` row (`FOR UPDATE`) — wait, that briefly serializes `call-next` with `walk-in` on that session (microseconds). Better: retry loop (up to 3 attempts) if candidate token changed status between peek and locked re-check (`WHERE id = $1 AND status = 'waiting'`). OR lock eligible `queue_sessions` for counter's services in sorted `id` order — wait, with 3 services per counter and 100 req/s walk-ins, peek-then-lock-session-then-recheck-token avoids blocking unrelated queues! **Adopt:** Lock `counters` → peek top 5 candidates → lock candidate `queue_session` → `SELECT token ... FOR UPDATE SKIP LOCKED` re-verifying `status = 'waiting'` & policy → mutate & increment `last_event_sequence` → retry next candidate if lost race. Zero deadlock cycle, zero duplicate assignment!

## 7. Failure Modes & Degradations

| Failure | Impact | Mitigation |
|---|---|---|
| Redis unavailable | BullMQ paused; live SSE push paused; rate-limit falls back | Core PG bookings/walk-ins/call-next still commit to PG + `outbox_events`. `/ready` returns `503`. When Redis returns, outbox relay drains backlog. |
| Worker crash mid-job | Pending outbox or stalled BullMQ job | PG transaction unaffected; BullMQ stalls recover via lock timeout; `outbox_events` stays `pending` until acknowledged; failed jobs move to DLQ after max retries (5, exp backoff). |
| Mailpit down | Emails fail | Notification job retries with backoff then lands in DLQ; business APIs never fail on SMTP error. |
| Postgres unavailable | Full write/read outage | `/ready` returns `503`; API returns `503 SERVICE_UNAVAILABLE` with `Retry-After`; graceful shutdown drains in-flight requests (`SIGTERM`/`SIGINT`). |
| Reverse proxy buffering SSE | Live updates appear stuck | API sets `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`, and sends `: heartbeat\n\n` every 15s. |

## 8. Scaling Path & Trade-Offs

- **Why PG row locks over Redis counters for tokens:** Guarantees strict ACID alignment between token row, `queue_events`, `sse_events`, and `outbox_events` with zero Redis↔PG split-brain reconciliation. Bottleneck is one queue-day session (~hundreds of tx/s per hot queue — far above real physical desk arrival rates; benchmarked later in [PERFORMANCE.md](./PERFORMANCE.md)).
- **Why SSE over WebSockets:** Queue updates are predominantly server→client; mutations use standard idempotent REST POSTs with auth/rate-limiting/OpenAPI. SSE works over plain HTTP/2 with native `Last-Event-ID`.
- **When to split later:** Partition `tokens`, `queue_events`, `sse_events` by `business_date`/`created_at` monthly when passing ~10M rows; add read replicas for analytics; extract `apps/worker` scaling independently from `apps/api` (already separate runtime processes).
