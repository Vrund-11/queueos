# QueueOS — Functional, UI, API & Logic Gap Audit

> **Status:** Spec Only — awaiting approval before implementation.
> **Scope:** Full audit of `apps/api`, `apps/web`, `apps/worker`, `packages/contracts`, `e2e`, and `docs`.

---

## Summary Counts

- **P0 (Broken / Blocking):** 7
- **P1 (Missing Operational CRUD / Logic / Wiring):** 12
- **P2 (Polish / Contract Drift):** 5

---

## P0 — Broken / Blocking

### Q-P0-1: Staff Walk-Ins & Bookings Overwrite Shared `customers` Row + Cross-Org `404`
- **Where:**
  - `apps/api/src/modules/queues/routes.ts:103` & `appointments/routes.ts:58`
  - `apps/api/src/lib/queue-tx.ts:368-394, 636-638, 701, 1443`
  - `apps/web/src/pages/BookPage.tsx` & `JoinQueuePage.tsx:98-123` (`apiFetch` sends `Authorization` + `X-Tenant-Org-Id`)
- **Root Cause:** Staff walk-ins/bookings pass `actorUserId: auth.userId` into `resolveOrCreateCustomer()`, which matches `(organisationId, userId)` and overwrites that single row (`name`, `phoneOrEmail`) on every visitor + misroutes notifications to staff + latest visitor. Additionally, a logged-in user on Org A trying to book/join public Org B branches gets `404 Branch not found` because `apiFetch` includes `X-Tenant-Org-Id`.
- **Implementation Plan:**
  1. When `auth.activeRole` is staff (`receptionist`, `service_agent`, `branch_manager`, `org_admin`) booking/issuing for a walk-in/visitor, pass `userId: null` (match by `phoneOrEmail` or create distinct customer record) instead of linking `actorUserId`! Reserve `userId` linkage for self-service `customer` role or explicit `customerUserId`.
  2. Do not scope public branch lookups/bookings (`/public/*` or `/book` cross-org selector) with caller's `X-Tenant-Org-Id`, or handle branch's own `organisationId` on public routes cleanly.

### Q-P0-2: Staff Invitation Emails Dropped by Worker + Token Ephemeral in UI
- **Where:**
  - `apps/api/src/modules/catalog/routes.ts:1124-1165`
  - `apps/worker/src/handlers/outbox-relay.ts:64-78, 136-140`
  - `apps/worker/src/handlers/notifications.ts:44-205, 224-332`
  - `apps/web/src/pages/AdminConsolePage.tsx:100, 1367`
- **Root Cause:** `outbox-relay` ignores `'membership.invited'` and requires `userId`/`customerId`, while invite payloads carry email only -> Mailpit never gets invite emails. In UI, `lastInviteLink` disappears on reload and `GET /invitations` returns no usable token/dev preview.
- **Implementation Plan:**
  1. Add `'membership.invited'` to `NOTIFICATION_EVENT_TYPES`, support direct recipient `email` + `acceptUrl` in `notifications.ts` (`buildNotificationCopy` + `resolveNotificationRecipient`).
  2. Surface active pending invites (`resend` regenerating token cleanly in dev) in `AdminConsolePage.tsx`.

### Q-P0-3: Receptionist Check-In by Confirmation Code Fails Before First Session / Wrong Service
- **Where:** `apps/web/src/pages/ReceptionPage.tsx:86, 129-145`, `apps/api/src/lib/queue-tx.ts:1708-1714`.
- **Root Cause:** `checkInByCodeMut` always posts to `todayQuery.data?.sessions[0]?.queueSessionId`. Fails if no session opened yet (`null`) OR if the appointment belongs to a secondary service (`409 INVALID_TRANSITION`).
- **Implementation Plan:** Switch Reception confirmation-code check-in to `POST /api/v1/public/appointments/check-in` (`public/routes.ts:595`) or pass `appointmentId` via `POST /api/v1/appointments/:id/check-in`, which resolves the correct service queue session (auto-creating if open) cleanly.

