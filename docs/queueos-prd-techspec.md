# QueueOS — Product Requirements and Technical Specification

## 1. Product summary

QueueOS is a reusable appointment and token-management engine for clinics, banks, government offices, salons, colleges, repair centres and service desks.

It supports both scheduled appointments and walk-in tokens. Organisations configure branches, services, counters, working hours, capacity and priority rules without changing application code.

## 2. Problem

People waste time waiting in physical queues, while service organisations cannot predict demand or coordinate counters. Existing systems often handle appointments but not walk-ins, priority rules, no-shows, rescheduling and real-time queue movement together.

## 3. Goals

- Allow an organisation to define services and branches.
- Generate collision-free tokens.
- Support appointments and walk-ins in one queue.
- Show live queue position and estimated wait time.
- Let staff call, skip, transfer and complete tokens.
- Handle no-shows and rescheduling.
- Expose a public booking API.
- Preserve an auditable event history.
- Scale to many branches and service queues.

## 4. Non-goals for version one

- Real payments
- Real SMS or WhatsApp sending
- Medical diagnosis or patient records
- Identity verification
- Guaranteed real-world waiting-time accuracy

Use in-app notifications, Mailpit and demo data. For healthcare demos, use fictional data only.

## 5. Users and permissions

| Role | Responsibilities |
|---|---|
| Customer | Book appointment, join walk-in queue and track status |
| Receptionist | Create walk-in tokens and manage customer arrival |
| Service agent | Call and serve the next token |
| Branch manager | Configure counters, services, hours and queue rules |
| Organisation admin | Manage branches, members and policies |
| Platform admin | Manage tenants and platform operations |

## 6. Core concepts

### Organisation

The tenant that owns branches and queue configuration.

### Branch

A physical or virtual service location with its own operating hours and counters.

### Service

Something a customer requests, such as account opening, haircut, document submission or repair intake.

### Queue

A branch/service combination for a particular operating period.

### Token

A customer's position in a queue. It can be a walk-in token or an appointment token.

### Counter

A service desk or staff station that can call tokens for one or more services.

## 7. Token state machine

```text
booked → checked_in → waiting → called → serving → completed
                                      ↓
                                   no_show
```

Other transitions:

```text
booked → cancelled
waiting → transferred
waiting → cancelled
called → waiting, if customer is not ready and policy permits
serving → abandoned
```

Only permitted transitions may be executed. Every transition creates an immutable queue event.

## 8. Functional requirements

### Organisation setup

- Create organisation.
- Create branches.
- Configure services and service duration.
- Configure working hours and holidays.
- Create counters.
- Assign staff to branches and counters.

### Booking

- Show available slots.
- Create appointment.
- Prevent double-booking.
- Allow cancellation and rescheduling according to policy.
- Generate a confirmation number.

### Walk-in queue

- Receptionist selects branch and service.
- System creates the next token atomically.
- Customer receives token and estimated wait.
- Customer can see position through a public link or authenticated account.

### Counter operations

- Staff opens a counter.
- Staff calls the next eligible token.
- Staff marks customer serving or no-show.
- Staff transfers a token to another service or counter.
- Staff completes or abandons service.

### Queue rules

Support configuration for:

- FIFO ordering;
- appointment priority;
- elderly or accessibility priority;
- staff-only priority override;
- maximum queue capacity;
- service-specific counters;
- break periods;
- no-show grace period;
- transfer policy.

Rules must be explicit and explainable. Store the rule version used when selecting a token.

### Analytics

- Average waiting time.
- Average service time.
- No-show rate.
- Tokens served per counter.
- Queue length by hour.
- Appointment utilisation.
- SLA or target-wait compliance.

## 9. Data model

### organisations

```text
id, name, slug, timezone, status, created_at, updated_at
```

### branches

```text
id, organisation_id, name, address, timezone, status, created_at, updated_at
```

### services

```text
id, organisation_id, name, code, average_duration_minutes,
capacity_per_day, priority_config_json, active, created_at, updated_at
```

### counters

```text
id, branch_id, name, counter_number, status, active, created_at, updated_at
```

### counter_services

```text
counter_id, service_id
```

Composite primary key: `(counter_id, service_id)`.

### operating_hours

```text
id, branch_id, weekday, opens_at, closes_at, break_periods_json
```

### customers

```text
id, organisation_id, name, phone_or_email, accessibility_flags_json, created_at
```

Use minimal personal data. Do not store sensitive information that is not needed for queue operation.

### appointments

```text
id, organisation_id, branch_id, service_id, customer_id,
slot_start, slot_end, status, confirmation_code, idempotency_key,
created_at, updated_at
```

Prevent overlapping appointments using application logic plus a database constraint or exclusion strategy appropriate to the chosen database design.

### queue_sessions

```text
id, branch_id, service_id, business_date, status,
rule_version, current_sequence, created_at, closed_at
```

Unique constraint: `(branch_id, service_id, business_date)`.

### tokens

```text
id, queue_session_id, appointment_id, customer_id,
token_number, token_prefix, source, priority,
status, checked_in_at, called_at, serving_at, completed_at,
counter_id, version, created_at, updated_at
```

Unique constraint: `(queue_session_id, token_number)`.

### queue_events

