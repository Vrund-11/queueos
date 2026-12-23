# QueueOS — Performance & Load-Test Report

## 1. Test Environment

- **Source Run**: GitHub Actions CI (`ubuntu-latest`), run `51326777847` on branch `chore/m6-qa-verify` (`2582f38`)
- **Stack**: PostgreSQL 16 (`btree_gist` / `pgcrypto`), Redis 7, Mailpit (`axllent/mailpit`), Node 24, Grafana k6 (`grafana/k6:latest`)
- **Rate-Limit Configuration**: `RATE_LIMIT_MAX=5000` on benchmark API port (`4001`) for k6 runs (`/api/v1/appointments` route cap `10/min` remains active; `smoke.js` paced at 2 VUs to respect `/display` `60/min` limit).
- **Scope Caveat**: CI runs in a single-runner Ubuntu container with 5,000 synthetically seeded tokens and slot buckets (`PERF_SEED_TOKENS=5000`). The larger 100-branch / 1,000,000-token / 500-SSE soak targets in `docs/PERFORMANCE.md` remain unmeasured on local hardware (Windows Docker daemon offline in dev environment).

---

## 2. Scale Seeding & EXPLAIN ANALYZE (`5,000` Tokens + Slot Buckets)

Command: `PERF_SEED_TOKENS=5000 pnpm db:seed:perf && pnpm db:explain`

| Query | Plan Summary | Planning Time | Execution Time |
|---|---|---:|---:|
| 1. Counter `call-next` ordered waiting queue scan (`LIMIT 10`) | Incremental Sort + `Index Scan Backward using idx_tokens_session_status` | `2.154 ms` | `0.905 ms` |
| 2. Public branch display active tokens scan (`LIMIT 25`) | Top-N heapsort + `Seq Scan on tokens` (3,000 matching rows in 5k seed) | `0.810 ms` | `2.642 ms` |
| 3. Slot bucket availability scan (`LIMIT 40`) | Top-N heapsort + `Seq Scan on slot_buckets` (5,002 matching rows in 5k seed) | `1.066 ms` | `3.183 ms` |
| 4. Worker grace-period expiry scan (`LIMIT 50`) | `Index Scan using idx_tokens_called_grace on tokens` | `0.141 ms` | `0.040 ms` |

---

## 3. k6 Load & Contention Measurements

| Scenario | VUs / Config | Iterations | Checks | p95 Latency | Notes |
|---|---|---:|---|---|---|
| `infra/k6/smoke.js` | 2 VUs, 10.1s | 48 | 146/146 (100%) | `17.51 ms` | `http_req_failed=0.00%` (145 HTTP requests across `/health`, `/branches`, `/display`, `/services`) |
| `infra/k6/booking-contention.js` | 10 VUs, 10 shared iters | 10 | 14/14 (100%, `rate==1`) | `218.6 ms` | `slotCapacity=1` (`GEN` on `north-clinic`); `9/14` non-2xx across 10 booking attempts + 4 setup/teardown calls (= 1 winner, 9 `409`/`429`, 0 `5xx`); `teardown` verified `slot.remaining >= 0` |

---

## 4. End-to-End, Accessibility & Unit Verification

- **Playwright (`pnpm test:e2e`, `E2E_FULL=1`)**: `5/5` passed in `30.4s` (`a11y.spec.ts` 2/2 WCAG 2.1 AA axe clean after `#0369A1` sky-700 contrast fixes, `queueos-e2e.spec.ts` 1/1 live booking -> walk-in -> zero-PII `/track/:publicToken` -> `/display` -> reception -> counter call/serve/complete -> analytics, `visual-qa.spec.ts` 2/2 desktop 1280px & mobile 375px `scrollWidth <= clientWidth`).
- **Vitest Unit & Integration**: `packages/config` (11/11), `packages/contracts` (11/11), `packages/ui` (1/1), `apps/worker` (34/34), `apps/web` (13/13), `apps/api` (21/21 against live PG16/Redis7) — `91/91` passed across 16 test files.