### Q-P0-4: Newly Created Branches Cannot Create Initial `queue_policy` or `operating_hours`
- **Where:** `apps/api/src/modules/catalog/routes.ts:103-128`, `apps/web/src/pages/AdminConsolePage.tsx:180-185, 1132-1137`.
- **Root Cause:** Creating a new branch leaves `queue_policies` and `operating_hours` empty -> `/public/availability` returns `[]` and `AdminConsolePage` shows `<EmptyState>` with no create form/button when `policiesQuery.data` is `[]` (even though `savePolicyMut` supports `POST /queue-policies`).
- **Implementation Plan:**
  1. Optionally seed sensible default `operating_hours` (Mon–Fri 09:00–17:00) + default `queue_policy` inside `POST /branches` (or provide 1-click "Initialize Default Policy & Hours" + editable draft form in `AdminConsolePage` when empty).

### Q-P0-5: Public `/manage/:manageToken` Lacks Read Endpoint & Fails Reschedule on Non-Default Branch/Service
- **Where:** `apps/api/src/modules/public/routes.ts:532-557`, `apps/web/src/pages/ManageAppointmentPage.tsx:25-44, 122-160`.
- **Root Cause:** No `GET /api/v1/public/appointments/:manageToken` exists; page hardcodes `[0]` (`North Clinic` / `General Intake`) and allows editing branch/service dropdowns, causing `400 VALIDATION_ERROR` when rescheduling appointments from any other branch or service.
- **Implementation Plan:**
  1. Add `GET /api/v1/public/appointments/:manageToken` returning zero-PII-safe appointment summary (`branchId`, `branchName`, `serviceId`, `serviceName`, `slotStartUtc`, `slotEndUtc`, `status`, `branchTimezone`).
  2. Hydrate `ManageAppointmentPage.tsx` from that endpoint and lock branch/service cleanly during reschedule.

### Q-P0-6: `platform_admin` Landing & Admin Console Broken Without Tenant Selector
- **Where:** `apps/web/src/lib/navigation.ts:45, 64-72`, `apps/web/src/pages/AdminConsolePage.tsx:111, 129, 443-453`, `packages/ui/src/AppShell.tsx:93`.
- **Root Cause:** `platform_admin` routes to `/admin/notifications` without `X-Tenant-Org-Id`, top nav hides `/platform/organisations` & `/platform/dlq`, `AppShell` only shows org switcher when `memberships.length > 1`, causing `400 VALIDATION_ERROR` silently hidden by `activeError`.
- **Implementation Plan:**
  1. Route `platform_admin` to `/platform/organisations` and display Platform links (`Organisations`, `DLQ`) in navigation.
  2. Support selecting an inspected tenant org in `X-Tenant-Org-Id` for `platform_admin` (`packages/ui` AppShell) + surface `branchesQuery`/`servicesQuery`/`platformOrgsQuery`/`dlqQuery` errors cleanly in `activeError`.

### Q-P0-7: Seed Dates Hardcoded to `2026-12-22`
- **Where:** `apps/api/src/db/seed.ts:138-140, 391`, `apps/worker/src/handlers/expiry.ts:134, 593`.
- **Root Cause:** Seeded tokens, queue sessions, and appointments were anchored to fixed `2026-12-22`. On `2026-12-23+`, `/reception` and `/display` look empty after expiration.
- **Implementation Plan:** Compute seeded `businessDate`, `slotStart`, and `publicTokenExpiresAt` dynamically relative to `new Date()` (in branch TZ) so `pnpm db:seed` always populates active today + tomorrow data cleanly.

---

## P1 — Missing Operational CRUD & Workflows

