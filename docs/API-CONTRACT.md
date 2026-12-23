# QueueOS — API Contract

**Base path:** `/api/v1` · **Health probes:** `GET /health`, `GET /ready` (root, unauthenticated, outside rate limit).
**OpenAPI:** Auto-generated via `@fastify/swagger` at `GET /docs` and `GET /openapi.json` (dev/internal).
**Status:** Design spec (endpoints not yet implemented).

## 1. Conventions & Headers

- Content type: `application/json` (except SSE `text/event-stream`).
- **Request ID:** Echo/generate `X-Request-Id` (UUIDv4) on every response and Pino log line.
- **Idempotency:** Required on `POST /appointments`, `POST /walk-ins`, `POST /appointments/:id/reschedule`, `POST /tokens/:id/transfer` (optional but strongly recommended on check-in/cancel). Send `Idempotency-Key: <16-128 chars>`.
  - Same `(scope_key, method, path, key)` + same canonical body hash → return cached status & JSON body with header `X-Idempotent-Replay: true`.
  - Same key + different body hash → `409 IDEMPOTENCY_CONFLICT`.
- **Auth:** `Authorization: Bearer <accessJwt>` (15m TTL). Refresh uses HTTP-only cookie `qos_refresh` (`SameSite=Lax`, `Path=/api/v1/auth`).
- **Pagination:** Cursor-based on list/analytics endpoints: `?cursor=<opaque>&limit=25` (default 25, max 100). Response envelope:
  ```json
  { "data": [...], "page": { "nextCursor": "eyJ...", "hasMore": true } }
  ```
- **Error Envelope:**
  ```json
  {
    "error": {
      "code": "INVALID_TRANSITION",
      "message": "Cannot transition token from 'transferred' to 'no_show'",
      "details": { "currentStatus": "transferred", "requestedAction": "no_show" },
      "requestId": "7d1a8d7e-5a8b-4e0e-a1b2-3c4d5e6f7a8b"
    }
  }
  ```

| HTTP | Error Codes |
|---|---|
| `400` | `VALIDATION_ERROR`, `INVALID_CURSOR`, `INVALID_TIMEZONE` |
| `401` | `UNAUTHENTICATED`, `TOKEN_EXPIRED`, `REFRESH_REUSED` |
| `403` | `FORBIDDEN`, `ROLE_REQUIRED`, `PUBLIC_WALK_IN_DISABLED` |
| `404` | `NOT_FOUND` (also returned for cross-org resource IDs to avoid enumeration) |
| `409` | `SLOT_FULL`, `INVALID_TRANSITION`, `QUEUE_FULL`, `QUEUE_CLOSED`, `DAILY_CAPACITY_REACHED`, `COUNTER_NOT_OPEN`, `COUNTER_BUSY`, `NO_SERVICES_ASSIGNED`, `IDEMPOTENCY_CONFLICT`, `CUTOFF_EXCEEDED`, `GRACE_PERIOD_ACTIVE`, `VERSION_CONFLICT` |
| `429` | `RATE_LIMITED` (with `Retry-After`) |
| `503` | `SERVICE_UNAVAILABLE` |

## 2. Endpoint Matrix

