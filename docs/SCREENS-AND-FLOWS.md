# QueueOS — Screens, Flows & Accessibility

**Stack:** React 19 + Vite + Tailwind CSS + TanStack Query + React Router.
**Status:** Design spec (UI not yet implemented).

## 1. Route & Role Matrix

| Role / Surface | Routes | Primary Navigation |
|---|---|---|
| **Public (Unauthenticated)** | `/`, `/book/:branchId`, `/track/:publicToken`, `/manage/:manageToken`, `/display/:branchId` | Branch finder, Booking wizard, Track link, TV Display Board |
| **Customer** | `/me/appointments`, `/me/tokens`, `/me/notifications` | My Bookings, Active Token, Notifications |
| **Receptionist** | `/reception/:branchId`, `/reception/:branchId/walk-in`, `/reception/:branchId/check-in` | Today's Queues, Issue Walk-In, Check-In Search |
| **Service Agent** | `/staff/counter/:counterId` | Counter Control Deck, Active Token, Next Preview |
| **Branch Manager** | `/manage/:branchId/counters`, `/manage/:branchId/schedule`, `/manage/:branchId/policies`, `/manage/:branchId/analytics` | Counters, Hours & Holidays, Rules, Branch Analytics |
| **Organisation Admin** | `/org/branches`, `/org/services`, `/org/members`, `/org/analytics` | Branches, Services, Staff Roles, Org Analytics |
| **Platform Admin** | `/platform/organisations`, `/platform/dlq`, `/platform/health` | Tenants, Failed Jobs (DLQ), Runtime Health |

## 2. Role Screen Specs

### 2.1 Public / Customer
- **Branch & Service Finder (`/`):** Cards showing branch name, local timezone badge, open/closed status, active service count.
- **Appointment Booking Wizard (`/book/:branchId`):** Service picker → date picker + DST-safe slot grid (displays branch local time + UTC offset pill when DST offset shifts, disables full slots with `"Full"`) → minimal customer form (name, optional contact, accessibility toggle) → confirmation screen with `confirmationCode`, copyable `manageUrl`, and reminder notice.
- **Public Token Tracker (`/track/:publicToken`):** Privacy-safe single-card view: large `displayCode` (`G-014`), status badge, `"~10 min estimated wait"` (explicitly labeled **Estimate**), `"2 ahead in queue"`, assigned counter (once `called`), live SSE badge (`Live` / `Reconnecting...`). **Zero customer name/phone/email rendered.**
- **My Appointments (`/me/appointments`):** Upcoming/past tabs, inline cancel/reschedule modal respecting cutoff policy, one-click self-check-in within window.

### 2.2 Receptionist (`/reception/:branchId`)
- **Today's Queue Dashboard:** Columns per service queue showing `waiting`, `called`, `serving`, `open counters`, `estimated wait`.
- **Walk-In Issue Drawer:** Select service, name, optional contact, elderly/accessibility toggle → instant printable/copyable ticket with `displayCode`, QR code to `/track/:publicToken`, and estimated wait. Client attaches stable UUID `Idempotency-Key` per submission attempt to survive double-click/timeout.
- **Check-In Panel:** Lookup by `confirmationCode` (or customer name within branch scope), single-click Check-In (`POST /api/v1/public/appointments/check-in` or `POST /api/v1/appointments/:appointmentId/check-in`, `booked → checked_in → waiting`).

### 2.3 Service Agent (`/staff/counter/:counterId`)
- **Top bar:** Counter status pill (`Open` / `Paused` / `Closed`), Open/Pause/Close buttons, bound services chips.
- **Hero action (`Call Next`):** Primary high-contrast button (keyboard shortcut `Space` / `Enter` when focused). On empty queue shows non-error info banner `"No eligible waiting tokens"`.
- **Active Token Card:** `displayCode`, service, source badge (`Appointment` / `Walk-in` / `Transfer`), priority badge, **expandable "Why selected?" drawer** showing `selection_explanation_json` (`reason`, `ruleVersion`, `factors`).
- **Action Bar:** `Start Serving` (`called → serving`), `Requeue` (`called → waiting`, disabled if policy/limit exhausted), `No-Show` (countdown timer until grace period ends), `Complete` (`serving → completed`), `Abandon` (`serving → abandoned`).
- **Waiting Queue Preview + Transfer Modal:** Shows next 10 waiting tokens with `Transfer` action (pick target service or target counter in same branch).