1. **Branches Edit & Deactivate UI (`AdminConsolePage.tsx:551-677`):** Wire existing `updateBranch` (`PATCH /branches/:id`) and `DELETE /branches/:id`.
2. **Services Edit, Delete & `capacityPerDay` (`AdminConsolePage.tsx:680-810`):** Add full Edit modal (`name`, `code`, `duration`, `capacityPerDay`, `priorityWeight`, `active`), Delete button, and `capacityPerDay` field on Create.
3. **Counters Edit, Delete & `assignedUserId` Assignment (`AdminConsolePage.tsx:813-937`):** Wire `PATCH`/`DELETE /counters/:id` including assigning/clearing `assignedUserId` (`service_agent` dropdown), since `transitionTokenTx` enforces `assignedUserId` when set.
4. **Operating Hours Break Periods, Branch Reset & Org-Wide Holidays (`AdminConsolePage.tsx:940-1107`, `catalog/routes.ts:755`):** Add break-period row editor, reset `hoursDraft` cleanly when switching to a branch with `[]` hours, allow creating org-wide (`branchId = null`) holidays, and return org-wide holidays on `GET /holidays?branchId=...`.
5. **Queue Policies Missing Fields (`AdminConsolePage.tsx:1110-1315`):** Expose `maxQueueCapacity`, `maxRequeueCount`, `checkinEarlyMinutes`, `checkinLateGraceMinutes`, `cancelCutoffMinutes`, and `rescheduleCutoffMinutes`.
6. **Slot Bucket Override Capacity API & UI:** Add endpoint & schedule panel UI to inspect/override per-slot `capacity` (`QUEUE-RULES-AND-SCHEDULING.md:52`).
7. **Membership Role/Branch Edit & Accept-Invite UX (`AdminConsolePage.tsx:1318-1467`, `AuthPages.tsx:373-483`):** Support editing `role` & `branchId` via `PATCH /memberships/:id`; show branch name in member list; hide org-admin-only invite/revoke controls from `branch_manager` (`403`); on `AcceptInvitationPage`, redirect existing unauthenticated users cleanly with `?token=` preserved and refresh auth context after acceptance.
8. **Platform Admin Org Edit, Counts & DLQ Inspector (`AdminConsolePage.tsx:1470-1632`, `platform/routes.ts:122, 162`):** Wire `PATCH /platform/organisations/:id` (Suspend/Archive/Rename); return real `branchCount`/`counterCount` in list; read `queueos:dlq:items` + add payload inspection + confirm dialog in DLQ tab.
9. **Customer Portal Reschedule, Tokens Route & Branch TZ Formatting (`CustomerPortalPage.tsx`, `appointments/routes.ts:156-168`):** Wire inline Reschedule modal (`queueApi.rescheduleAppointment`); add `/me/tokens` route; show confirmation/tracking link after Self Check-In; include `branchTimezone` in `/appointments/me` and format timestamps in branch TZ (not browser TZ).
10. **Queue Session Lifecycle (Open / Pause / Close) & Booked Arrivals Search (`ReceptionPage.tsx`, `queues/routes.ts:184, 238`):** Add API + UI to explicitly open/pause/close `queue_sessions`; list today's `booked` appointments alongside `tokens` on `/reception` so receptionists can search/check in arrivals by name; expose counter status overview & appropriate counter open/pause/close permissions.
11. **Transfer Counter Compatibility & Branch-Scoped Switcher Guards (`CounterConsolePage.tsx`, `queue-tx.ts:2580-2593`, `ReceptionPage.tsx`):** Filter transfer target counters strictly by `targetServiceId` mapping (`counter_services`) and active status + enforce compatibility inside `transferTokenTx` (preventing stranded tokens); scope branch switcher to allowed branches for `branch_manager`/`service_agent`/`receptionist`; preserve `/counter/:counterId` route selection; fix `checkInAppointmentTx` SSE payload wait estimate (`waitingCount` vs `positionAhead`).
12. **Display Board `"UP NEXT"` List & Empty-Session Live Status (`DisplayBoardPage.tsx:159`, `public/routes.ts:388-395`):** Include masked waiting/up-next token codes per service in `GET /public/branches/:id/display` (`SCREENS-AND-FLOWS.md:71`) and subscribe at branch-level SSE (or report Ready) when `todaySessions` is empty.

---

## P2 — Polish & Contract Drift

1. Add missing spec route aliases in `App.tsx` (`/me/tokens`, `/platform/health`, `/reception/:branchId/*`, `/manage/:branchId/*`).
2. Add Token Events (`GET /tokens/:id/events`) & Branch Audit Viewer (`GET /branches/:id/audit-events`) tab/drawer.
3. Return `selectionExplanationJson` on active token in `GET /counters` so `"Why selected?"` survives refresh; enforce `maxRequeueCount` disable state & `no-show` override reason modal in `CounterConsolePage.tsx`.
4. Trigger analytics cache invalidation on token completion (`queue-tx.ts`) and align `countTokensAhead` estimate with `weighted_priority` aging.
5. Reset `issuedTicket`/`walkInKeyRef` cleanly on `Issue First Walk-In` (`ReceptionPage.tsx:333`), set `min={today}` on `BookPage.tsx:315` date input, and harmonize `organisation_admin` vs `org_admin` + check-in endpoints in `docs/{PRD,API-CONTRACT,SCREENS-AND-FLOWS}.md`.