### Health
| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/health` | None | Process liveness (`200 { status: "ok" }`) |
| `GET` | `/ready` | None | Checks PG `SELECT 1` + Redis `PING` (`200` or `503`) |

### Auth
| Method | Path | Auth | Notes |
|---|---|---|---|
| `POST` | `/api/v1/auth/login` | None (rate-limited) | Verifies Argon2id; returns `accessToken` + sets `qos_refresh` cookie |
| `POST` | `/api/v1/auth/refresh` | Cookie | Rotates refresh token; detects reuse & revokes family |
| `POST` | `/api/v1/auth/logout` | Cookie / Bearer | Revokes refresh family, clears cookie |
| `GET` | `/api/v1/auth/me` | Bearer | User profile + active org/branch memberships |

### Public APIs (Unauthenticated — Rate-Limited, **Strictly Zero PII**)
| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/v1/public/branches` | Active branches (`id`, `slug`, `name`, `timezone`, `address`, org name) |
| `GET` | `/api/v1/public/branches/:branchId/services` | Active services (`id`, `name`, `code`, `tokenPrefix`, `slotDurationMinutes`, `averageDurationMinutes`, `slotCapacity`) |
| `GET` | `/api/v1/public/availability?branchId=&serviceId=&date=YYYY-MM-DD` | DST-safe slot list with `remaining`, `slotStartUtc`, `slotStartLocal`, `utcOffset` |
| `GET` | `/api/v1/public/branches/:branchId/display` | TV/kiosk board payload: active calls + waiting counts + estimates (**token codes only**) |
| `GET` | `/api/v1/public/tokens/:publicToken/status` | Single-token lookup via **opaque CSPRNG 192-bit `public_status_token`** (NOT sequential ID or UUID). Zero PII! |
| `POST` | `/api/v1/public/walk-ins` | Allowed only if `queue_policies.allow_public_walk_in = true`; strict rate limit |
| `POST` | `/api/v1/public/appointments/:manageToken/cancel` | Self-service cancel via opaque `public_manage_token` |
| `GET` | `/api/v1/public/appointments/:manageToken` | Zero-PII booking summary (`branchId`, `branchName`, `branchTimezone`, `serviceId`, `serviceName`, `slotStartUtc`, `status`) |
| `POST` | `/api/v1/public/appointments/:manageToken/reschedule` | Self-service reschedule via opaque `public_manage_token` |
| `POST` | `/api/v1/public/appointments/check-in` | Confirmation-code check-in across branch/service queues |
| `GET` | `/api/v1/public/queues/:queueSessionId/stream` | SSE stream (zero PII), supports `Last-Event-ID` replay or `queue.snapshot` |
| `GET` | `/api/v1/public/queues/:queueSessionId/summary` | Poll fallback if SSE/Redis unavailable (zero PII) |

### Customer / Appointment APIs
| Method | Path | Roles | Notes |
|---|---|---|---|
| `POST` | `/api/v1/appointments` | Public (if enabled) or any authenticated | Requires `Idempotency-Key`; returns `confirmationCode`, `manageUrl`, `slotStartUtc` |
| `GET` | `/api/v1/appointments/me` | `customer` | Own appointments (cursor paginated) |
| `POST` | `/api/v1/appointments/:appointmentId/cancel` | `customer` (owner), `receptionist`, `branch_manager`, `org_admin` | Cutoff enforced for customer |
| `POST` | `/api/v1/appointments/:appointmentId/reschedule` | same | Requires `Idempotency-Key`; atomic release + rebook |
| `POST` | `/api/v1/appointments/:appointmentId/check-in` | `customer` (owner), `receptionist`, `branch_manager`, `org_admin` | Direct appointment check-in (resolves/opens service queue session) |
| `POST` | `/api/v1/queues/:queueSessionId/check-in` | `customer` (owner), `receptionist`, `branch_manager`, `org_admin` | Transitions `booked → checked_in → waiting` |
| `GET` | `/api/v1/tokens/me` | Authenticated | Customer's own queue tokens & live wait position |
| `GET` | `/api/v1/tokens/:tokenId/status` | Authenticated owner or branch staff | Full token detail scoped to `organisation_id` |
| `GET` | `/api/v1/queues/:queueSessionId/stream` | Authenticated branch staff | SSE stream with same replay contract + operational metadata (still no PII unless needed) |

