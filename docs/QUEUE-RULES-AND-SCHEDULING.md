# QueueOS — Queue Rules, Scheduling & Concurrency Spec

**Status:** Design spec (code not yet implemented). Companion to [DATA-MODEL.md](./DATA-MODEL.md) and [API-CONTRACT.md](./API-CONTRACT.md).

## 1. Time Zones & DST Handling

- Every `organisations` row has a default IANA `timezone`; every `branches` row has an authoritative IANA `timezone` (e.g. `Asia/Kolkata`, `America/New_York`, `Europe/London`). Validate with `Intl.supportedValuesOf('timeZone')` on write.
- Store **all** instants in PostgreSQL as `TIMESTAMPTZ` (UTC). Never store naive local timestamps for events or slots.
- Compute `business_date` (`DATE`) by formatting the UTC instant in `branches.timezone` (`YYYY-MM-DD`). All queue-day uniqueness (`queue_sessions`) and daily caps use `business_date`, never UTC date.

### Slot Generation Rules
Given `(branchId, serviceId, date)`:
1. Look up `holidays` (`holiday_date = date`, matching `branch_id` or `NULL` org-wide). Full-day holiday → return `[]`.
2. Look up `operating_hours` for `weekday(date)` in branch local calendar. If `is_closed = true` → return `[]`.
3. Step from `opens_at` to `closes_at` by `service.slot_duration_minutes`, discarding any slot overlapping:
   - `operating_hours.break_periods_json` (`[start, end)`),
   - partial-day holiday closure `[closed_from, closed_until)`.
4. **DST spring-forward (nonexistent local wall time, e.g. `2026-03-08 02:30` in `America/New_York`):**
   - Resolve `(date, localTime)` in `branch.timezone` via `luxon` (or `Temporal` when baseline). If formatted wall clock does not match requested `(date, localTime)`, **skip the slot** (do not shift silently into `03:30` and collide with the `03:30` slot!).
5. **DST fall-back (ambiguous local wall time, e.g. `2026-11-01 01:30` in `America/New_York`):**
   - Controlled by `queue_policies.dst_ambiguous_policy`:
     - `first_occurrence_only` (**default**): resolve to the earlier UTC offset (e.g. `-04:00`, DST still active) and emit one slot; skip the second occurrence (`-05:00`) so local labels and booking slots never collide.
     - `exclude_ambiguous`: omit any slot whose local start falls inside an ambiguous wall-clock window.
   - Always compute `slot_end = slot_start_utc + slot_duration_minutes` in **UTC elapsed minutes**, not wall-clock addition, so a 30-min slot never becomes 90 min during fall-back.
   - Persist `appointments.slot_utc_offset` (e.g. `"-04:00"`) and return `{ slotStartUtc, slotEndUtc, slotStartLocal, utcOffset, dstAdjusted }` in availability responses.
6. Filter out past slots (`slot_start <= now()`).
7. Join `slot_buckets` to compute `remaining = max(0, capacity - booked_count)` and `available = remaining > 0`.

## 2. Double-Booking Prevention (`slot_capacity = 1` vs `> 1`)

Both paths share a single transactional flow so there is zero concurrency gap.

| Mode | Guarantee Mechanism | Error on Race |
|---|---|---|
| `slot_capacity = 1` (e.g. 1-on-1 clinic consult) | **Layer 1:** `slot_buckets` row lock (`booked_count < 1`). **Layer 2 (DB safety net):** `EXCLUDE USING gist (branch_id WITH =, service_id WITH =, tstzrange(slot_start, slot_end, '[)') WITH &&) WHERE (status IN ('booked','checked_in') AND slot_capacity_snapshot = 1)` | PG `23P01` or `booked_count >= capacity` → `409 SLOT_FULL` |
| `slot_capacity > 1` (e.g. lab desk with 3 parallel seats) | `slot_buckets` row locked with `SELECT ... FOR UPDATE`; check `booked_count < capacity`; increment `booked_count`; DB `CHECK (booked_count >= 0 AND booked_count <= capacity)` | `booked_count >= capacity` → `409 SLOT_FULL` |

