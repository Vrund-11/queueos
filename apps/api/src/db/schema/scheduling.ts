import {
  type AnyPgColumn,
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { branches, organisations, services } from './tenancy.js';
import { users } from './auth.js';

export const operatingHours = pgTable(
  'operating_hours',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id),
    weekday: smallint('weekday').notNull(),
    isClosed: boolean('is_closed').notNull().default(false),
    opensAt: time('opens_at'),
    closesAt: time('closes_at'),
    breakPeriodsJson: jsonb('break_periods_json')
      .$type<Array<{ start: string; end: string }>>()
      .notNull()
      .default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('uidx_operating_hours_branch_weekday').on(table.branchId, table.weekday)],
);

export const holidays = pgTable('holidays', {
  id: uuid('id').defaultRandom().primaryKey(),
  organisationId: uuid('organisation_id')
    .notNull()
    .references(() => organisations.id),
  branchId: uuid('branch_id').references(() => branches.id),
  holidayDate: date('holiday_date').notNull(),
  name: text('name').notNull(),
  isFullDay: boolean('is_full_day').notNull().default(true),
  closedFrom: time('closed_from'),
  closedUntil: time('closed_until'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const queuePolicies = pgTable('queue_policies', {
  id: uuid('id').defaultRandom().primaryKey(),
  organisationId: uuid('organisation_id')
    .notNull()
    .references(() => organisations.id),
  branchId: uuid('branch_id')
    .notNull()
    .references(() => branches.id),
  serviceId: uuid('service_id').references(() => services.id),
  ruleVersion: integer('rule_version').notNull().default(1),
  orderingMode: text('ordering_mode').notNull().default('appointment_priority'),
  appointmentPriorityBoost: integer('appointment_priority_boost').notNull().default(20),
  accessibilityPriorityBoost: integer('accessibility_priority_boost').notNull().default(30),
  maxQueueCapacity: integer('max_queue_capacity'),
  allowPublicWalkIn: boolean('allow_public_walk_in').notNull().default(false),
  allowRequeueOnNotReady: boolean('allow_requeue_on_not_ready').notNull().default(true),
  maxRequeueCount: smallint('max_requeue_count').notNull().default(1),
  noShowGraceSeconds: integer('no_show_grace_seconds').notNull().default(180),
  checkinEarlyMinutes: integer('checkin_early_minutes').notNull().default(30),
  checkinLateGraceMinutes: integer('checkin_late_grace_minutes').notNull().default(15),
  cancelCutoffMinutes: integer('cancel_cutoff_minutes').notNull().default(60),
  rescheduleCutoffMinutes: integer('reschedule_cutoff_minutes').notNull().default(60),
  dstAmbiguousPolicy: text('dst_ambiguous_policy').notNull().default('first_occurrence_only'),
  transferPolicyJson: jsonb('transfer_policy_json')
    .$type<{ allowCrossService: boolean; preservePriority: boolean }>()
    .notNull()
    .default({ allowCrossService: true, preservePriority: true }),
  slaTargetWaitMinutes: integer('sla_target_wait_minutes').notNull().default(20),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const customers = pgTable('customers', {
  id: uuid('id').defaultRandom().primaryKey(),
  organisationId: uuid('organisation_id')
    .notNull()
    .references(() => organisations.id),
  userId: uuid('user_id').references(() => users.id),
  name: text('name').notNull(),
  phoneOrEmail: text('phone_or_email'),
  accessibilityFlagsJson: jsonb('accessibility_flags_json')
    .$type<Record<string, boolean>>()
    .notNull()
    .default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const slotBuckets = pgTable(
  'slot_buckets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id),
    serviceId: uuid('service_id')
      .notNull()
      .references(() => services.id),
    slotStart: timestamp('slot_start', { withTimezone: true }).notNull(),
    slotEnd: timestamp('slot_end', { withTimezone: true }).notNull(),
    capacity: integer('capacity').notNull(),
    bookedCount: integer('booked_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uidx_slot_buckets_branch_service_start').on(
      table.branchId,
      table.serviceId,
      table.slotStart,
    ),
    index('idx_slot_buckets_range').on(
      table.branchId,
      table.serviceId,
      table.slotStart,
      table.slotEnd,
    ),
  ],
);

export const appointments = pgTable(
  'appointments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id),
    serviceId: uuid('service_id')
      .notNull()
      .references(() => services.id),
    customerId: uuid('customer_id')
      .notNull()
      .references(() => customers.id),
    slotBucketId: uuid('slot_bucket_id')
      .notNull()
      .references(() => slotBuckets.id),
    slotStart: timestamp('slot_start', { withTimezone: true }).notNull(),
    slotEnd: timestamp('slot_end', { withTimezone: true }).notNull(),
    slotUtcOffset: text('slot_utc_offset').notNull(),
    businessDate: date('business_date').notNull(),
    slotCapacitySnapshot: integer('slot_capacity_snapshot').notNull(),
    status: text('status').notNull().default('booked'),
    confirmationCode: text('confirmation_code').notNull(),
    rescheduledFromId: uuid('rescheduled_from_id').references(
      (): AnyPgColumn => appointments.id,
    ),
    idempotencyKey: text('idempotency_key'),
    publicManageTokenHash: text('public_manage_token_hash'),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uidx_appointments_org_confirmation').on(
      table.organisationId,
      table.confirmationCode,
    ),
    index('idx_appointments_org_branch_date_status').on(
      table.organisationId,
      table.branchId,
      table.businessDate,
      table.status,
    ),
    index('idx_appointments_customer_slot').on(table.customerId, table.slotStart),
  ],
);
