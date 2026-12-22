# QueueOS — Product Requirements Document (PRD)

**Source:** [queueos-prd-techspec.md](./queueos-prd-techspec.md) · [00-build-playbook.md](../../00-build-playbook.md) · [ANTIGRAVITY-INSTRUCTIONS.md](../../ANTIGRAVITY-INSTRUCTIONS.md)
**Status:** Spec only — implementation not started.

## 1. Problem & Product Summary

Walk-in visitors and scheduled customers wait unpredictably because organisations lack a unified engine coordinating appointments, walk-ins, priority rules, counter capabilities, no-shows, transfers, and live queue movement.

**QueueOS** is a reusable, multi-tenant appointment and token-management engine. Organisations configure branches, services, counters, operating hours, holidays, slot capacity, and priority rules in data/config rather than code.

## 2. Users & Roles

| Role | Scope | Core Capabilities |
|---|---|---|
| `customer` | Own appointments/tokens + public views | View availability, book/cancel/reschedule appointments, join walk-in queue (when enabled), track via opaque link |
| `receptionist` | Assigned branch(es) | Create walk-in tokens, check in arrivals, cancel waiting tokens, view today's queues |
| `service_agent` | Assigned branch + counters | Open/pause/close counter, call next token, start serving, complete, no-show, requeue (if permitted), transfer, abandon |
| `branch_manager` | Assigned branch(es) | Configure counters, counter-service bindings, operating hours, holidays, queue policies, view branch analytics |
| `organisation_admin` | Whole organisation | Manage branches, services, staff memberships, org-wide policies, org analytics |
| `platform_admin` | Cross-tenant | Create/suspend tenant organisations, inspect platform health, DLQ/operations |

Unauthenticated visitors may browse public branches/services/availability, read a privacy-safe TV display board, and track a single token via its opaque `public_status_token` (zero PII).

## 3. Core Concepts

- **Organisation:** Tenant boundary owning all branches, services, policies, staff memberships, and customer records.
- **Branch:** Physical or virtual location with its own IANA `timezone`, operating hours, holidays, and counters.
- **Service:** Requestable offering (`average_duration_minutes`, `slot_capacity`, `capacity_per_day`, token prefix, priority defaults).
- **Queue Session:** One `(branch_id, service_id, business_date)` operating queue with atomic sequence counters and pinned `rule_version`.
- **Token:** Queue position record (`appointment` or `walk_in`), state-machine governed, immutable event trail.
- **Counter:** Service desk bound via `counter_services` to one or more services.

## 4. Primary Workflows

1. **Tenant setup:** Platform/org admin creates org, branches (IANA tz), services (duration, `slot_capacity`), operating hours, holidays, counters, `counter_services`, and `queue_policies`.
2. **Appointment booking:** Customer fetches DST-safe available slots → `POST /api/v1/appointments` with `Idempotency-Key` → atomic overlap/capacity check → confirmation code + reminder job queued via outbox.
3. **Reschedule / cancel:** Customer/receptionist reschedules (old row `rescheduled`, new row `booked`, slot released atomically) or cancels within cutoff policy.
4. **Walk-in intake:** Receptionist picks branch + service → lazy `queue_sessions` upsert + row lock → monotonic `token_number` + `public_status_token` → customer gets ticket & estimated wait.
5. **Check-in:** Arrival converts appointment (`booked → checked_in`) and enters callable pool (`token: booked → checked_in → waiting`).
6. **Counter call & serve:** Agent opens counter → `call-next` locks counter + eligible token (`SKIP LOCKED`) + records explanation JSON → `start` (`serving`) → `complete` / `abandon` / `no_show` / `requeue`.
7. **Transfer:** Agent transfers `waiting` token to another service or target counter (`waiting → transferred` + linked child token `waiting`).
8. **Live tracking & display:** Customer status page and TV/kiosk board subscribe to SSE; reconnect replays via `Last-Event-ID` or resets via `queue.snapshot`.