**Atomic Booking Transaction (`POST /api/v1/appointments`):**
```sql
BEGIN;
-- 1. Check idempotency_keys (replay or 409 IDEMPOTENCY_CONFLICT on hash mismatch)
-- 2. Re-validate service active, slot matches DST-safe generated grid, capacity_per_day not exceeded
INSERT INTO slot_buckets (organisation_id, branch_id, service_id, slot_start, slot_end, capacity, booked_count)
VALUES ($org, $branch, $svc, $start, $end, $cap, 0)
ON CONFLICT (branch_id, service_id, slot_start) DO NOTHING;

SELECT id, capacity, booked_count FROM slot_buckets
WHERE branch_id = $branch AND service_id = $svc AND slot_start = $start
FOR UPDATE;
-- If booked_count >= capacity -> ROLLBACK, return 409 SLOT_FULL

UPDATE slot_buckets SET booked_count = booked_count + 1, updated_at = now() WHERE id = $bucketId;
INSERT INTO appointments (..., slot_bucket_id, slot_capacity_snapshot, status, confirmation_code, public_manage_token_hash)
VALUES (..., $bucketId, $cap, 'booked', $code, $manageHash);
-- If PG throws 23P01 (exclusion violation for overlapping cap=1 slot) -> ROLLBACK, return 409 SLOT_FULL
INSERT INTO outbox_events (...);
INSERT INTO idempotency_keys (...);
COMMIT;
```

**Note on changing `services.slot_capacity`:** Reducing `slot_capacity` only applies to newly created `slot_buckets`; existing future buckets keep their snapshotted `capacity` until explicitly adjusted by a manager (`UPDATE slot_buckets` refuses values `< booked_count`).

**Release on Cancel / Reschedule / Expiry:**
- Lock `slot_buckets` (sorted by `(branch_id, service_id, slot_start)` for reschedule!) → lock `appointments` → verify allowed transition → update old appointment (`cancelled` / `rescheduled` / `expired`) → decrement `booked_count = booked_count - 1`.
- Reschedule performs release + new bucket increment + new appointment insert (`rescheduled_from_id = old.id`) in **one** transaction. If new slot is full, old appointment stays `booked` untouched.

## 3. Atomic Token Generation & First-of-Day Session Race

**Rule:** Never compute `MAX(token_number) + 1`. Always lock the `queue_sessions` row.

```sql
BEGIN;
-- 1. Check idempotency_keys
-- 2. Resolve active queue_policy + branch business_date (in branch.timezone)
-- 3. First-of-day lazy creation (race-safe):
INSERT INTO queue_sessions (organisation_id, branch_id, service_id, business_date, status, rule_version)
VALUES ($org, $branch, $svc, $bizDate, 'open', $ruleVersion)
ON CONFLICT (branch_id, service_id, business_date) DO NOTHING;

-- 4. Serialize sequence & SSE event ordering for this queue-day:
SELECT id, status, rule_version, current_sequence, last_event_sequence
FROM queue_sessions
WHERE branch_id = $branch AND service_id = $svc AND business_date = $bizDate
FOR UPDATE;
-- Verify status = 'open' (else 409 QUEUE_CLOSED)
-- If max_queue_capacity set: COUNT(*) active waiting tokens < max_queue_capacity (else 409 QUEUE_FULL)
-- If service.capacity_per_day set: current_sequence < capacity_per_day (else 409 DAILY_CAPACITY_REACHED)

-- 5. Allocate token_number & sse queue_sequence atomically:
UPDATE queue_sessions
SET current_sequence = current_sequence + 1,
    last_event_sequence = last_event_sequence + 1,
    updated_at = now()
WHERE id = $sessionId
RETURNING current_sequence, last_event_sequence;

-- 6. Insert token (public_status_token = CSPRNG 24 bytes base64url; store HMAC/SHA-256 hash only)
-- 7. Insert queue_events (sequence = 1, from_status = NULL, to_status = 'waiting')
-- 8. Insert sse_events (queue_sequence = last_event_sequence, zero-PII payload)
-- 9. Insert outbox_events (event_type = 'token.created')
-- 10. Insert idempotency_keys
COMMIT;
```

