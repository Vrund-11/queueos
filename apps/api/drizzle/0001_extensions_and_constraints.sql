-- Extensions required by QueueOS
CREATE EXTENSION IF NOT EXISTS pgcrypto;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint

-- Deferred/cross-table FKs on counters
ALTER TABLE "counters"
  ADD CONSTRAINT "counters_assigned_user_id_users_id_fk"
  FOREIGN KEY ("assigned_user_id") REFERENCES "public"."users"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "counters"
  ADD CONSTRAINT "counters_active_token_id_tokens_id_fk"
  FOREIGN KEY ("active_token_id") REFERENCES "public"."tokens"("id") DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint

-- CHECK constraints matching DATA-MODEL.md
ALTER TABLE "organisations"
  ADD CONSTRAINT "chk_organisations_name_len" CHECK (length("name") BETWEEN 2 AND 120),
  ADD CONSTRAINT "chk_organisations_slug_fmt" CHECK ("slug" ~ '^[a-z0-9-]+$'),
  ADD CONSTRAINT "chk_organisations_status" CHECK ("status" IN ('active', 'suspended', 'archived'));
--> statement-breakpoint

ALTER TABLE "branches"
  ADD CONSTRAINT "chk_branches_name_len" CHECK (length("name") BETWEEN 2 AND 120),
  ADD CONSTRAINT "chk_branches_status" CHECK ("status" IN ('active', 'inactive', 'maintenance'));
--> statement-breakpoint

ALTER TABLE "services"
  ADD CONSTRAINT "chk_services_avg_duration" CHECK ("average_duration_minutes" BETWEEN 1 AND 480),
  ADD CONSTRAINT "chk_services_slot_duration" CHECK ("slot_duration_minutes" BETWEEN 5 AND 480),
  ADD CONSTRAINT "chk_services_slot_capacity" CHECK ("slot_capacity" >= 1),
  ADD CONSTRAINT "chk_services_capacity_per_day" CHECK ("capacity_per_day" IS NULL OR "capacity_per_day" >= 1);
--> statement-breakpoint

ALTER TABLE "counters"
  ADD CONSTRAINT "chk_counters_number" CHECK ("counter_number" >= 1),
  ADD CONSTRAINT "chk_counters_status" CHECK ("status" IN ('closed', 'open', 'paused'));
--> statement-breakpoint

ALTER TABLE "operating_hours"
  ADD CONSTRAINT "chk_operating_hours_weekday" CHECK ("weekday" BETWEEN 0 AND 6),
  ADD CONSTRAINT "chk_operating_hours_times" CHECK ("is_closed" OR ("opens_at" IS NOT NULL AND "closes_at" IS NOT NULL AND "closes_at" > "opens_at"));
--> statement-breakpoint

ALTER TABLE "queue_policies"
  ADD CONSTRAINT "chk_queue_policies_ordering_mode" CHECK ("ordering_mode" IN ('fifo', 'appointment_priority', 'weighted_priority')),
  ADD CONSTRAINT "chk_queue_policies_dst_policy" CHECK ("dst_ambiguous_policy" IN ('first_occurrence_only', 'exclude_ambiguous'));
--> statement-breakpoint

ALTER TABLE "slot_buckets"
  ADD CONSTRAINT "chk_slot_buckets_window" CHECK ("slot_end" > "slot_start"),
  ADD CONSTRAINT "chk_slot_buckets_capacity" CHECK ("capacity" >= 1),
  ADD CONSTRAINT "chk_slot_buckets_booked_count" CHECK ("booked_count" >= 0 AND "booked_count" <= "capacity");
--> statement-breakpoint

ALTER TABLE "appointments"
  ADD CONSTRAINT "chk_appointments_window" CHECK ("slot_end" > "slot_start"),
  ADD CONSTRAINT "chk_appointments_capacity" CHECK ("slot_capacity_snapshot" >= 1),
  ADD CONSTRAINT "chk_appointments_status" CHECK ("status" IN ('booked', 'checked_in', 'cancelled', 'rescheduled', 'completed', 'no_show', 'expired'));
--> statement-breakpoint

-- Layer 2 overlap protection for slot_capacity = 1
ALTER TABLE "appointments"
  ADD CONSTRAINT "appointments_no_overlap_cap1"
  EXCLUDE USING gist (
    "branch_id" WITH =,
    "service_id" WITH =,
    tstzrange("slot_start", "slot_end", '[)') WITH &&
  )
  WHERE ("status" IN ('booked', 'checked_in') AND "slot_capacity_snapshot" = 1);
--> statement-breakpoint

-- Prevent overlapping active slot buckets per (branch, service)
ALTER TABLE "slot_buckets"
  ADD CONSTRAINT "slot_buckets_no_overlap_active"
  EXCLUDE USING gist (
    "branch_id" WITH =,
    "service_id" WITH =,
    tstzrange("slot_start", "slot_end", '[)') WITH &&
  )
  WHERE ("booked_count" > 0);