```text
id, token_id, event_type, actor_id, counter_id,
from_status, to_status, metadata_json, sequence, created_at
```

### notifications, outbox_events and idempotency_keys

Use shared definitions from the build playbook.

## 10. API design

Base path: `/api/v1`.

### Public/customer APIs

```text
GET  /public/branches
GET  /public/branches/:branchId/services
GET  /public/availability?branchId=&serviceId=&date=
POST /appointments
POST /appointments/:appointmentId/cancel
POST /appointments/:appointmentId/reschedule
POST /queues/:queueId/check-in
GET  /tokens/:tokenId/status
GET  /queues/:queueId/stream
```

### Reception APIs

```text
POST /walk-ins
GET  /branches/:branchId/queues/today
POST /tokens/:tokenId/check-in
POST /tokens/:tokenId/cancel
```

### Staff APIs

```text
POST /counters/:counterId/open
POST /counters/:counterId/call-next
POST /tokens/:tokenId/start
POST /tokens/:tokenId/complete
POST /tokens/:tokenId/no-show
POST /tokens/:tokenId/transfer
```

### Admin APIs

```text
POST /branches
POST /services
POST /counters
PUT  /queue-policies/:policyId
GET  /analytics/wait-times
GET  /analytics/no-shows
```

## 11. Atomic token generation

Token numbers must not be generated by reading the last token and adding one without a lock. That causes duplicates under concurrent requests.

Use one of these approaches:

1. A database sequence scoped through a queue-day record.
2. A transaction with row-level locking on `queue_sessions`.
3. An atomic Redis counter with a database reconciliation strategy.

For a portfolio implementation, use a PostgreSQL transaction and lock the queue session row:

```text
BEGIN
SELECT queue_session FOR UPDATE
next_sequence = current_sequence + 1
UPDATE queue_session
INSERT token with next_sequence
INSERT queue_event
INSERT outbox_event
COMMIT
```

The application must return the same result when the same idempotency key is retried.

## 12. Selecting the next token

The selection query must consider:

- token status is `waiting`;
- token service is supported by the counter;
- token is not expired;
- priority rules;
- appointment window;
- transfer restrictions;
- FIFO position within the same priority.

Represent the selection result as an explanation:

```json
{
  "tokenId": "tok-123",
  "reason": "appointment_priority_then_fifo",
  "ruleVersion": 4
}
```

This makes the system debuggable and interview-friendly.

## 13. Estimated waiting time

Initial formula:

```text
estimated_wait =
  eligible_tokens_ahead * average_service_duration
  / active_counters
```

Improve it later using rolling averages by service and counter. Clearly label it as an estimate and update it when service completion events arrive.

## 14. Real-time design

Use SSE first because queue updates are mostly server-to-client.

Events:

```text
queue.token_created
queue.token_called
queue.token_serving
queue.token_completed
queue.queue_reordered
queue.counter_status_changed
```

Each event includes an event ID. A reconnecting client supplies `Last-Event-ID`; the server replays missed events from the recent event table or sends a fresh snapshot.

## 15. Background jobs

| Queue | Job |
|---|---|
| reminders | appointment and queue reminders |
| expiry | expire missed appointments and tokens |
| analytics | aggregate wait and service metrics |
| notifications | in-app and local email notifications |
| cleanup | remove expired public links |

## 16. Scalability and reliability

### Portfolio validation targets

- 100 branches
- 1,000 counters
- 1,000,000 historical tokens
- 500 concurrent customers viewing queue status
- 100 simultaneous walk-in requests for the same queue
- zero duplicate token numbers
- zero double-booked appointment slots
- p95 token creation below 500 ms
- 500 concurrent SSE connections in a load test

### Race-condition tests

- Two receptionists generate a token at exactly the same time.
- Two staff members call the next token from one counter.
- A customer reschedules while the original appointment is being checked in.
- A token is transferred while another staff member marks it no-show.
- A request is repeated after a network timeout.

## 17. Testing plan

- Unit test every state transition.
- Test priority and FIFO selection.
- Integration test atomic token creation.
- Integration test appointment overlap protection.
- Test idempotency after a simulated timeout.
- Test SSE reconnect and missed events.
- Test organisation-level data isolation.
- Playwright test: appointment booking → check-in → call-next → serving → completion.
- k6 test for concurrent token creation and SSE connections.

## 18. Implementation sequence

### Milestone 1

Authentication, organisations, branches, services and counters.

### Milestone 2

Operating hours, appointment slots and booking conflict protection.

### Milestone 3

Queue sessions, atomic walk-in token creation and token state machine.

### Milestone 4

Counter operations, call-next algorithm, transfer and no-show handling.

### Milestone 5

SSE updates, estimated wait time, reminders and analytics.

### Milestone 6

Public API, load testing, concurrency tests, documentation and demo recording.

## 19. Demo script

1. Create an organisation with two branches.
2. Configure two services and three counters.
3. Book an appointment as a customer.
4. Create several walk-in tokens from two reception sessions.
5. Open a counter and call the next eligible token.
6. Open the customer view and show live queue updates.
7. Attempt concurrent token creation and prove no duplicate token numbers.
8. Mark a customer no-show and show the next token being selected.
9. Transfer a token to another counter.
10. Open analytics and show wait-time and no-show metrics.

