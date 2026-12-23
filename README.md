# QueueOS

![Status](https://img.shields.io/badge/release-v1.0.0--rc1-059669?style=flat-square)
![Node](https://img.shields.io/badge/node-%3E%3D24.0.0-0284C7?style=flat-square)
![Vitest](https://img.shields.io/badge/vitest-91%2F91%20passed-059669?style=flat-square)
![Playwright](https://img.shields.io/badge/playwright-5%2F5%20passed-059669?style=flat-square)
![PostgreSQL](https://img.shields.io/badge/postgres-16%20%2B%20btree__gist-336791?style=flat-square)

Reusable multi-tenant appointment scheduling and walk-in token-management engine for clinics, banks, government offices, salons, colleges, repair centres, and service desks.

> **Release `v1.0.0-rc1`:** Implemented across `apps/{api,web,worker}` and `packages/{config,contracts,ui}`. CI verified in GitHub Actions run `51326777847` (`91/91` Vitest tests, `5/5` Playwright visual/WCAG/live E2E, `5,000`-row synthetic `EXPLAIN ANALYZE`, and Grafana k6 smoke + cap-1 booking contention). Measured benchmarks live in [docs/performance/load-test-report.md](./docs/performance/load-test-report.md).

---

## Screenshots

All screenshots below were captured from the live Vite + Fastify + PostgreSQL 16 + Redis 7 stack seeded with the fictional **Sunrise Demo Clinic** dataset.

### Public Landing & Booking Flow

| Public Landing (`/` · 1440×900) | DST-Aware Booking (`/book` · 1440×900) |
| :---: | :---: |
| ![QueueOS public landing page with live preview card](./docs/images/landing.png) | ![QueueOS appointment booking flow with local timezone slots](./docs/images/book-appointment.png) |

### Waiting-Room Display & Staff Consoles

| Zero-PII TV Display Board (`/display/:branchId` · 1440×900) | Agent Counter Console (`/counter` · 1440×900) |
| :---: | :---: |
| ![QueueOS dark zero-PII waiting-room TV display board](./docs/images/tv-display-board.png) | ![QueueOS agent counter console with active call and up-next queue](./docs/images/counter-console.png) |

### Analytics, Admin & Mobile Reception

| Branch & Queue Analytics (`/analytics` · 1440×900) | Manager & Admin Console (`/admin/branches` · 1440×900) |
| :---: | :---: |
| ![QueueOS branch analytics dashboard with KPI cards and Recharts volume graph](./docs/images/analytics-dashboard.png) | ![QueueOS manager and admin console showing branches, edit/deactivate actions, and add branch form](./docs/images/admin-console.png) |

| Reception Desk Mobile (`/reception` · 375×812) | |
| :---: | :---: |
| ![QueueOS mobile reception desk view at 375px width](./docs/images/reception-mobile.png) | |

---

## Key Operational Capabilities

- **Isolated Staff Visitor Customers:** Walk-ins and bookings created by staff associate with distinct visitor `customers` records (`userId: null`) rather than overwriting a shared user-linked profile, while public branch booking/walk-in routes stay isolated from staff `X-Tenant-Org-Id` headers.
- **Self-Service Appointment Hydration (`/manage/:manageToken`):** Hydrates appointment branch, service, local slot, and branch timezone via `GET /api/v1/public/appointments/:manageToken`, locking branch/service context during atomic reschedule or cancellation.
- **Branch Initialization & Full Admin CRUD (`/admin/*`):** Supports initial default `operating_hours` and `queue_policy` initialization for newly created branches alongside full CRUD for branches, services, counters (with agent assignment), break periods, org-wide holidays, slot capacity overrides, and staff invitations.
- **Session Lifecycle & Booked Arrivals Check-In (`/reception`):** Staff can explicitly open, pause, or close daily service queue sessions, search today's booked arrivals by visitor name or confirmation code, and check visitors in to the matching service queue.
- **Zero-PII `UP NEXT` TV Display (`/display`, `/display/:branchId`):** Streams `NOW CALLING`, `CURRENTLY SERVING`, and per-service `UP NEXT` masked token queues with live SSE updates and `READY` fallback when sessions are idle.
- **Customer Portal (`/me/appointments`, `/me/tokens`):** Authenticated visitors can track active queue tokens at `/me/tokens`, self check in with instant tracking links, and reschedule appointments inline in branch-local time.
- **Platform Admin Org Switcher & DLQ Inspector (`/platform/organisations`, `/platform/dlq`):** Platform admins can switch active inspected tenant context via `X-Tenant-Org-Id`, manage tenant statuses/counts, inspect redacted dead-letter job payloads, and confirm retries.

---

## Documentation Index

| Document | Purpose |
|---|---|
| [PRD](./docs/PRD.md) | Condensed requirements, roles, workflows, non-goals, and MVP acceptance criteria |
| [ARCHITECTURE](./docs/ARCHITECTURE.md) | Component diagram, modular monolith boundaries, request/event flows, and failure modes |
| [DATA-MODEL](./docs/DATA-MODEL.md) | 21 PostgreSQL tables, constraints, `btree_gist` exclusion, indexes, and Drizzle migrations |
| [QUEUE-RULES-AND-SCHEDULING](./docs/QUEUE-RULES-AND-SCHEDULING.md) | Time zones, DST handling, slot capacity, atomic tokens, `call-next`, state machines, and wait-time formula |
| [API-CONTRACT](./docs/API-CONTRACT.md) | `/api/v1` endpoints, auth, RBAC, idempotency, pagination, errors, and SSE contract |
| [SCREENS-AND-FLOWS](./docs/SCREENS-AND-FLOWS.md) | 6 role UIs + privacy-safe TV/kiosk display board, responsive layout, and WCAG 2.1 AA |
| [SECURITY-AND-OPERATIONS](./docs/SECURITY-AND-OPERATIONS.md) | Argon2id, JWT refresh rotation, cross-org isolation, public token security, and backup/DLQ |
| [TEST-PLAN](./docs/TEST-PLAN.md) | Unit, integration, concurrency, SSE replay, PII/isolation, Playwright E2E, and k6 scenarios |
| [IMPLEMENTATION-PLAN](./docs/IMPLEMENTATION-PLAN.md) | Milestones 1–6 completion status, dependencies, and exit gates |
| [DECISIONS](./docs/DECISIONS.md) | ADRs (stack, locking, exclusion constraints, opaque public tokens, SSE sequence, DST) |
| [PERFORMANCE](./docs/PERFORMANCE.md) | Scale soak plan (`1M` tokens / `500` SSE) and local hardware benchmark checklist |
| [Load-Test Report](./docs/performance/load-test-report.md) | Measured CI benchmarks (`5,000` tokens `EXPLAIN ANALYZE`, k6 smoke & contention, E2E/Vitest) |
| [PRD & Tech Spec](./docs/queueos-prd-techspec.md) | Full origin product & technical specification |

---

## Prerequisites

- **Node.js** `>= 24.0.0` + **pnpm** `>= 12.0.0` (`pnpm@12.21.0`)
- **Docker** + **Docker Compose v2** (PostgreSQL 16 with `btree_gist` & `pgcrypto`, Redis 7, Mailpit)
- **Playwright Chromium** (for E2E/a11y tests: `pnpm exec playwright install chromium`)
- **k6** (optional; load-test runs via `infra/k6/*.js` or `grafana/k6:latest`)

---

## Repository Layout

```text
queueos/
  apps/
    api/
      drizzle/            # Drizzle SQL migrations (incl. btree_gist exclusion constraints)
      src/
        db/               # Drizzle client, schema/ (auth, tenancy, scheduling, queues, operations), migrate, seed, seed-perf, explain
        lib/              # DST slots, idempotency, public HMAC tokens, queue TX/SKIP LOCKED, SSE publisher
        modules/          # Fastify 5 modules (auth, catalog, appointments, queues, realtime, analytics, notifications, public, platform)
        plugins/          # Auth/RBAC & tenant guards
    worker/
      src/
        handlers/         # BullMQ workers (outbox-relay, reminders, expiry, analytics, notifications, cleanup)
        dlq.ts            # Dead-letter queue redaction & handling
    web/
      src/
        components/       # Shared UI shell, alerts, badges, modals
        lib/              # Typed API client, auth context, SSE hook, chime audio, formatting
        pages/            # Landing, Auth, Book, Join, Track, Display, Manage, Customer, Reception, Counter, Analytics, Admin, Notifications
  packages/
    config/               # Zod-validated env loader, secret/PII redactor, Pino logger factory
    contracts/            # Zod schemas, enums, and token/appointment state machines
    ui/                   # Shared Tailwind/design-system tokens & helpers
  design-system/
    queueos/              # MASTER.md, tokens.css, tokens.json
  e2e/                    # Playwright suites (a11y.spec.ts, queueos-e2e.spec.ts, visual-qa.spec.ts)
  infra/
    docker-compose.yml    # PostgreSQL 16, Redis 7, Mailpit
    k6/                   # Runnable k6 scripts (smoke.js, booking-contention.js)
  docs/
    images/               # Live UI screenshots
    performance/          # Measured CI load-test report
  .env.example
  playwright.config.ts
```

---

## Environment Variables (`.env.example`)

Copy `.env.example` to `.env` before running locally. Never commit real secrets; `NODE_ENV=production` rejects placeholder secrets, default demo passwords, and insecure cookies at startup via `@queueos/config`.

| Variable | Example (dev only) | Default / Notes |
|---|---|---|
| `NODE_ENV` | `development` | `development` \| `test` \| `production` |
| `API_PORT` | `4000` | Fastify HTTP port |
| `API_HOST` | `0.0.0.0` | Fastify bind host |
| `APP_ORIGIN` | `http://localhost:5173` | Primary origin used in public links & CORS (`https://` required in prod) |
| `WEB_ORIGIN` | `http://localhost:5173` | Optional extra CORS origin |
| `DATABASE_URL` | `postgres://queueos:queueos_dev@127.0.0.1:5432/queueos` | Required PostgreSQL 16 URL |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Redis 7 URL for BullMQ & SSE pub/sub |
| `JWT_ACCESS_SECRET` | `dev-only-change-me-32-chars-minimum` | Required, `>= 32` chars |
| `JWT_ACCESS_TTL` | `15m` | Access JWT lifetime |
| `REFRESH_TOKEN_TTL_DAYS` | `7` | Rotating HTTP-only refresh cookie TTL |
| `PUBLIC_TOKEN_HMAC_SECRET` | `dev-only-pepper-change-me-32-chars` | Required, `>= 32` chars |
| `COOKIE_SECURE` | `false` | Must be `true` in production |
| `TRUST_PROXY` | `false` | `false`, `true`, or hop count (`0..10`) |
| `SMTP_HOST` / `SMTP_PORT` | `127.0.0.1` / `1025` | Mailpit SMTP defaults (`SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` optional) |
| `SMTP_FROM` | `noreply@queueos.local` | Sender address |
| `SEED_DEMO_PASSWORD` | `QueueDev123!` | Dev seed password only (`db:seed` aborts in `production`) |
| `LOG_LEVEL` | `info` | Pino level (`fatal`..`silent`) |
| `SSE_HEARTBEAT_MS` | `15000` | SSE keepalive interval |
| `SSE_EVENT_RETENTION_HOURS` | `24` | Replay buffer retention window |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS` | `120` / `60000` | Global API rate limit window |

---

## Local Setup & Commands

```bash
cp .env.example .env
pnpm infra:up             # starts Postgres 16, Redis 7, Mailpit via infra/docker-compose.yml
pnpm install
pnpm db:migrate           # runs Drizzle SQL migrations in apps/api/drizzle/
pnpm db:seed              # seeds fictional demo orgs; refused when NODE_ENV=production

# Run services in separate terminals
pnpm dev:api              # Fastify API on :4000
pnpm dev:worker           # BullMQ background workers
pnpm dev:web              # Vite React app on :5173 (proxies /api -> 127.0.0.1:4000)
```

### Verification & Utility Scripts

```bash
pnpm build                # builds packages/* then apps/*
pnpm typecheck            # workspace TypeScript check
pnpm lint                 # ESLint across packages/* and apps/*
pnpm test                 # Vitest suites across all workspace packages (API integration tests use PG + Redis)
pnpm test:e2e             # Playwright suite (e2e/)
pnpm db:seed:perf         # synthetic scale seed (e.g. PERF_SEED_TOKENS=5000)
pnpm db:explain           # EXPLAIN ANALYZE against hot queue, display, slot, and worker queries
pnpm infra:down           # stops Docker Compose stack
```

**Local URLs:** Web `http://localhost:5173` · API `http://localhost:4000/api/v1` · Swagger UI `http://localhost:4000/docs` · Mailpit `http://localhost:8025` · Health `http://localhost:4000/health` · Ready `http://localhost:4000/ready`.

---

## Demo Script (Fictional Data Only)

Uses fictional **Sunrise Demo Clinic** (`America/New_York`) and **Crestview Demo Clinic** (`Europe/London`, tenant isolation demo):

1. Sign in at `/login` as `admin@sunrise-demo.queueos.local`; inspect branches (`North Clinic`, `South Annex`), services (`General Intake` cap=1, `Lab Check-in` cap=3), and counters (`Counter 1`–`Counter 3`).
2. Visit `/book` to pick a branch, service, and DST-aware local slot; capture the confirmation code and opaque `/manage/:manageToken` link.
3. Sign in as `reception@sunrise-demo.queueos.local` on `/reception`; issue walk-in tokens or check in a confirmation code to generate sequential codes (`G-001`, `G-002`, ...).
4. Sign in as `agent1@sunrise-demo.queueos.local` on `/counter`; press **Call Next** and expand **Why selected?** to inspect the rule explanation (`reason`, `ruleVersion`, `factors`).
5. Open `/display` (or `/display/:branchId`) and `/track/:publicToken` to observe live zero-PII SSE updates (`Now Calling`, `Currently Serving`, queue counts).
6. Use **Start Serving**, **Complete**, **No-Show**, **Requeue**, or **Transfer** from the Counter Console; review wait-time, SLA compliance, and counter throughput as `manager@sunrise-demo.queueos.local` on `/analytics`.

### Dev-Only Seed Accounts

All accounts share `SEED_DEMO_PASSWORD` (`QueueDev123!`, dev only; seeding aborts when `NODE_ENV=production`).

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

---

## Verified CI & Load-Test Benchmarks

Measured in GitHub Actions (`ubuntu-latest`, PostgreSQL 16 + Redis 7 + Mailpit + Node 24 + `grafana/k6:latest`, run `51326777847`). Full tables and caveats are in [docs/performance/load-test-report.md](./docs/performance/load-test-report.md).

- **Vitest (`pnpm test`)**: `91/91` passed across 16 test files (`packages/config` 11, `packages/contracts` 11, `packages/ui` 1, `apps/worker` 34, `apps/web` 13, `apps/api` 21 against live PG16/Redis7).
- **Playwright (`E2E_FULL=1 pnpm test:e2e`)**: `5/5` passed in `30.4s` (`a11y.spec.ts` WCAG 2.1 AA axe clean, `queueos-e2e.spec.ts` live end-to-end flow, `visual-qa.spec.ts` desktop 1280px & mobile 375px overflow clean).
- **`EXPLAIN ANALYZE` (`PERF_SEED_TOKENS=5000 pnpm db:seed:perf && pnpm db:explain`)**:
  - Counter `call-next` waiting scan (`LIMIT 10`): `0.905 ms` execution (`idx_tokens_session_status`)
  - Public branch display scan (`LIMIT 25`): `2.642 ms` execution
  - Slot bucket availability scan (`LIMIT 40`): `3.183 ms` execution
  - Worker grace-period expiry scan (`LIMIT 50`): `0.040 ms` execution (`idx_tokens_called_grace`)
- **k6 Load & Contention**:
  - `infra/k6/smoke.js` (2 VUs, 10.1s, 48 iterations): `146/146` checks passed (`100%`), `0.00%` failed requests, `17.51 ms` p95 latency.
  - `infra/k6/booking-contention.js` (10 VUs, 10 shared iterations on `slotCapacity=1`): `14/14` checks passed (`100%`), `218.6 ms` p95 latency, exactly 1 winner, 9 expected `409`/`429` rejections, `0` `5xx`, `slot.remaining >= 0` verified.

---

## Troubleshooting

| Symptom | Check / Fix |
|---|---|
| `type "btree_gist" does not exist` | Ensure PostgreSQL 16 is running and `pnpm db:migrate` can execute `CREATE EXTENSION IF NOT EXISTS btree_gist;`. |
| Port `5432` / `6379` / `1025` / `4000` / `5173` busy | Stop conflicting local services or update port mappings in `infra/docker-compose.yml` and `.env`. |
| SSE stalls behind reverse proxy | Ensure `X-Accel-Buffering: no`, `Cache-Control: no-cache`, and proxy read timeout exceeds `SSE_HEARTBEAT_MS` (`15000`). |
| `db:seed` refuses to run | `apps/api/src/db/seed.ts` intentionally aborts when `NODE_ENV=production` to protect production environments from demo credentials. |
| Mailpit shows no emails | Confirm `pnpm dev:worker` is running (`outbox-relay` + `notifications` queues) and `SMTP_PORT=1025`. |
