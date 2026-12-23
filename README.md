# QueueOS

Reusable multi-tenant appointment scheduling and walk-in token-management engine for clinics, banks, government offices, salons, colleges, repair centres, and service desks.

> **Status:** Implemented across `apps/{api,web,worker}` and `packages/{config,contracts,ui}` (`v1.0.0-rc1`). CI verified in GitHub Actions run `51326777847` (`91/91` Vitest tests, `5/5` Playwright visual/WCAG/live E2E, `5,000` synthetic token/slot EXPLAIN ANALYZE, and k6 smoke + cap-1 booking contention). Local Windows verification covered unit tests and production builds (`PG`-dependent integration specs & full-stack E2E ran in CI Ubuntu containers due to offline Windows Docker). Measured benchmarks live in [docs/performance/load-test-report.md](./docs/performance/load-test-report.md).

## Documentation Index

| Document | Purpose |
|---|---|
| [PRD](./docs/PRD.md) | Condensed requirements, roles, workflows, non-goals, MVP acceptance criteria |
| [ARCHITECTURE](./docs/ARCHITECTURE.md) | Component diagram, modular monolith boundaries, request/event flows, failure modes |
| [DATA-MODEL](./docs/DATA-MODEL.md) | All 21 PostgreSQL tables, types, constraints, `btree_gist` exclusion, indexes, Drizzle migrations |
| [QUEUE-RULES-AND-SCHEDULING](./docs/QUEUE-RULES-AND-SCHEDULING.md) | Time zones, DST, slot capacity, atomic tokens, `call-next`, state machines, wait-time formula |
| [API-CONTRACT](./docs/API-CONTRACT.md) | `/api/v1` endpoints, auth, RBAC, idempotency, pagination, errors, JSON examples, SSE contract |
| [SCREENS-AND-FLOWS](./docs/SCREENS-AND-FLOWS.md) | 6 role UIs + privacy-safe TV/kiosk display board, states, responsive layout, WCAG 2.1 AA |
| [SECURITY-AND-OPERATIONS](./docs/SECURITY-AND-OPERATIONS.md) | Argon2id, JWT refresh rotation, cross-org isolation, public token security, backup/DLQ, `.env.example` |
| [TEST-PLAN](./docs/TEST-PLAN.md) | Unit, integration, concurrency, SSE replay, PII/isolation, Playwright E2E, k6 scenarios & commands |
| [IMPLEMENTATION-PLAN](./docs/IMPLEMENTATION-PLAN.md) | Milestones 1–6 checklist (all `[ ]`), dependencies, risks, exit gates |
| [DECISIONS](./docs/DECISIONS.md) | ADRs (stack, locking, exclusion constraints, opaque public tokens, SSE sequence, DST) |
| [PERFORMANCE](./docs/PERFORMANCE.md) | **Unmeasured** targets, k6 benchmark setup, hardware template, report destination |

**Source & playbook references:**
- [queueos-prd-techspec.md](./docs/queueos-prd-techspec.md)
- [00-build-playbook.md](../00-build-playbook.md)
- [ANTIGRAVITY-INSTRUCTIONS.md](../ANTIGRAVITY-INSTRUCTIONS.md)

## Prerequisites (Target)

- Node.js `22 LTS` + `pnpm` `9.x`
- Docker Desktop / Engine + Docker Compose v2 (PostgreSQL 16 with `btree_gist` & `pgcrypto`, Redis 7, Mailpit)
- `k6` (load tests only; optional during feature dev)
- Playwright browsers (E2E/a11y tests only: `pnpm exec playwright install chromium`)

## Target Folder Layout

```text
queueos/
  apps/
    api/          # Fastify 5 REST + SSE + OpenAPI (@fastify/swagger) + Pino
    worker/       # BullMQ workers (outbox-relay, reminders, expiry, analytics, notifications, cleanup)
    web/          # React 19 + Vite + Tailwind CSS + TanStack Query (all 6 roles + TV display board)
  packages/
    contracts/    # Zod schemas, state machines, SSE event types, DST/slot helpers, error codes
    db/           # Drizzle ORM schema, SQL migrations (btree_gist), seeds
    config/       # Zod-validated env loader & Pino logger factory
  infra/
    docker-compose.yml
  tests/
    load/         # k6 scripts (walk-in concurrency, SSE 500-conn, mixed reads)
  docs/
    performance/  # Future measured load-test-report.md
  .env.example
```

## Planned Environment Variables (`.env.example`)

Never commit real secrets. Production must inject distinct high-entropy values.