**Why `ON CONFLICT DO NOTHING` + `SELECT ... FOR UPDATE` works:** Under 100 simultaneous first-of-day requests, 1 request inserts the session row; the other 99 block briefly on the unique index, observe the conflict, skip the insert, then serialize one-by-one on `SELECT ... FOR UPDATE` — producing `token_number` `1..100` with zero duplicates and zero gaps.

## 4. Atomic `call-next` & Selection Explanation

### Deadlock-Safe Algorithm (matches [ARCHITECTURE.md](./ARCHITECTURE.md) §6)
1. Lock counter row: `SELECT * FROM counters WHERE id = $counterId AND organisation_id = $org FOR UPDATE`.
   - Reject `409 COUNTER_NOT_OPEN` if `status <> 'open'` or `active = false`.
   - Reject `409 COUNTER_BUSY` if `active_token_id IS NOT NULL`.
2. Load supported `service_id`s from `counter_services` (empty → `409 NO_SERVICES_ASSIGNED`).
3. Loop up to **3 attempts** (handles cross-counter race without deadlocking with `transfer`):
   - **Peek** top 5 eligible candidate `(id, queue_session_id)` rows (unlocked):
     - `status = 'waiting'`, `branch_id = counter.branch_id`, `service_id = ANY($serviceIds)`
     - `(expires_at IS NULL OR expires_at > now())`
     - `(preferred_counter_id IS NULL OR preferred_counter_id = $counterId)`
     - ordered by policy SQL (see §5).
   - If empty → commit nothing, return `200 OK` `{ "token": null, "reason": "no_eligible_token" }`.
   - Lock the first candidate's `queue_sessions` row: `SELECT ... FROM queue_sessions WHERE id = $candSessionId FOR UPDATE`.
   - Re-fetch & lock candidate token: `SELECT ... FROM tokens WHERE id = $candId AND status = 'waiting' AND (preferred_counter_id IS NULL OR preferred_counter_id = $counterId) FOR UPDATE SKIP LOCKED`.
   - If not found (claimed/transferred/cancelled between peek and lock) → release savepoint / rollback attempt, retry with next candidate.
   - Update `queue_sessions.last_event_sequence = last_event_sequence + 1`.
   - Update `tokens`: `status = 'called'`, `counter_id = $counterId`, `called_at = now()`, `version = version + 1`, `selection_explanation_json = $explanation`.
   - Update `counters`: `active_token_id = $tokenId`.
   - Insert `queue_events`, `sse_events` (`queue.token_called`), `outbox_events`.
   - `COMMIT`, return `200 OK`.

### Selection Explanation JSON (stored in `tokens.selection_explanation_json`)
```json
{
  "tokenId": "0195f1a2-7c4e-7b21-9f30-4f1a8e22c910",
  "displayCode": "G-014",
  "reason": "appointment_priority_then_fifo",
  "ruleVersion": 4,
  "factors": {
    "orderingMode": "appointment_priority",
    "basePriority": 0,
    "appointmentBoost": 20,
    "accessibilityBoost": 0,
    "staffOverrideBoost": 0,
    "computedPriority": 20,
    "preferredCounterMatched": false,
    "waitingSeconds": 412,
    "tieBreaker": "created_at_asc_id_asc"
  }
}
```

## 5. Priority Rules & Ordering

Deterministic score computed at token creation (and updated only on explicit staff override):

