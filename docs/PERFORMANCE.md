# QueueOS — Performance & Load-Test Plan

> **Status note:** CI-verified baseline metrics (`5,000` synthetic tokens + slot buckets, `EXPLAIN ANALYZE`, k6 `smoke.js` + `booking-contention.js`) are recorded in [docs/performance/load-test-report.md](./performance/load-test-report.md) from GitHub Actions run `51326777847`. The 100-branch / 1,000,000-token / 500-SSE soak targets below remain unmeasured on local hardware (Windows Docker daemon offline in dev environment). Actual runnable k6 scripts live in `infra/k6/`.

## 1. Targets (UNMEASURED)

| Metric | Target | Source | Measured Status |
|---|---|---|---|
| Seeded branches | `100` | Spec §16 | **UNMEASURED** |
| Seeded counters | `1,000` | Spec §16 | **UNMEASURED** |
| Seeded historical tokens | `1,000,000` | Spec §16 | **UNMEASURED** |
| Concurrent status viewers | `500` | Spec §16 | **UNMEASURED** |
| Simultaneous walk-in requests (same queue) | `100` | Spec §16 | **UNMEASURED** |
| Duplicate `token_number` count | `0` | Spec §16 | **UNMEASURED** |
| Double-booked appointment slots | `0` | Spec §16 | **UNMEASURED** |
| `POST /api/v1/walk-ins` latency (p95) | `< 500 ms` | Spec §16 / Playbook | **UNMEASURED** |
| Concurrent SSE connections | `500` | Spec §16 / Playbook | **UNMEASURED** |
| Read-heavy endpoint throughput | `100–300 RPS` | Playbook | **UNMEASURED** |
| Background job throughput | `100 jobs/min` | Playbook | **UNMEASURED** |
| Normal API latency (p95) | `< 500 ms` | Playbook | **UNMEASURED** |
| Recovery after worker crash | Outbox drains cleanly, 0 lost events | Playbook | **UNMEASURED** |

## 2. Reproducible Seed & Setup (Planned)

1. Boot Docker Compose (`infra/docker-compose.yml`): PostgreSQL 16 (configured `max_connections=200`, `shared_buffers=256MB`), Redis 7, Mailpit.
2. Run migrations: `pnpm db:migrate`.
3. Run synthetic scale seed (batched `INSERT` / `COPY` stream, deterministic PRNG):
   ```bash
   SCALE_BRANCHES=100 SCALE_COUNTERS=1000 SCALE_TOKENS=1000000 pnpm db:seed:scale
   ```
   (Run `VACUUM ANALYZE;` after bulk load so Postgres planner statistics reflect 1M rows.)
4. Run `apps/api` and `apps/worker` in `NODE_ENV=production` build mode (`pnpm build && pnpm start`) — **never** benchmark Vite/tsx dev watch mode.
5. Check OS open-file limits before 500+ SSE test:
   - Linux/macOS: `ulimit -n 8192`
   - Windows: ensure Docker Desktop memory `>= 4 GB` and note ephemeral port range (`netsh int ipv4 show dynamicport tcp`).
6. Disable verbose request logging (`LOG_LEVEL=warn`) during peak throughput runs (restore `info` afterward).

## 3. Planned k6 Scenarios (`tests/load/`)

### Scenario A — Hot-Queue Walk-In Burst (`walk-ins-burst.js`)
- **Profile:** 100 VUs simultaneously issuing `POST /api/v1/walk-ins` against **one** `(branch_id, service_id, business_date)` queue for 100 requests (plus sustained 20 req/s wave for 60s).
- **Thresholds:** `http_req_failed < 0.01`, `http_req_duration p(95) < 500ms`.
- **Post-run SQL audit:**
  ```sql
  SELECT queue_session_id,
         count(*) AS total_rows,
         count(DISTINCT token_number) AS unique_numbers,
         max(token_number) - min(token_number) + 1 AS expected_span
  FROM tokens
  WHERE queue_session_id = '<test_session_id>'
  GROUP BY queue_session_id;
  -- Require: total_rows = unique_numbers = expected_span
  ```

### Scenario B — 500 Concurrent SSE Connections (`sse-500.js`)
- **Profile:** Ramp 0 → 500 concurrent `GET /api/v1/public/queues/:id/stream` connections over 30s, hold 120s while background writers issue walk-ins + `call-next` (2 events/sec). Inject 10% forced reconnects with `Last-Event-ID`.
- **Capture:** Active sockets, time-to-first-snapshot (p95), event fan-out lag (`receivedAt - occurredAt` p50/p95/p99), API RSS memory, missed/duplicate sequence count (must be `0`).

### Scenario C — Mixed Read + Public Status (`mixed-read-status.js`)
- **Profile:** 500 concurrent VUs hitting `GET /public/tokens/:publicToken/status` + `GET /public/branches/:id/display` + `GET /public/availability` for 3 minutes.
- **Thresholds:** `p(95) < 500ms`, `http_req_failed < 0.01`, RPS `>= 100`.

### Scenario D — Query Plan Check (`EXPLAIN (ANALYZE, BUFFERS)`)
Capture plans against the 1M-row seeded DB for:
- `call-next` candidate query (must hit partial index `idx_tokens_call_next`, no full `Seq Scan` on `tokens`).
- Public status lookup (must hit `idx_tokens_public_hash` Index Scan).
- Analytics wait-times 30-day window for 1 branch (verify `idx_tokens_analytics` usage; note if rollup table/materialized view needed).

## 4. Hardware & Environment Template (Fill When Executed)

| Field | Value |
|---|---|
| Run Date (UTC) | `TBD` |
| Git Commit SHA | `TBD` |
| OS / Kernel | `TBD` |
| CPU (model, cores/threads) | `TBD` |
| RAM | `TBD` |
| Storage (NVMe / SSD / HDD) | `TBD` |
| Docker Desktop CPU / RAM allocation | `TBD` |
| Node.js / PostgreSQL / Redis / k6 versions | `TBD` |

## 5. Results Log Template (ALL UNMEASURED)

| Scenario | Seed Size | VUs | Duration | Throughput | p50 | p95 | p99 | Errors | Integrity Audit |
|---|---|---|---|---|---|---|---|---|---|
| A: Walk-in burst | TBD | 100 | TBD | UNMEASURED | UNMEASURED | UNMEASURED | UNMEASURED | UNMEASURED | UNMEASURED |
| B: 500 SSE conns | TBD | 500 | 120s | UNMEASURED | UNMEASURED | UNMEASURED | UNMEASURED | UNMEASURED | UNMEASURED |
| C: Mixed status reads | TBD | 500 | 180s | UNMEASURED | UNMEASURED | UNMEASURED | UNMEASURED | UNMEASURED | UNMEASURED |

## 6. Report Destination

Save raw k6 JSON/text outputs, SQL audit results, `EXPLAIN (ANALYZE, BUFFERS)` snippets, observed bottlenecks (e.g., `queue_sessions` row-lock serialization ceiling, PG connection pool sizing), and hardware metadata to:

```text
queueos/docs/performance/load-test-report.md
```
(Directory and report will be created in Milestone 6 when benchmarks are actually executed.)
