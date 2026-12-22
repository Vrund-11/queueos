# QueueOS — Security & Operations

**Status:** Design spec (no production deployment or live security audit performed yet).

## 1. Authentication & Session Security

- **Password hashing:** Argon2id (`memoryCost: 65536` KiB, `timeCost: 3`, `parallelism: 1`) via `@node-rs/argon2` or `argon2`. Never bcrypt < cost 10 or unsalted SHA.
- **Access tokens:** Short-lived JWT (`15m` TTL, HS256 with `>= 32-byte` secret from `JWT_ACCESS_SECRET`), held **in memory** on web client (never `localStorage`). Claims: `{ sub, orgIds, isPlatformAdmin, jti, iat, exp }`.
- **Refresh tokens:** Opaque CSPRNG 32-byte (256-bit) base64url string stored in HTTP-only cookie `qos_refresh` (`SameSite=Lax`, `Path=/api/v1/auth`, `Secure=true` when `NODE_ENV=production`).
  - Database stores only SHA-256 hash (`refresh_sessions.token_hash`).
  - **Rotation + reuse detection:** Every `/auth/refresh` marks old row `rotated_at = now()`, issues new row sharing `family_id`. Presenting an already-rotated token revokes **entire `family_id`** and returns `401 REFRESH_REUSED`.
- **Brute-force protection:** Login rate-limited per IP and per normalized email (`5 req/min` IP+email, `20 req/min` IP) via `@fastify/rate-limit` backed by Redis.

## 2. Multi-Tenant & Cross-Organisation Isolation

- Every authenticated request resolves active `organisation_id` + `memberships` from DB (or validated JWT org scope checked against active `memberships` row — revoked staff lose access immediately on next request or short cache TTL `<= 30s`).
- **Query discipline:** Every repository method for tenant-owned tables takes mandatory `orgId: string` and includes `eq(table.organisationId, orgId)` in `WHERE`. Never trust `organisationId` from request body for non-platform-admin roles.
- **Branch scoping:** `receptionist`, `service_agent`, `branch_manager` scoped to `membership.branch_id` when non-null.
- **Anti-enumeration:** Cross-org resource lookups return `404 NOT_FOUND` (identical body to missing row), not `403`.
- **Platform admin:** Explicit tenant header `X-Tenant-Org-Id` (logged on every write) required when acting on tenant resources.

## 3. Public Token Tracking & Zero-PII Guarantees

- **Entropy:** `public_status_token` and `public_manage_token` generated via `crypto.randomBytes(24).toString('base64url')` (**192 bits** entropy, 32 chars). Sequential IDs (`token_number`), database UUIDs, and short `confirmation_code`s are **never** accepted as unauthenticated lookup keys.
- **At-rest storage:** Store `HMAC-SHA256(PUBLIC_TOKEN_PEPPER, rawToken)` (unique partial index). Raw token returned once in creation response and email link, never persisted in DB or logs.
- **TTL / Expiry:** `public_token_expires_at` = end of `business_date` + 24h. Hourly `cleanup` job sets `public_status_token_hash = NULL`.
- **Response allowlist (strict Zod serialization):** Public status, display board, and SSE routes serialize through dedicated DTO schemas allowing only `displayCode`, `serviceName`, `branchName`, `status`, `positionAhead`, `estimatedWaitMinutes`, `isEstimate`, `estimateReason`, `activeCounters`, `counterName`, `queueSessionId`, `lastEventId`, `updatedAt`. `name`, `phone_or_email`, `accessibilityFlags`, `customerId`, `userId`, `appointmentId` are structurally impossible to emit.
- **Rate limits (Redis-backed):**
  - `GET /api/v1/public/tokens/:publicToken/status`: `60 req/min/IP`
  - `GET /api/v1/public/queues/:id/stream`: max `10` concurrent SSE connections per IP (`200` on TV display subnet via config override)
  - `GET /api/v1/public/availability`: `60 req/min/IP`
  - `POST /api/v1/public/walk-ins` & `POST /api/v1/appointments`: `10 req/min/IP`

## 4. Logging & Redaction (Pino)

Structured JSON logs with `requestId`, `method`, `path`, `statusCode`, `durationMs`, `orgId`, `actorId` (when authed).
**Mandatory Pino `redact` paths:**
- `req.headers.authorization`, `req.headers.cookie`, `res.headers["set-cookie"]`
- `*.password`, `*.passwordHash`, `*.refreshToken`, `*.accessToken`, `*.publicToken`, `*.manageToken`
- `*.phoneOrEmail`, `*.customer.name`, `*.email`, `*.phone`
- Strip raw `:publicToken` / `:manageToken` path params in request logs (log `/public/tokens/[REDACTED]/status`).