### 2.4 Branch Manager & Organisation Admin
- **Counters & Bindings:** CRUD counters, assign `counter_services` matrix checkboxes, see live open/closed status.
- **Operating Hours & Holidays:** Weekly Mon–Sun table with `opens_at`/`closes_at`, break-period rows, holiday calendar (full/partial day), branch IANA timezone display.
- **Queue Policies Editor:** Controls `ordering_mode`, boosts, `max_queue_capacity`, `no_show_grace_seconds`, cutoffs, `dst_ambiguous_policy`, `transfer_policy_json`, `sla_target_wait_minutes`; displays current `rule_version` and warns that saving increments version for new sessions.
- **Analytics Dashboard:** KPI cards (`Avg Wait`, `Avg Service Time`, `No-Show Rate`, `SLA Compliance %`, `Appointment Utilisation`), bar chart (`Queue Length by Hour`), table (`Served per Counter`), CSV export button (future phase-2 optional).

### 2.5 Platform Admin
- **Tenant Directory:** Create/suspend organisations, inspect branch/counter counts.
- **DLQ Console:** Table of failed BullMQ jobs (`queue`, `jobId`, `attempts`, `lastError`, `failedAt`), `Retry` action button (confirm dialog).

### 2.6 Waiting-Room TV / Kiosk Display Board (`/display/:branchId`)
- **Zero-PII Kiosk View:** Designed for `1920x1080` landscape (scales down cleanly to `1024px` tablet). Dark/high-contrast theme with `>= 7:1` headline legibility.
- **Layout:** Left 60% **"NOW CALLING / SERVING"** table (`G-014 → Counter 1`, flashing highlight ring on newly called token); Right 40% **"UP NEXT"** (masked codes only) + per-service estimated wait & active counters footer.
- **Audio / Visual Call Announcement:**
  - Plays soft Web Audio API two-tone chime on `queue.token_called` (no external MP3 download needed!).
  - Browser autoplay policy banner: `"Enable audio chime"` button once per kiosk session; mute toggle always visible.
  - Visual flash animation honors `prefers-reduced-motion` (replaces pulse/blink with solid high-contrast border highlight).
  - Never displays customer name, phone, email, or service-sensitive medical notes.

## 3. Primary End-to-End Flow

```mermaid
flowchart LR
  Book["Customer Books Slot (/book)"] --> CheckIn["Reception Checks In"]
  WalkIn["Reception Issues Walk-In"] --> Wait["Token Waiting + SSE Push"]
  CheckIn --> Wait
  Wait --> Call["Agent Calls Next (+ Explanation)"]
  Call --> Display["TV Board Chime + Highlight"]
  Call --> Serve["Start Serving"]
  Call --> NoShow["No-Show (after grace)"]
  Call --> Requeue["Requeue (if allowed)"]
  Serve --> Done["Complete / Abandon"]
  Wait --> Transfer["Transfer -> Child Token"]
  Transfer --> Wait
```

## 4. Required UI States (Every Data View)

| State | Pattern |
|---|---|
| **Loading** | Layout-matched skeletons (`aria-busy="true"`), disabled submit spinners on mutations (prevents double click) |
| **Empty** | Clear explanation + single primary CTA (e.g., `"No counters configured — Create Counter"`) |
| **Error** | Inline alert with human message, `requestId` copy icon, `Retry` button; `409` conflicts show exact server reason + refresh prompt |
| **SSE Reconnecting** | Non-blocking amber pill `"Live updates reconnecting — showing last update HH:MM:SS"`; retries with `Last-Event-ID`; falls back to 10s polling if Redis/SSE down |
| **No Open Counters** | Wait estimate displays `"Paused — no open counters"` (never `Infinity`, `NaN`, or `0 min`) |

## 5. Responsive Breakpoints & WCAG 2.1 AA

- **Breakpoints:** Mobile `375px` (single column, customer booking/tracker priority), Tablet `768px` (reception desk / agent compact deck), Desktop `1280px+` (split queues + analytics), TV Kiosk `1920px`.
- **Accessibility (verified via Playwright + `@axe-core/playwright`):**
  - Contrast `>= 4.5:1` body text, `>= 3:1` large text & UI controls (`>= 7:1` on TV board).
  - Every status conveyed by **text + icon**, never color alone.
  - Full keyboard navigation: visible `2px` focus ring, `Tab` order matches DOM, `Escape` closes modals with focus return.
  - Screen reader announcements: `aria-live="assertive"` on `/track/:publicToken` and TV board when token becomes `called`; `aria-live="polite"` on position changes.
  - Semantic landmarks (`<header>`, `<nav>`, `<main>`, `<table>` with `<th scope>`), labeled `<label htmlFor>` inputs, `aria-invalid` + `aria-describedby` error text.
  - Minimum touch target `44x44px` on mobile/tablet controls (`Call Next`, `Start`, `Complete`, slot buttons).
  - Respect `@media (prefers-reduced-motion: reduce)` on call flash and transitions.