| Policy `ordering_mode` | Score Calculation |
|---|---|
| `fifo` | `priority = 0` (staff override still adds explicit boost if used) |
| `appointment_priority` | `base(0) + (source='appointment' ? policy.appointment_priority_boost : 0) + (accessibilityFlag ? policy.accessibility_priority_boost : 0) + staffOverrideBoost` |
| `weighted_priority` | Same as above + optional aging factor evaluated at query time (`floor(waiting_seconds / 600) * 5`, capped at `+25` so low-priority walk-ins never starve) |

**Deterministic SQL sort order:**
`ORDER BY (preferred_counter_id = $counterId) DESC, effective_priority DESC, created_at ASC, id ASC`

- **Appointment window guard:** Checked-in appointment tokens are only eligible if `now() >= slot_start - checkin_early_minutes`. Late arrivals past `slot_end + checkin_late_grace_minutes` require reception override or become `expired` / walk-in.
- **Transfer rules:** `transfer_policy_json` controls `allowCrossService` and `preservePriority`.
- **Break periods:** During branch `break_periods_json`, slots are omitted; staff pause counters manually (`status = 'paused'`).
- **No-show grace:** Counter may only mark `called → no_show` after `now() >= called_at + no_show_grace_seconds` (unless manager override logged in `reason`).

## 6. Token State Machine (10 States)

```mermaid
stateDiagram-v2
  [*] --> booked : appointment created
  [*] --> waiting : walk-in or transfer child
  booked --> checked_in : customer arrives
  booked --> cancelled : cancel before serve
  checked_in --> waiting : enter callable queue
  waiting --> called : call-next
  waiting --> transferred : transfer to svc/counter
  waiting --> cancelled : cancel
  called --> serving : start service
  called --> waiting : requeue (policy & limit)
  called --> no_show : grace elapsed
  serving --> completed : finish service
  serving --> abandoned : left mid-service
  completed --> [*]
  no_show --> [*]
  cancelled --> [*]
  transferred --> [*]
  abandoned --> [*]
```

| From | To | Trigger / Actor | Guard | Side Effects |
|---|---|---|---|---|
| `NULL` | `waiting` | Walk-in (`receptionist`, or `customer` if `allow_public_walk_in`) | Session `open`, under capacity | Allocate `token_number`, `public_status_token`, emit `queue.token_created` |
| `NULL` | `booked` | Appointment check-in prep (`system` on booking or on arrival) | Valid `appointment_id` | Wait until arrival check-in |
| `booked` | `checked_in` → `waiting` | Check-in (`receptionist`, `customer` self-check-in within window) | Within `[slot_start - early, slot_end + late]` | Update `appointment.status = 'checked_in'`; write **two** `queue_events` (`booked→checked_in`, `checked_in→waiting`) in one tx; emit `queue.token_created` |
| `booked` | `cancelled` | Cancel (`customer`, `receptionist`, `system` expiry) | Appointment cancelled/expired | Emit event |
| `waiting` | `called` | `call-next` (`service_agent`) | Counter `open`, supports service, eligible | Set `counter.active_token_id`, save explanation JSON, emit `queue.token_called` |
| `waiting` | `transferred` | Transfer (`service_agent`, `branch_manager`) | Policy permits target service/counter | **Atomically insert linked child token** (`source='transfer'`, `transferred_from_token_id=old.id`, `status='waiting'`, optional `preferred_counter_id`); emit `queue.queue_reordered` + child `queue.token_created` |
| `waiting` | `cancelled` | Cancel (`receptionist`, `customer`, `branch_manager`) | — | Emit `queue.queue_reordered` |
| `called` | `serving` | Start (`service_agent`) | Actor owns counter holding token | Set `serving_at`, emit `queue.token_serving` |
| `called` | `waiting` | Requeue (`service_agent`) | `allow_requeue_on_not_ready = true` and `requeue_count < max_requeue_count` | Increment `requeue_count`, clear `counter.active_token_id`, emit `queue.queue_reordered` |
| `called` | `no_show` | No-show (`service_agent`, `system` expiry) | `now() >= called_at + no_show_grace_seconds` (or manager override) | Clear `counter.active_token_id`; sync `appointment.status = 'no_show'`; emit `queue.queue_reordered` |
| `serving` | `completed` | Complete (`service_agent`) | Actor owns counter | Set `completed_at`, clear `counter.active_token_id`; sync `appointment.status = 'completed'`; emit `queue.token_completed` |
| `serving` | `abandoned` | Abandon (`service_agent`) | Actor owns counter | Clear `counter.active_token_id`; emit `queue.queue_reordered` |