## 5. HTTP Hardening & Input Controls

- Fastify JSON body size limit: `64 KiB` (QueueOS has zero file uploads in v1).
- Strict Zod schemas with `.strict()` (reject unknown fields) on all mutating routes.
- `@fastify/helmet` headers: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` (allow `SAMEORIGIN` only on `/display/*` if kiosk embedded), strict CSP in prod, `HSTS` behind TLS.
- `@fastify/cors` locked to `WEB_ORIGIN` allowlist (never `*` with credentials).
- Parameterized Drizzle queries only — zero string-concatenated SQL.

## 6. `.env.example` Template

```dotenv
NODE_ENV=development
API_PORT=4000
WEB_ORIGIN=http://localhost:5173
DATABASE_URL=postgres://queueos:queueos_dev@localhost:5432/queueos
REDIS_URL=redis://localhost:6379
JWT_ACCESS_SECRET=dev-only-change-me-32-chars-minimum
JWT_ACCESS_TTL=15m
REFRESH_TOKEN_TTL_DAYS=7
PUBLIC_TOKEN_PEPPER=dev-only-pepper-change-me-32-chars
COOKIE_SECURE=false
SMTP_HOST=localhost
SMTP_PORT=1025
DEMO_SEED_PASSWORD=DevOnly-QueueOS-2026!
LOG_LEVEL=info
SSE_HEARTBEAT_MS=15000
SSE_EVENT_RETENTION_HOURS=24
```
Startup fails fast (`packages/config` Zod schema) if any required var is missing or if `NODE_ENV=production` still contains `dev-only` placeholders.

## 7. Backup & Restore Runbook (Local / Docker PG)

```bash
# Backup (custom compressed format)
docker exec -t queueos-postgres pg_dump -U queueos -Fc queueos > backup_$(date +%Y%m%d_%H%M%S).dump

# Restore into fresh DB
docker exec -i queueos-postgres pg_restore -U queueos -d queueos --clean --if-exists < backup_YYYYMMDD_HHMMSS.dump

# Smoke check after restore
docker exec -t queueos-postgres psql -U queueos -d queueos -c "\dt" -c "SELECT count(*) FROM queue_sessions;"
```
Verify restores periodically into a scratch database (backups are untested until restored).

## 8. DLQ, Retries & Worker Operations

- **Retry policy:** Exponential backoff (`1s → 2s → 4s → 8s → 16s`, max 5 attempts) on `notifications`, `reminders`, `outbox-relay`.
- **Dead-letter queue (DLQ):** Exhausted BullMQ jobs retained in failed set (max 5,000) and visible via `GET /api/v1/platform/dlq` (platform admin only). Replay via `POST /api/v1/platform/dlq/:jobId/retry` after fixing root cause (e.g., Mailpit restarted).
- **Outbox stuck guard:** Monitor `count(*) FROM outbox_events WHERE status = 'pending' AND created_at < now() - interval '30 seconds'`.
- **Cron/repeatable safety:** `expiry` and `cleanup` jobs are idempotent (`WHERE status = 'booked'`, `WHERE public_token_expires_at < now()`) so overlapping runs never double-decrement `slot_buckets`.

## 9. Health, Readiness & Graceful Shutdown

- `GET /health`: returns `200` if Node event loop responds (no DB/Redis dependency — avoids restart storms).
- `GET /ready`: checks PG `SELECT 1` (timeout 2s) and Redis `PING` (timeout 2s). Returns `503` if either fails.
- `SIGTERM` / `SIGINT` handler: stop accepting new connections → broadcast SSE reconnect hint & close open SSE streams → drain active HTTP requests (10s deadline) → close BullMQ workers cleanly → disconnect PG pool + Redis → exit `0`.

## 10. Local-Only Limitations & Responsible Use

- Demo healthcare tenant (**Sunrise Demo Clinic**) uses **100% fictional data**; do NOT store real patient health information (PHI), diagnoses, or medical records (no HIPAA/DPDP compliance claimed).
- No real SMS, WhatsApp, or payment gateways; Mailpit traps emails locally (`http://localhost:8025`).
- No external hosting configured yet; TLS termination, WAF, managed PG HA/PITR, secret manager, and centralized SIEM remain required before any real-world production deployment.