--> statement-breakpoint

ALTER TABLE "queue_sessions"
  ADD CONSTRAINT "chk_queue_sessions_status" CHECK ("status" IN ('open', 'paused', 'closed')),
  ADD CONSTRAINT "chk_queue_sessions_current_seq" CHECK ("current_sequence" >= 0);
--> statement-breakpoint

ALTER TABLE "tokens"
  ADD CONSTRAINT "chk_tokens_number" CHECK ("token_number" >= 1),
  ADD CONSTRAINT "chk_tokens_source" CHECK ("source" IN ('walk_in', 'appointment', 'transfer')),
  ADD CONSTRAINT "chk_tokens_status" CHECK ("status" IN ('booked', 'checked_in', 'waiting', 'called', 'serving', 'completed', 'no_show', 'cancelled', 'transferred', 'abandoned'));
--> statement-breakpoint

ALTER TABLE "users"
  ADD CONSTRAINT "chk_users_status" CHECK ("status" IN ('active', 'disabled'));
--> statement-breakpoint

ALTER TABLE "memberships"
  ADD CONSTRAINT "chk_memberships_role" CHECK ("role" IN ('customer', 'receptionist', 'service_agent', 'branch_manager', 'org_admin')),
  ADD CONSTRAINT "chk_memberships_status" CHECK ("status" IN ('active', 'revoked'));
--> statement-breakpoint

ALTER TABLE "invitations"
  ADD CONSTRAINT "chk_invitations_role" CHECK ("role" IN ('customer', 'receptionist', 'service_agent', 'branch_manager', 'org_admin'));
--> statement-breakpoint

ALTER TABLE "notifications"
  ADD CONSTRAINT "chk_notifications_channel" CHECK ("channel" IN ('in_app', 'email')),
  ADD CONSTRAINT "chk_notifications_status" CHECK ("status" IN ('pending', 'sent', 'read', 'failed'));
--> statement-breakpoint

ALTER TABLE "outbox_events"
  ADD CONSTRAINT "chk_outbox_events_status" CHECK ("status" IN ('pending', 'processing', 'published', 'failed'));
--> statement-breakpoint

-- Partial & expression unique indexes + hot-path partial indexes
CREATE UNIQUE INDEX "uidx_organisations_slug_active"
  ON "organisations" ("slug") WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_branches_org_slug_active"
  ON "branches" ("organisation_id", "slug") WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "idx_branches_org_status_active"
  ON "branches" ("organisation_id", "status") WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_services_org_code_active"
  ON "services" ("organisation_id", "code") WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "idx_services_org_active"
  ON "services" ("organisation_id", "active") WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_counters_branch_num_active"
  ON "counters" ("branch_id", "counter_number") WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "idx_counters_branch_status_active"
  ON "counters" ("branch_id", "status") WHERE "active" = true AND "deleted_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_holidays_org_branch_date"
  ON "holidays" ("organisation_id", COALESCE("branch_id", '00000000-0000-0000-0000-000000000000'::uuid), "holiday_date");
--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_queue_policies_branch_svc_active"
  ON "queue_policies" ("branch_id", COALESCE("service_id", '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE "active" = true;
--> statement-breakpoint
CREATE INDEX "idx_customers_org_contact_active"
  ON "customers" ("organisation_id", "phone_or_email") WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "idx_appointments_booked_expiry"
  ON "appointments" ("status", "slot_end") WHERE "status" = 'booked';
--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_appointments_manage_token"
  ON "appointments" ("public_manage_token_hash") WHERE "public_manage_token_hash" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_tokens_appointment_active"
  ON "tokens" ("appointment_id") WHERE "appointment_id" IS NOT NULL AND "status" <> 'cancelled';
--> statement-breakpoint
CREATE INDEX "idx_tokens_call_next"
  ON "tokens" ("branch_id", "service_id", "priority" DESC, "created_at" ASC, "id" ASC)
  WHERE "status" = 'waiting';
--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_tokens_public_hash"
  ON "tokens" ("public_status_token_hash") WHERE "public_status_token_hash" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "idx_tokens_called_grace"
  ON "tokens" ("status", "called_at") WHERE "status" = 'called';
--> statement-breakpoint
CREATE INDEX "idx_tokens_cleanup_pub"
  ON "tokens" ("public_token_expires_at") WHERE "public_status_token_hash" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_users_email_active"
  ON "users" ("email") WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "uidx_memberships_active"
  ON "memberships" ("user_id", "organisation_id", COALESCE("branch_id", '00000000-0000-0000-0000-000000000000'::uuid), "role")
  WHERE "status" = 'active';
--> statement-breakpoint
CREATE INDEX "idx_outbox_pending"
  ON "outbox_events" ("status", "available_at", "created_at")
  WHERE "status" IN ('pending', 'failed');