### Reception APIs
| Method | Path | Roles | Notes |
|---|---|---|---|
| `POST` | `/api/v1/walk-ins` | `receptionist`, `branch_manager`, `org_admin` | Requires `Idempotency-Key`; atomic token generation |
| `GET` | `/api/v1/branches/:branchId/queues/today` | `receptionist`, `service_agent`, `branch_manager`, `org_admin` | Today's sessions, waiting counts, counters, booked arrivals, wait estimates |
| `POST` | `/api/v1/branches/:branchId/queue-sessions` | `receptionist`, `branch_manager`, `org_admin` | Explicitly create/set today's service queue session status |
| `POST` | `/api/v1/queue-sessions/:queueSessionId/{open,pause,close}` | `receptionist`, `branch_manager`, `org_admin` | Open/pause/close queue session lifecycle |
| `POST` | `/api/v1/tokens/:tokenId/check-in` | `receptionist`, `branch_manager`, `org_admin` | Check in appointment token |
| `POST` | `/api/v1/tokens/:tokenId/cancel` | `receptionist`, `branch_manager`, `org_admin` | Cancel `booked` or `waiting` token |
| `POST` | `/api/v1/tokens/:tokenId/priority` | `branch_manager`, `org_admin` (staff override) | Explicit boost + required `reason`; logs `token.priority_overridden` |

### Staff / Counter APIs
| Method | Path | Roles | Notes |
|---|---|---|---|
| `POST` | `/api/v1/counters/:counterId/open` | `service_agent`, `branch_manager`, `org_admin` | Sets counter `open` |
| `POST` | `/api/v1/counters/:counterId/pause` | same | Sets counter `paused` |
| `POST` | `/api/v1/counters/:counterId/close` | same | Sets counter `closed` (fails `409` if holding active token) |
| `POST` | `/api/v1/counters/:counterId/call-next` | same | Deadlock-safe `SKIP LOCKED`; returns token + explanation JSON |
| `POST` | `/api/v1/tokens/:tokenId/start` | same | `called → serving` |
| `POST` | `/api/v1/tokens/:tokenId/complete` | same | `serving → completed` |
| `POST` | `/api/v1/tokens/:tokenId/no-show` | same | `called → no_show` (checks grace period) |
| `POST` | `/api/v1/tokens/:tokenId/requeue` | same | `called → waiting` (checks policy + `max_requeue_count`) |
| `POST` | `/api/v1/tokens/:tokenId/abandon` | same | `serving → abandoned` |
| `POST` | `/api/v1/tokens/:tokenId/transfer` | same | Requires `Idempotency-Key`; `waiting → transferred` + child `waiting` |

### Admin, Analytics & Platform APIs
| Method | Path | Roles | Notes |
|---|---|---|---|
| `POST` / `PATCH` / `DELETE` | `/api/v1/branches`, `/api/v1/branches/:branchId` | `org_admin` | Create/update/deactivate branch & IANA timezone |
| `POST` / `PATCH` / `DELETE` | `/api/v1/services`, `/api/v1/services/:serviceId` | `org_admin` | Create/update/delete service & `slot_capacity` |
| `POST` / `PATCH` / `DELETE` | `/api/v1/counters`, `/api/v1/counters/:counterId` | `branch_manager`, `org_admin` | Counter CRUD + `assignedUserId` + `counter_services` mapping |
| `PUT` | `/api/v1/branches/:branchId/operating-hours` | `branch_manager`, `org_admin` | Weekly schedule + break periods |
| `POST` / `DELETE` | `/api/v1/holidays`, `/api/v1/holidays/:holidayId` | `branch_manager`, `org_admin` | Full/partial holidays (branch or org-wide) |
| `GET` / `PUT` | `/api/v1/slot-buckets`, `/api/v1/slot-buckets/capacity` | `branch_manager`, `org_admin` | Inspect/override per-slot bucket capacity |
| `POST` / `PUT` | `/api/v1/queue-policies`, `/api/v1/queue-policies/:policyId` | `branch_manager`, `org_admin` | Create policy or bump `rule_version` on change |
| `POST` / `PATCH` | `/api/v1/memberships`, `/api/v1/memberships/:id` | `org_admin` | Staff invitations & role/branch assignments |
| `GET` / `POST` / `DELETE` | `/api/v1/invitations`, `/:id/resend`, `/:id` | `org_admin`, `branch_manager` (read) | List/resend/revoke pending staff invitations |
| `GET` | `/api/v1/analytics/wait-times?branchId=&from=&to=` | `branch_manager`, `org_admin` | Avg wait, avg service, SLA compliance, queue length by hour |
| `GET` | `/api/v1/analytics/no-shows?branchId=&from=&to=` | same | No-show rate, served/counter, appointment utilisation |
| `GET` | `/api/v1/notifications` / `POST /api/v1/notifications/:id/read` | Authenticated | Own in-app notifications |
| `GET` / `POST` / `PATCH` | `/api/v1/platform/organisations`, `/:id` | `platform_admin` | Tenant management |
| `GET` / `POST` | `/api/v1/platform/dlq`, `/api/v1/platform/dlq/:jobId/retry` | `platform_admin` | Inspect/retry failed BullMQ/outbox jobs |