| Variable | Example (dev only) | Required |
|---|---|---|
| `NODE_ENV` | `development` | Yes |
| `API_PORT` | `4000` | Yes |
| `WEB_ORIGIN` | `http://localhost:5173` | Yes |
| `DATABASE_URL` | `postgres://queueos:queueos_dev@localhost:5432/queueos` | Yes |
| `REDIS_URL` | `redis://localhost:6379` | Yes |
| `JWT_ACCESS_SECRET` | `dev-only-change-me-32-chars-minimum` | Yes |
| `JWT_ACCESS_TTL` | `15m` | Yes |
| `REFRESH_TOKEN_TTL_DAYS` | `7` | Yes |
| `PUBLIC_TOKEN_HMAC_SECRET` | `dev-only-pepper-change-me-32-chars` | Yes |
| `COOKIE_SECURE` | `false` (`true` in prod) | Yes |
| `TRUST_PROXY` | `false` (`true` or hop count in prod) | No |
| `SMTP_HOST` / `SMTP_PORT` | `127.0.0.1` / `1025` (Mailpit) | Yes |
| `SMTP_SECURE` | `false` (`true` in prod) | No |
| `SEED_DEMO_PASSWORD` | `QueueDev123!` | Seed only |
| `LOG_LEVEL` | `info` | No |
| `SSE_HEARTBEAT_MS` | `15000` | No |
| `SSE_EVENT_RETENTION_HOURS` | `24` | No |

## Planned Commands (Not Yet Wired)

```bash
cp .env.example .env
docker compose -f infra/docker-compose.yml up -d
pnpm install
pnpm db:migrate
pnpm db:seed              # seeds fictional demo orgs; refused when NODE_ENV=production
pnpm dev                  # runs api (:4000), worker, web (:5173)
pnpm typecheck && pnpm lint
pnpm test                 # Vitest unit + integration (needs Docker PG + Redis)
pnpm test:e2e             # Playwright (e2e/)
pnpm db:seed:perf && pnpm db:explain
```

*(Note: Actual k6 scripts live under `infra/k6/`, Playwright suites under `e2e/`, and API schema/migrations under `apps/api/src/db/` and `apps/api/drizzle/`.)*

**Planned local URLs:** Web `http://localhost:5173` · API `http://localhost:4000/api/v1` · Swagger UI `http://localhost:4000/docs` · Mailpit `http://localhost:8025` · Health `http://localhost:4000/health` · Ready `http://localhost:4000/ready`.

## Planned Demo Script (Fictional Data Only)

Uses fictional **Sunrise Demo Clinic** (no real patient data) plus **Crestview Demo Clinic** (isolation demo):

1. Sign in as `admin@sunrise-demo.queueos.local`; inspect 2 branches (`North Clinic`, `South Annex`).
2. Verify 2 services (`General Intake` cap=1, `Lab Check-in` cap=3) and 3 counters (`C1`, `C2`, `C3`).
3. Customer books appointment on `North Clinic` / `General Intake`; capture confirmation code & opaque tracking link.
4. Open two receptionist tabs; issue walk-in tokens concurrently — verify sequential gap-free codes (`G-001`, `G-002`, ...).
5. Agent opens `C1`, calls next token — inspect selection explanation JSON (`reason`, `ruleVersion`, `factors`).
6. Open TV display board (`/display/north-clinic`) and customer tracking link — observe live SSE updates with zero PII.
7. Trigger concurrent walk-in burst (100 reqs) — assert zero duplicate `token_number` values.
8. Mark a called token `no_show`; call next to verify automatic advancement.
9. Transfer a waiting token from `General Intake` to `Lab Check-in` (`C3`); verify parent `transferred` + linked child `waiting`.
10. Open manager analytics for wait-time, service-time, and no-show metrics.

### Dev-Only Seed Accounts

All share `SEED_DEMO_PASSWORD` (`QueueDev123!`, dev only; blocked in `NODE_ENV=production`).

| Email | Role | Org / Scope |
|---|---|---|
| `platform@queueos.example` | `platform_admin` | All tenants |
| `admin@sunrise-demo.queueos.local` | `org_admin` | Sunrise Demo Clinic |
| `manager@sunrise-demo.queueos.local` | `branch_manager` | Sunrise — North Clinic |
| `agent1@sunrise-demo.queueos.local` | `service_agent` | Sunrise — North Clinic |
| `agent2@sunrise-demo.queueos.local` | `service_agent` | Sunrise — North Clinic |
| `reception@sunrise-demo.queueos.local` | `receptionist` | Sunrise — North Clinic |
| `customer@sunrise-demo.queueos.local` | `customer` | Sunrise Demo Clinic |
| `admin@crestview-demo.queueos.local` | `org_admin` | Crestview Demo Clinic (isolation test) |

## Planned Troubleshooting

| Symptom | Check / Fix |
|---|---|
| `type "btree_gist" does not exist` | Ensure Postgres image is standard `postgres:16` and migration runs `CREATE EXTENSION IF NOT EXISTS btree_gist;` with sufficient role privileges. |
| Port `5432` / `6379` / `1025` busy | Stop local Postgres/Redis/SMTP services or adjust port mapping in `infra/docker-compose.yml` + `.env`. |
| SSE stalls behind proxy | Confirm `X-Accel-Buffering: no`, `Cache-Control: no-cache`, and proxy read timeout `> SSE_HEARTBEAT_MS`. |
| `db:seed` refuses to run | Seed aborts if `NODE_ENV=production` to prevent demo passwords entering production. |
| Mailpit shows no emails | Ensure `apps/worker` is running (`outbox-relay` + `notifications` queues) and `SMTP_PORT=1025`. |
