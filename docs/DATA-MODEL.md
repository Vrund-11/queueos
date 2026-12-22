# QueueOS — Data Model

**Engine:** PostgreSQL 16 (`pgcrypto`, `btree_gist`) · **ORM:** Drizzle ORM + Drizzle Kit SQL migrations.
**Status:** Design spec (no migrations executed yet).

## 1. Conventions

- Primary keys: `id UUID PRIMARY KEY DEFAULT gen_random_uuid()` (exceptions: `counter_services` composite PK, `sse_events.id` BIGINT identity).
- Timestamps: `TIMESTAMPTZ NOT NULL DEFAULT now()` (UTC). `business_date` is `DATE` computed in `branches.timezone`.
- Soft delete: `deleted_at TIMESTAMPTZ NULL` on mutable config/entity tables; **no** soft delete on immutable audit/event/ledger tables (`queue_events`, `sse_events`, `outbox_events`, `idempotency_keys`).
- Tenant ownership: every tenant-owned table includes `organisation_id UUID NOT NULL REFERENCES organisations(id)`. Queries MUST scope by `organisation_id`.
- Optimistic concurrency: mutable workflow rows (`appointments`, `tokens`) carry `version INTEGER NOT NULL DEFAULT 1`.

## 2. Extensions (First Migration)

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gist;
```

## 3. Entity Relationship Overview

```mermaid
erDiagram
  organisations ||--o{ branches : owns
  organisations ||--o{ services : defines
  organisations ||--o{ customers : stores
  organisations ||--o{ memberships : grants
  users ||--o{ memberships : holds
  branches ||--o{ counters : contains
  branches ||--o{ operating_hours : schedules
  branches ||--o{ holidays : observes
  branches ||--o{ queue_policies : configures
  counters ||--o{ counter_services : maps
  services ||--o{ counter_services : mapped_to
  branches ||--o{ slot_buckets : tracks
  services ||--o{ slot_buckets : tracks
  branches ||--o{ appointments : books
  services ||--o{ appointments : booked_for
  customers ||--o{ appointments : makes
  branches ||--o{ queue_sessions : runs
  services ||--o{ queue_sessions : runs
  queue_sessions ||--o{ tokens : issues
  appointments o|--o| tokens : checks_in_as
  tokens ||--o{ queue_events : logs
  queue_sessions ||--o{ sse_events : streams
```

## 4. Tables (21 Tables)

### 4.1 `organisations`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK, `gen_random_uuid()` |
| `name` | `text` | NO | `CHECK (length(name) BETWEEN 2 AND 120)` |
| `slug` | `text` | NO | `UNIQUE` (`deleted_at IS NULL` partial), lowercase `[a-z0-9-]+` |
| `timezone` | `text` | NO | IANA tz string (e.g. `Asia/Kolkata`), default `'UTC'` |
| `status` | `text` | NO | `CHECK (status IN ('active','suspended','archived'))`, default `'active'` |
| `created_at` / `updated_at` | `timestamptz` | NO | `now()` |
| `deleted_at` | `timestamptz` | YES | `NULL` |

### 4.2 `branches`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `name` | `text` | NO | `length BETWEEN 2 AND 120` |
| `slug` | `text` | NO | `UNIQUE (organisation_id, slug) WHERE deleted_at IS NULL` |
| `address` | `text` | YES | — |
| `timezone` | `text` | NO | Authoritative IANA tz for branch slots & `business_date` |
| `status` | `text` | NO | `CHECK (status IN ('active','inactive','maintenance'))`, default `'active'` |
| `created_at` / `updated_at` / `deleted_at` | `timestamptz` | NO/NO/YES | standard |

Index: `(organisation_id, status) WHERE deleted_at IS NULL`.

### 4.3 `services`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `name` | `text` | NO | — |
| `code` | `text` | NO | Short uppercase prefix e.g. `GEN`, `LAB`; `UNIQUE (organisation_id, code) WHERE deleted_at IS NULL` |
| `token_prefix` | `text` | NO | 1–4 uppercase chars e.g. `A`, `G`, `L` |
| `average_duration_minutes` | `integer` | NO | `CHECK (average_duration_minutes BETWEEN 1 AND 480)` |
| `slot_duration_minutes` | `integer` | NO | `CHECK (slot_duration_minutes BETWEEN 5 AND 480)` |
| `slot_capacity` | `integer` | NO | `CHECK (slot_capacity >= 1)`, default `1` |
| `capacity_per_day` | `integer` | YES | `CHECK (capacity_per_day IS NULL OR capacity_per_day >= 1)` |
| `priority_config_json` | `jsonb` | NO | default `'{}'::jsonb` |
| `active` | `boolean` | NO | default `true` |
| `created_at` / `updated_at` / `deleted_at` | `timestamptz` | NO/NO/YES | standard |

Index: `(organisation_id, active) WHERE deleted_at IS NULL`.

### 4.4 `counters`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `branch_id` | `uuid` | NO | FK → `branches(id)` |
| `name` | `text` | NO | e.g. `Desk 1` |
| `counter_number` | `integer` | NO | `CHECK (counter_number >= 1)`; `UNIQUE (branch_id, counter_number) WHERE deleted_at IS NULL` |
| `status` | `text` | NO | `CHECK (status IN ('closed','open','paused'))`, default `'closed'` |
| `active` | `boolean` | NO | default `true` |
| `assigned_user_id` | `uuid` | YES | FK → `users(id)` |
| `active_token_id` | `uuid` | YES | FK → `tokens(id)` (deferrable or nullable update) |
| `opened_at` | `timestamptz` | YES | — |
| `created_at` / `updated_at` / `deleted_at` | `timestamptz` | NO/NO/YES | standard |

Index: `(branch_id, status) WHERE active = true AND deleted_at IS NULL`.

### 4.5 `counter_services`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `counter_id` | `uuid` | NO | FK → `counters(id)` ON DELETE CASCADE |
| `service_id` | `uuid` | NO | FK → `services(id)` ON DELETE CASCADE |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `priority_weight` | `integer` | NO | default `100` (optional counter affinity) |
| `created_at` | `timestamptz` | NO | `now()` |

**PK:** `(counter_id, service_id)`. **Index:** `(service_id, counter_id)`.

### 4.6 `operating_hours`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `branch_id` | `uuid` | NO | FK → `branches(id)` |
| `weekday` | `smallint` | NO | `CHECK (weekday BETWEEN 0 AND 6)` (0=Sun..6=Sat) |
| `is_closed` | `boolean` | NO | default `false` |
| `opens_at` | `time` | YES | Branch local wall time; NOT NULL when `is_closed = false` |
| `closes_at` | `time` | YES | `CHECK (is_closed OR closes_at > opens_at)` |
| `break_periods_json` | `jsonb` | NO | Array of `{ start: "HH:MM", end: "HH:MM" }`, default `'[]'` |
| `created_at` / `updated_at` | `timestamptz` | NO | `now()` |

**Unique:** `(branch_id, weekday)`.

### 4.7 `holidays`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `branch_id` | `uuid` | YES | FK → `branches(id)` (`NULL` = org-wide holiday) |
| `holiday_date` | `date` | NO | Local branch/org date |
| `name` | `text` | NO | e.g. `Independence Day` |
| `is_full_day` | `boolean` | NO | default `true` |
| `closed_from` / `closed_until` | `time` | YES | Partial-day closure when `is_full_day = false` |
| `created_at` / `updated_at` | `timestamptz` | NO | `now()` |

**Unique (partial):** `(organisation_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), holiday_date)` (expression unique index).

### 4.8 `queue_policies`
Versioned policy config per branch+service (or branch default when `service_id IS NULL`).

| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `branch_id` | `uuid` | NO | FK → `branches(id)` |
| `service_id` | `uuid` | YES | FK → `services(id)` |
| `rule_version` | `integer` | NO | Monotonic per scope, default `1` |
| `ordering_mode` | `text` | NO | `CHECK (ordering_mode IN ('fifo','appointment_priority','weighted_priority'))`, default `'appointment_priority'` |
| `appointment_priority_boost` | `integer` | NO | default `20` |
| `accessibility_priority_boost` | `integer` | NO | default `30` |
| `max_queue_capacity` | `integer` | YES | `NULL` = unlimited |
| `allow_public_walk_in` | `boolean` | NO | default `false` |
| `allow_requeue_on_not_ready` | `boolean` | NO | default `true` |
| `max_requeue_count` | `smallint` | NO | default `1` |
| `no_show_grace_seconds` | `integer` | NO | default `180` |
| `checkin_early_minutes` | `integer` | NO | default `30` |
| `checkin_late_grace_minutes` | `integer` | NO | default `15` |
| `cancel_cutoff_minutes` | `integer` | NO | default `60` |
| `reschedule_cutoff_minutes` | `integer` | NO | default `60` |
| `dst_ambiguous_policy` | `text` | NO | `CHECK (dst_ambiguous_policy IN ('first_occurrence_only','exclude_ambiguous'))`, default `'first_occurrence_only'` |
| `transfer_policy_json` | `jsonb` | NO | `{ "allowCrossService": true, "preservePriority": true }` |
| `sla_target_wait_minutes` | `integer` | NO | default `20` |
| `active` | `boolean` | NO | default `true` |
| `created_at` / `updated_at` | `timestamptz` | NO | `now()` |

**Unique (partial):** `(branch_id, COALESCE(service_id, '00000000-0000-0000-0000-000000000000'::uuid)) WHERE active = true`.

### 4.9 `customers`
Minimal PII only (no diagnosis, national ID, or payment info).

| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `user_id` | `uuid` | YES | FK → `users(id)` (linked when signed-in customer) |
| `name` | `text` | NO | — |
| `phone_or_email` | `text` | YES | Normalized contact (used for Mailpit/lookup only) |
| `accessibility_flags_json` | `jsonb` | NO | e.g. `{ "elderly": true, "mobility": false }`, default `'{}'` |
| `created_at` / `updated_at` / `deleted_at` | `timestamptz` | NO/NO/YES | standard |

Index: `(organisation_id, phone_or_email) WHERE deleted_at IS NULL`.

### 4.10 `slot_buckets`
Serializes bookings when `slot_capacity > 1` (and tracks live count uniformly for all capacities).

| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `branch_id` | `uuid` | NO | FK → `branches(id)` |
| `service_id` | `uuid` | NO | FK → `services(id)` |
| `slot_start` | `timestamptz` | NO | UTC |
| `slot_end` | `timestamptz` | NO | UTC, `CHECK (slot_end > slot_start)` |
| `capacity` | `integer` | NO | Snapshot at creation, `CHECK (capacity >= 1)` |
| `booked_count` | `integer` | NO | `CHECK (booked_count >= 0 AND booked_count <= capacity)` |
| `created_at` / `updated_at` | `timestamptz` | NO | `now()` |

**Unique:** `(branch_id, service_id, slot_start)`. **Index:** `(branch_id, service_id, slot_start, slot_end)`.

### 4.11 `appointments`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `branch_id` | `uuid` | NO | FK → `branches(id)` |
| `service_id` | `uuid` | NO | FK → `services(id)` |
| `customer_id` | `uuid` | NO | FK → `customers(id)` |
| `slot_bucket_id` | `uuid` | NO | FK → `slot_buckets(id)` |
| `slot_start` | `timestamptz` | NO | UTC |
| `slot_end` | `timestamptz` | NO | UTC, `CHECK (slot_end > slot_start)` |
| `slot_utc_offset` | `text` | NO | Branch offset at slot e.g. `"+05:30"`, `"-04:00"` (DST auditability) |
| `business_date` | `date` | NO | Branch local date |
| `slot_capacity_snapshot` | `integer` | NO | `CHECK (slot_capacity_snapshot >= 1)` |
| `status` | `text` | NO | `CHECK (status IN ('booked','checked_in','cancelled','rescheduled','completed','no_show','expired'))` |
| `confirmation_code` | `text` | NO | `UNIQUE (organisation_id, confirmation_code)` (random non-sequential e.g. `QS-8F3K9M`) |
| `rescheduled_from_id` | `uuid` | YES | FK → `appointments(id)` |
| `idempotency_key` | `text` | YES | Optional correlation |
| `public_manage_token_hash` | `text` | YES | SHA-256 of CSPRNG 192-bit token for public cancel/reschedule link |
| `version` | `integer` | NO | default `1` |
| `created_at` / `updated_at` | `timestamptz` | NO | `now()` |

**Exclusion Constraint (`slot_capacity = 1`):**
```sql
ALTER TABLE appointments
  ADD CONSTRAINT appointments_no_overlap_cap1
  EXCLUDE USING gist (
    branch_id WITH =,
    service_id WITH =,
    tstzrange(slot_start, slot_end, '[)') WITH &&
  )
  WHERE (status IN ('booked', 'checked_in') AND slot_capacity_snapshot = 1);
```
**Indexes:** `(organisation_id, branch_id, business_date, status)`, `(customer_id, slot_start DESC)`, `(status, slot_end) WHERE status = 'booked'` (expiry job), unique `(public_manage_token_hash) WHERE public_manage_token_hash IS NOT NULL`.

### 4.12 `queue_sessions`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `branch_id` | `uuid` | NO | FK → `branches(id)` |
| `service_id` | `uuid` | NO | FK → `services(id)` |
| `business_date` | `date` | NO | Branch local date |
| `status` | `text` | NO | `CHECK (status IN ('open','paused','closed'))`, default `'open'` |
| `rule_version` | `integer` | NO | Active policy version pinned at session creation |
| `current_sequence` | `integer` | NO | default `0`, `CHECK (current_sequence >= 0)` |
| `last_event_sequence` | `bigint` | NO | Monotonic SSE replay counter, default `0` |
| `created_at` / `updated_at` | `timestamptz` | NO | `now()` |
| `closed_at` | `timestamptz` | YES | — |

**Unique:** `(branch_id, service_id, business_date)`. **Index:** `(organisation_id, branch_id, business_date)`.

### 4.13 `tokens`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `branch_id` | `uuid` | NO | FK → `branches(id)` (denormalized for fast tenant/branch queries) |
| `service_id` | `uuid` | NO | FK → `services(id)` |
| `queue_session_id` | `uuid` | NO | FK → `queue_sessions(id)` |
| `appointment_id` | `uuid` | YES | FK → `appointments(id)` (`UNIQUE WHERE appointment_id IS NOT NULL AND status <> 'cancelled'`) |
| `customer_id` | `uuid` | YES | FK → `customers(id)` |
| `transferred_from_token_id` | `uuid` | YES | FK → `tokens(id)` |
| `preferred_counter_id` | `uuid` | YES | FK → `counters(id)` (for targeted transfer) |
| `token_number` | `integer` | NO | `CHECK (token_number >= 1)` |
| `token_prefix` | `text` | NO | e.g. `A` |
| `display_code` | `text` | NO | e.g. `A-014` (`token_prefix || '-' || lpad(token_number::text, 3, '0')`) |
| `source` | `text` | NO | `CHECK (source IN ('walk_in','appointment','transfer'))` |
| `priority` | `integer` | NO | Computed priority score (higher = earlier) |
| `priority_reason` | `text` | NO | e.g. `fifo`, `appointment`, `accessibility`, `staff_override` |
| `status` | `text` | NO | `CHECK (status IN ('booked','checked_in','waiting','called','serving','completed','no_show','cancelled','transferred','abandoned'))` |
| `requeue_count` | `smallint` | NO | default `0` |
| `public_status_token_hash` | `text` | YES | SHA-256 of CSPRNG 192-bit token (pepper-keyed); cleared after TTL |
| `public_token_expires_at` | `timestamptz` | YES | Default end of `business_date` + 24h |
| `selection_explanation_json` | `jsonb` | YES | `{ reason, ruleVersion, factors }` saved on `call-next` |
| `counter_id` | `uuid` | YES | FK → `counters(id)` |
| `checked_in_at` / `called_at` / `serving_at` / `completed_at` / `expires_at` | `timestamptz` | YES | Lifecycle timestamps |
| `version` | `integer` | NO | default `1` |
| `created_at` / `updated_at` | `timestamptz` | NO | `now()` |

**Unique:** `(queue_session_id, token_number)`.
**Indexes:**
- `idx_tokens_call_next`: `(branch_id, service_id, priority DESC, created_at ASC, id ASC) WHERE status = 'waiting'`
- `idx_tokens_session_status`: `(queue_session_id, status, priority DESC, created_at ASC)`
- `idx_tokens_public_hash`: `UNIQUE (public_status_token_hash) WHERE public_status_token_hash IS NOT NULL`
- `idx_tokens_analytics`: `(organisation_id, branch_id, created_at DESC)`
- `idx_tokens_called_grace`: `(status, called_at) WHERE status = 'called'`
- `idx_tokens_cleanup_pub`: `(public_token_expires_at) WHERE public_status_token_hash IS NOT NULL`

### 4.14 `queue_events` (Immutable Audit Trail)
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `queue_session_id` | `uuid` | NO | FK → `queue_sessions(id)` |
| `token_id` | `uuid` | NO | FK → `tokens(id)` |
| `event_type` | `text` | NO | e.g. `token.created`, `token.checked_in`, `token.called`, `token.serving`, `token.completed`, `token.no_show`, `token.cancelled`, `token.requeued`, `token.transferred`, `token.abandoned`, `token.priority_overridden` |
| `actor_id` | `uuid` | YES | FK → `users(id)` (`NULL` = system/worker/public self-service) |
| `actor_role` | `text` | YES | Role snapshot |
| `counter_id` | `uuid` | YES | FK → `counters(id)` |
| `from_status` | `text` | YES | `NULL` on creation |
| `to_status` | `text` | NO | Target status |
| `reason` | `text` | YES | Human/rule reason |
| `metadata_json` | `jsonb` | NO | default `'{}'` (zero PII) |
| `sequence` | `integer` | NO | Per-token monotonic sequence (`UNIQUE (token_id, sequence)`) |
| `created_at` | `timestamptz` | NO | `now()` |

**Indexes:** `(token_id, sequence)`, `(queue_session_id, created_at DESC)`, `(organisation_id, created_at DESC)`.

### 4.15 `sse_events` (Monotonic Replay Log)
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `bigint` | NO | `GENERATED ALWAYS AS IDENTITY` PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `branch_id` | `uuid` | NO | FK → `branches(id)` |
| `queue_session_id` | `uuid` | NO | FK → `queue_sessions(id)` |
| `queue_sequence` | `bigint` | NO | Allocated via `queue_sessions.last_event_sequence` under row lock (gap-free!) |
| `event_type` | `text` | NO | e.g. `queue.token_created`, `queue.token_called`, ... |
| `payload_json` | `jsonb` | NO | **Strictly zero PII** (masked display code, status, counter name, wait estimate) |
| `created_at` | `timestamptz` | NO | `now()` |

**Unique:** `(queue_session_id, queue_sequence)`. **Indexes:** `(queue_session_id, queue_sequence ASC)`, `(created_at)` (cleanup job).

### 4.16 `users`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `email` | `text` | NO | Stored lowercase; `UNIQUE WHERE deleted_at IS NULL` |
| `password_hash` | `text` | NO | Argon2id PHC string |
| `full_name` | `text` | NO | — |
| `is_platform_admin` | `boolean` | NO | default `false` |
| `status` | `text` | NO | `CHECK (status IN ('active','disabled'))`, default `'active'` |
| `last_login_at` | `timestamptz` | YES | — |
| `created_at` / `updated_at` / `deleted_at` | `timestamptz` | NO/NO/YES | standard |

### 4.17 `memberships`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `user_id` | `uuid` | NO | FK → `users(id)` |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `branch_id` | `uuid` | YES | FK → `branches(id)` (`NULL` = org-wide role) |
| `role` | `text` | NO | `CHECK (role IN ('customer','receptionist','service_agent','branch_manager','organisation_admin'))` |
| `status` | `text` | NO | `CHECK (status IN ('active','revoked'))`, default `'active'` |
| `created_at` / `updated_at` | `timestamptz` | NO | `now()` |

**Unique (partial):** `(user_id, organisation_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), role) WHERE status = 'active'`. **Index:** `(organisation_id, user_id)`.

### 4.18 `refresh_sessions`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `user_id` | `uuid` | NO | FK → `users(id)` ON DELETE CASCADE |
| `family_id` | `uuid` | NO | Token rotation family for reuse detection |
| `token_hash` | `text` | NO | `UNIQUE`, SHA-256 of opaque 256-bit token |
| `user_agent` / `ip_prefix` | `text` | YES | Privacy-minimized (truncated IP e.g. `/24`) |
| `expires_at` | `timestamptz` | NO | — |
| `rotated_at` / `revoked_at` | `timestamptz` | YES | — |
| `created_at` | `timestamptz` | NO | `now()` |

Indexes: `(user_id, revoked_at)`, `(family_id)`, `(expires_at)`.

### 4.19 `notifications`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `user_id` | `uuid` | YES | FK → `users(id)` |
| `customer_id` | `uuid` | YES | FK → `customers(id)` |
| `outbox_event_id` | `uuid` | YES | `UNIQUE` (idempotency guard for worker retries) |
| `channel` | `text` | NO | `CHECK (channel IN ('in_app','email'))` |
| `template_key` | `text` | NO | e.g. `appointment.reminder` |
| `subject` / `body` | `text` | NO | — |
| `status` | `text` | NO | `CHECK (status IN ('pending','sent','read','failed'))`, default `'pending'` |
| `sent_at` / `read_at` | `timestamptz` | YES | — |
| `created_at` / `updated_at` | `timestamptz` | NO | `now()` |

Index: `(user_id, read_at, created_at DESC)`.

### 4.20 `outbox_events`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `organisation_id` | `uuid` | NO | FK → `organisations(id)` |
| `event_type` | `text` | NO | e.g. `token.created`, `appointment.booked` |
| `aggregate_type` | `text` | NO | `token`, `appointment`, `counter`, `queue_session` |
| `aggregate_id` | `uuid` | NO | — |
| `payload_json` | `jsonb` | NO | Minimal ids + non-sensitive event fields |
| `status` | `text` | NO | `CHECK (status IN ('pending','processing','published','failed'))`, default `'pending'` |
| `attempts` | `integer` | NO | default `0` |
| `last_error` | `text` | YES | — |
| `available_at` | `timestamptz` | NO | `now()` (backoff scheduling) |
| `published_at` | `timestamptz` | YES | — |
| `created_at` | `timestamptz` | NO | `now()` |

Index: `idx_outbox_pending` `(status, available_at, created_at) WHERE status IN ('pending','failed')`.

### 4.21 `idempotency_keys`
| Column | Type | Null | Default / Constraint |
|---|---|---|---|
| `id` | `uuid` | NO | PK |
| `scope_key` | `text` | NO | e.g. `user:{id}` or `anon:{ip_prefix}` or `org:{id}` |
| `method` | `text` | NO | e.g. `POST` |
| `path` | `text` | NO | Canonical route path |
| `idempotency_key` | `text` | NO | Header value (16–128 chars) |
| `request_hash` | `text` | NO | SHA-256 of canonicalized JSON body |
| `response_status` | `integer` | YES | Set on commit |
| `response_body_json` | `jsonb` | YES | Cached response payload |
| `expires_at` | `timestamptz` | NO | `now() + interval '48 hours'` |
| `created_at` | `timestamptz` | NO | `now()` |

**Unique:** `(scope_key, method, path, idempotency_key)`. **Index:** `(expires_at)`.

## 5. Retention & Cleanup Policy

| Data | Default Retention | Action |
|---|---|---|
| `tokens.public_status_token_hash` | End of `business_date` + 24h | Null out hash (breaks link, preserves row/analytics) |
| `sse_events` | 24h | Delete rows (`cleanup` worker); reconnects fall back to `queue.snapshot` |
| `idempotency_keys` | 48h | Delete rows |
| `refresh_sessions` (expired/revoked) | 7d after expiry | Delete rows |
| `outbox_events` (`published`) | 14d | Delete/archive rows |
| `tokens`, `queue_events`, `appointments` | Retained (portfolio analytics) | Future: monthly range partitioning when `> 10M` rows |

## 6. Drizzle Kit Migration Strategy

- Schema lives in `packages/db/src/schema/*.ts`.
- SQL migrations generated via `drizzle-kit generate` → committed in `packages/db/drizzle/NNNN_*.sql`.
- Custom DDL (`CREATE EXTENSION btree_gist`, `EXCLUDE USING gist`, partial unique indexes with `COALESCE`, `CHECK` constraints) authored as explicit custom migrations via `drizzle-kit generate --custom` and kept under version control — **never** rely on `drizzle-kit push` outside throwaway sandboxes.
- App boot does NOT auto-migrate; explicit step `pnpm db:migrate` runs inside CI/startup script with advisory lock (`pg_advisory_lock`).
- Forward-only additive migrations (expand → backfill → contract) for zero-downtime compatibility.