## 3. JSON Examples

### 3.1 Book Appointment (`POST /api/v1/appointments`)
Request (`Idempotency-Key: req-bk-20261101-9f3a8c1b`):
```json
{
  "branchId": "0195f001-aaaa-7000-8000-000000000001",
  "serviceId": "0195f002-bbbb-7000-8000-000000000001",
  "slotStartUtc": "2026-11-01T05:30:00.000Z",
  "customer": {
    "name": "Asha Demo",
    "phoneOrEmail": "asha.demo@example.test",
    "accessibilityFlags": { "elderly": false }
  }
}
```
Response `201 Created`:
```json
{
  "appointmentId": "0195f100-cccc-7000-8000-000000000099",
  "status": "booked",
  "confirmationCode": "QS-8F3K9M",
  "branchTimezone": "America/New_York",
  "businessDate": "2026-11-01",
  "slotStartUtc": "2026-11-01T05:30:00.000Z",
  "slotEndUtc": "2026-11-01T06:00:00.000Z",
  "slotUtcOffset": "-04:00",
  "manageUrl": "http://localhost:5173/manage/s8KqR2v9LmX4pN7wY1bZ5cF0hJ3dG6tA"
}
```

### 3.2 Create Walk-In (`POST /api/v1/walk-ins`)
Request (`Idempotency-Key: req-wi-20261101-4a7e1b9c`):
```json
{
  "branchId": "0195f001-aaaa-7000-8000-000000000001",
  "serviceId": "0195f002-bbbb-7000-8000-000000000001",
  "customer": {
    "name": "Rohan Demo",
    "phoneOrEmail": "rohan.demo@example.test",
    "accessibilityFlags": { "elderly": true }
  }
}
```
Response `201 Created`:
```json
{
  "tokenId": "0195f1a2-7c4e-7b21-9f30-4f1a8e22c910",
  "queueSessionId": "0195f199-0001-7000-8000-000000000001",
  "displayCode": "G-014",
  "tokenNumber": 14,
  "status": "waiting",
  "positionAhead": 3,
  "estimatedWaitMinutes": 15,
  "isEstimate": true,
  "estimateReason": "configured_average",
  "publicTrackingUrl": "http://localhost:5173/track/K9mP4xR2vQ8nL5wZ1bY7cF3hJ6dG0tSa",
  "publicStatusExpiresAt": "2026-11-02T23:59:59.000Z"
}
```

### 3.3 Call Next (`POST /api/v1/counters/:counterId/call-next`)
Response `200 OK`:
```json
{
  "token": {
    "id": "0195f1a2-7c4e-7b21-9f30-4f1a8e22c910",
    "displayCode": "G-014",
    "serviceCode": "GEN",
    "source": "walk_in",
    "status": "called",
    "counterId": "0195f003-dddd-7000-8000-000000000001",
    "counterName": "Counter 1",
    "calledAt": "2026-11-01T10:15:02.114Z",
    "version": 2
  },
  "selection": {
    "tokenId": "0195f1a2-7c4e-7b21-9f30-4f1a8e22c910",
    "reason": "accessibility_priority_then_fifo",
    "ruleVersion": 4,
    "factors": {
      "orderingMode": "appointment_priority",
      "basePriority": 0,
      "appointmentBoost": 0,
      "accessibilityBoost": 30,
      "staffOverrideBoost": 0,
      "computedPriority": 30,
      "preferredCounterMatched": false,
      "waitingSeconds": 412,
      "tieBreaker": "created_at_asc_id_asc"
    }
  }
}
```

