import {
  type AnyPgColumn,
  bigint,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { appointments, customers } from './scheduling.js';
import { branches, counters, organisations, services } from './tenancy.js';
import { users } from './auth.js';

export const queueSessions = pgTable(
  'queue_sessions',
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
    businessDate: date('business_date').notNull(),
    status: text('status').notNull().default('open'),
    ruleVersion: integer('rule_version').notNull().default(1),
    currentSequence: integer('current_sequence').notNull().default(0),
    lastEventSequence: bigint('last_event_sequence', { mode: 'number' }).notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('uidx_queue_sessions_branch_svc_date').on(
      table.branchId,
      table.serviceId,
      table.businessDate,
    ),
    index('idx_queue_sessions_org_branch_date').on(
      table.organisationId,
      table.branchId,
      table.businessDate,
    ),
  ],
);

export const tokens = pgTable(
  'tokens',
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
    queueSessionId: uuid('queue_session_id')
      .notNull()
      .references(() => queueSessions.id),
    appointmentId: uuid('appointment_id').references(() => appointments.id),
    customerId: uuid('customer_id').references(() => customers.id),
    transferredFromTokenId: uuid('transferred_from_token_id').references(
      (): AnyPgColumn => tokens.id,
    ),
    preferredCounterId: uuid('preferred_counter_id').references(() => counters.id),
    tokenNumber: integer('token_number').notNull(),
    tokenPrefix: text('token_prefix').notNull(),
    displayCode: text('display_code').notNull(),
    source: text('source').notNull(),
    priority: integer('priority').notNull().default(0),
    priorityReason: text('priority_reason').notNull().default('fifo'),
    status: text('status').notNull().default('waiting'),
    requeueCount: smallint('requeue_count').notNull().default(0),
    publicStatusTokenHash: text('public_status_token_hash'),
    publicTokenExpiresAt: timestamp('public_token_expires_at', { withTimezone: true }),
    selectionExplanationJson: jsonb('selection_explanation_json').$type<
      Record<string, unknown>
    >(),
    counterId: uuid('counter_id').references(() => counters.id),
    checkedInAt: timestamp('checked_in_at', { withTimezone: true }),
    calledAt: timestamp('called_at', { withTimezone: true }),
    servingAt: timestamp('serving_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uidx_tokens_session_number').on(table.queueSessionId, table.tokenNumber),
    index('idx_tokens_session_status').on(
      table.queueSessionId,
      table.status,
      table.priority,
      table.createdAt,
    ),
    index('idx_tokens_analytics').on(table.organisationId, table.branchId, table.createdAt),
  ],
);

export const queueEvents = pgTable(
  'queue_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    queueSessionId: uuid('queue_session_id')
      .notNull()
      .references(() => queueSessions.id),
    tokenId: uuid('token_id')
      .notNull()
      .references(() => tokens.id),
    eventType: text('event_type').notNull(),
    actorId: uuid('actor_id').references(() => users.id),
    actorRole: text('actor_role'),
    counterId: uuid('counter_id').references(() => counters.id),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    reason: text('reason'),
    metadataJson: jsonb('metadata_json')
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    sequence: integer('sequence').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uidx_queue_events_token_seq').on(table.tokenId, table.sequence),
    index('idx_queue_events_session_created').on(table.queueSessionId, table.createdAt),
    index('idx_queue_events_org_created').on(table.organisationId, table.createdAt),
  ],
);

export const sseEvents = pgTable(
  'sse_events',
  {
    id: bigint('id', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    branchId: uuid('branch_id')
      .notNull()
      .references(() => branches.id),
    queueSessionId: uuid('queue_session_id')
      .notNull()
      .references(() => queueSessions.id),
    queueSequence: bigint('queue_sequence', { mode: 'number' }).notNull(),
    eventType: text('event_type').notNull(),
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('uidx_sse_events_session_seq').on(table.queueSessionId, table.queueSequence),
    index('idx_sse_events_created').on(table.createdAt),
  ],
);