**Terminal states:** `completed`, `no_show`, `cancelled`, `transferred`, `abandoned`. Any transition not in this table returns `409 INVALID_TRANSITION` and writes zero events.

## 7. Appointment Sub-State Machine (7 States)

| From | To | Trigger | Side Effect |
|---|---|---|---|
| `NULL` | `booked` | `POST /appointments` | Increment `slot_buckets.booked_count`, enqueue reminder |
| `booked` | `checked_in` | Check-in | Create/advance linked token to `waiting` |
| `booked` | `cancelled` | Cancel (within `cancel_cutoff_minutes` or staff override) | Decrement `slot_buckets.booked_count`; cancel linked token if any |
| `booked` | `rescheduled` | Reschedule (within `reschedule_cutoff_minutes` or staff override) | Decrement old bucket, increment new bucket, insert new `booked` appointment with `rescheduled_from_id` |
| `booked` | `expired` | `expiry` worker (`now() > slot_end + checkin_late_grace_minutes`) | Decrement `slot_buckets.booked_count` |
| `checked_in` | `completed` | Token completed | Analytics completion timestamp |
| `checked_in` | `no_show` | Token marked `no_show` | Analytics no-show metric |

## 8. Transfer Concurrency Rule
- **Transfer vs no-show race:** `transfer` requires `status = 'waiting'`; `no-show` requires `status = 'called'`. Both lock `queue_sessions` then `tokens` (`FOR UPDATE`). Whichever commits first wins; the loser sees the new status and returns `409 INVALID_TRANSITION` with current token status in error details.
- **Same-service counter transfer:** Locks single `queue_session`, transitions source `waiting → transferred`, creates child `waiting` with `preferred_counter_id = targetCounterId` (next token number in session).
- **Cross-service transfer:** Locks both `queue_sessions` in **ascending UUID order** (prevents deadlock when A→B and B→A run simultaneously), transitions source `waiting → transferred`, inserts child `waiting` in target session (preserving priority if `transfer_policy_json.preservePriority = true`).

## 9. Estimated Wait-Time Formula

**Always labeled as an estimate (`isEstimate: true`) — never a guarantee.**

### v1 Formula (Initial)
```text
eligible_tokens_ahead = count(waiting tokens in same queue session ranked ahead of target token)
active_counters       = count(open counters bound to service_id via counter_services in branch_id)
avg_duration_min      = service.average_duration_minutes

if active_counters == 0:
  estimated_wait_minutes = null
  estimate_reason = "no_active_counters"
else:
  estimated_wait_minutes = ceil((eligible_tokens_ahead * avg_duration_min) / active_counters)
  estimate_reason = "configured_average"
```
- **Target = new walk-in / tail:** `eligible_tokens_ahead` equals current waiting count before/including caller.
- **Currently `called` or `serving`:** `estimated_wait_minutes = 0`.
- **Division-by-zero protection:** When `active_counters === 0`, return `null` (UI shows `"Paused — no open counters"`, never `Infinity` or `NaN`).

### Phase 2 Upgrade (Rolling Average)
Replace `avg_duration_min` with bounded 7-day rolling median/EMA of `(completed_at - serving_at)` for `(branch_id, service_id)` once `>= 20` completed tokens exist, clamped to `[0.5x, 2.5x]` of `service.average_duration_minutes`, and flip `estimate_reason = "rolling_average"`.