### 3.4 Reschedule (`POST /api/v1/appointments/:appointmentId/reschedule`)
Request (`Idempotency-Key: req-rs-20261101-7c2b9e4a`):
```json
{
  "newSlotStartUtc": "2026-11-01T07:00:00.000Z",
  "reason": "Schedule conflict"
}
```
Response `200 OK`:
```json
{
  "previousAppointmentId": "0195f100-cccc-7000-8000-000000000099",
  "previousStatus": "rescheduled",
  "appointment": {
    "appointmentId": "0195f101-cccc-7000-8000-000000000105",
    "status": "booked",
    "confirmationCode": "QS-4N7P2W",
    "slotStartUtc": "2026-11-01T07:00:00.000Z",
    "slotEndUtc": "2026-11-01T07:30:00.000Z",
    "slotUtcOffset": "-05:00"
  }
}
```

### 3.5 Public Token Status (`GET /api/v1/public/tokens/:publicToken/status`) — **Redacted / Zero PII**
Response `200 OK` (no `name`, `phone`, `email`, `customerId`, `userId`, or internal sequential IDs):
```json
{
  "displayCode": "G-014",
  "serviceName": "General Intake",
  "branchName": "North Clinic",
  "status": "waiting",
  "positionAhead": 2,
  "estimatedWaitMinutes": 10,
  "isEstimate": true,
  "estimateReason": "configured_average",
  "activeCounters": 2,
  "counterName": null,
  "queueSessionId": "0195f199-0001-7000-8000-000000000001",
  "lastEventId": "0195f199-0001-7000-8000-000000000001:42",
  "updatedAt": "2026-11-01T10:15:02.114Z"
}
```
Invalid or expired token returns `404 NOT_FOUND` (uniform message).

## 4. SSE Contract (`GET /api/v1/public/queues/:queueSessionId/stream`)

**Response headers:**
```text
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

**Event types:** `queue.token_created`, `queue.token_called`, `queue.token_serving`, `queue.token_completed`, `queue.queue_reordered`, `queue.counter_status_changed`, `queue.snapshot`.

**Event ID format:** `<queueSessionId>:<queueSequence>` (strictly monotonic per session, allocated under `queue_sessions` row lock).

**Reconnect behavior (`Last-Event-ID` header):**
1. No `Last-Event-ID` → send `queue.snapshot` immediately, then stream live events.
2. Valid `Last-Event-ID` matching `queueSessionId` AND `lastSeq >= oldestRetainedSeq` AND gap `<= 500` events → replay `sse_events WHERE queue_session_id = $1 AND queue_sequence > $2 ORDER BY queue_sequence ASC`.
3. Expired (`< oldestRetainedSeq`), malformed, wrong session, or gap `> 500` → emit single `queue.snapshot` with latest `id: <queueSessionId>:<currentSeq>`, then continue live.

**Wire examples (zero PII):**
```text
id: 0195f199-0001-7000-8000-000000000001:42
event: queue.token_called
retry: 3000
data: {"eventType":"queue.token_called","queueSessionId":"0195f199-0001-7000-8000-000000000001","sequence":42,"displayCode":"G-014","status":"called","counterName":"Counter 1","waitingCount":4,"estimatedWaitMinutes":10,"isEstimate":true,"occurredAt":"2026-11-01T10:15:02.114Z"}

: heartbeat 2026-11-01T10:15:17.114Z

id: 0195f199-0001-7000-8000-000000000001:42
event: queue.snapshot
data: {"eventType":"queue.snapshot","queueSessionId":"0195f199-0001-7000-8000-000000000001","sequence":42,"reason":"reconnect_gap_or_initial","nowServing":[{"displayCode":"G-013","counterName":"Counter 2"}],"nowCalling":[{"displayCode":"G-014","counterName":"Counter 1"}],"waitingCount":4,"activeCounters":2,"estimatedWaitMinutes":10,"isEstimate":true}
```
Heartbeat comment emitted every `SSE_HEARTBEAT_MS` (default `15000`).