## 5. In Scope (v1 MVP) vs Non-Goals

### In Scope (v1)
- Multi-tenant RBAC across all 6 roles with strict `organisation_id` isolation.
- IANA time-zone and DST-safe slot generation; `slot_capacity = 1` and `> 1` concurrency-safe booking.
- Atomic gap-free walk-in token creation with idempotency.
- Explicit token and appointment state machines with immutable `queue_events`.
- Explainable `call-next` (FIFO, appointment priority, accessibility/elderly priority, staff override, counter-service binding, transfer rules, break periods, grace period).
- SSE live updates (zero PII on public streams) + reconnect replay/snapshot fallback.
- Background jobs via BullMQ + transactional outbox (`reminders`, `expiry`, `analytics`, `notifications`, `cleanup`).
- Wait-time estimate (clearly labeled estimate).
- Analytics endpoints & dashboard (avg wait, avg service time, no-show rate, served/counter, queue length/hour, appointment utilisation, SLA compliance).
- Local Mailpit email + in-app notifications; fictional healthcare demo seed data.

### Explicit Non-Goals (v1)
- Real payments or billing.
- Real SMS or WhatsApp delivery (in-app + Mailpit only).
- Medical diagnosis, EHR, or real patient records (fictional demo data only).
- Government/biometric identity verification.
- Guaranteed real-world waiting-time accuracy.
- Native mobile apps (responsive PWA/web only).
- Paid cloud services or external LLM APIs (optional AI omitted; deterministic rules engine only).

## 6. MVP Acceptance Criteria

| ID | Criterion | Verification Method |
|---|---|---|
| AC-01 | Staff in Org A receives `403`/`404` on every Org B resource (`branches`, `appointments`, `tokens`, `counters`, `analytics`). | Integration isolation tests |
| AC-02 | Concurrent bookings against `slot_capacity = 1` or `N` never exceed capacity (`409 SLOT_FULL`). | DB + concurrency integration tests |
| AC-03 | DST spring-forward omits nonexistent slots; fall-back produces unambiguous UTC-bound slots. | Unit tests (`America/New_York`, `Europe/London`, `Asia/Kolkata`) |
| AC-04 | 100 concurrent walk-in requests for one queue produce 100 unique sequential token numbers with zero duplicates/gaps. | Concurrency integration + k6 |
| AC-05 | Two simultaneous `call-next` calls on same queue/different counters never return same token; same counter rejects/serializes safely. | Concurrency integration test |
| AC-06 | Every invalid token/appointment transition returns `409 INVALID_TRANSITION` and writes zero events. | Unit + API integration tests |
| AC-07 | Replayed mutating request with same `Idempotency-Key` returns stored response; same key + different payload returns `409 IDEMPOTENCY_CONFLICT`. | API integration test |
| AC-08 | `call-next` persists and returns explanation JSON (`reason`, `ruleVersion`, `factors`). | API + DB assertion |
| AC-09 | Public status, display board, and public SSE endpoints expose zero PII (`name`, `phone_or_email`, internal customer ID). | Automated response-schema leak test |
| AC-10 | SSE reconnect with valid `Last-Event-ID` replays missed events; stale/gap ID triggers `queue.snapshot`. | SSE integration test |
| AC-11 | Outbox writes commit atomically with business writes; worker crash/retry delivers without losing events (at-least-once). | Worker fault test |
| AC-12 | Playwright E2E passes: book → check-in → call-next → start → complete + live UI update + axe WCAG AA check. | Playwright E2E |
| AC-13 | Core UI covers loading, empty, error, and SSE-reconnecting states across all 6 role views and TV board. | Playwright + manual checklist |

## 7. Stretch Validation Targets (Unmeasured)

Full list and methodology in [PERFORMANCE.md](./PERFORMANCE.md): 100 branches, 1,000 counters, 1M historical tokens, 500 concurrent viewers/SSE, 100 concurrent walk-ins, p95 token creation `< 500 ms`. These are **targets, not measurements**.
