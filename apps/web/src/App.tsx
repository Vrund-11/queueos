import { lazy, Suspense } from 'react';
import { Link, Route, Routes } from 'react-router-dom';
import { AuthProvider } from './lib/auth.js';

const LandingPage = lazy(() => import('./pages/LandingPage.js'));
const LoginPage = lazy(() =>
  import('./pages/AuthPages.js').then((m) => ({ default: m.LoginPage })),
);
const RegisterPage = lazy(() =>
  import('./pages/AuthPages.js').then((m) => ({ default: m.RegisterPage })),
);
const AcceptInvitationPage = lazy(() =>
  import('./pages/AuthPages.js').then((m) => ({ default: m.AcceptInvitationPage })),
);
const BookPage = lazy(() => import('./pages/BookPage.js'));
const JoinQueuePage = lazy(() => import('./pages/JoinQueuePage.js'));
const TrackTokenPage = lazy(() => import('./pages/TrackTokenPage.js'));
const DisplayBoardPage = lazy(() => import('./pages/DisplayBoardPage.js'));
const ManageAppointmentPage = lazy(() => import('./pages/ManageAppointmentPage.js'));
const CustomerPortalPage = lazy(() => import('./pages/CustomerPortalPage.js'));
const ReceptionPage = lazy(() => import('./pages/ReceptionPage.js'));
const CounterConsolePage = lazy(() => import('./pages/CounterConsolePage.js'));
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage.js'));
const AdminConsolePage = lazy(() => import('./pages/AdminConsolePage.js'));
const NotificationsPage = lazy(() => import('./pages/NotificationsPage.js'));

function RouteLoadingFallback() {
  return (
    <div
      role="status"
      aria-busy="true"
      className="flex min-h-screen items-center justify-center bg-[#F0F9FF] text-[#0F172A]"
    >
      <div className="rounded-xl border border-[#E0F0F8] bg-white px-6 py-4 font-heading text-sm font-semibold shadow-xs">
        Loading QueueOS view...
      </div>
    </div>
  );
}

function NotFoundPage() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-[#F0F9FF] p-6 text-center text-[#0F172A]">
      <h1 className="font-heading text-3xl font-bold">404 — Page Not Found</h1>
      <p className="mt-2 text-sm text-[#475569]">
        The requested QueueOS route does not exist.
      </p>
      <Link
        to="/"
        className="mt-6 inline-flex min-h-11 items-center rounded-lg bg-[#059669] px-5 py-2 text-sm font-semibold text-black"
      >
        Return Home
      </Link>
    </main>
  );
}

export function App() {
  return (
    <AuthProvider>
      <Suspense fallback={<RouteLoadingFallback />}>
        <Routes>
          <Route path="/" element={<LandingPage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/invitations/accept" element={<AcceptInvitationPage />} />

          {/* Booking & Walk-In */}
          <Route path="/book" element={<BookPage />} />
          <Route path="/book/:branchId" element={<BookPage />} />
          <Route path="/join" element={<JoinQueuePage />} />
          <Route path="/join/:branchId" element={<JoinQueuePage />} />

          {/* Public Zero-PII Tracker & Waiting-Room TV Display */}
          <Route path="/track" element={<TrackTokenPage />} />
          <Route path="/track/:publicToken" element={<TrackTokenPage />} />
          <Route path="/status/:publicToken" element={<TrackTokenPage />} />
          <Route path="/display" element={<DisplayBoardPage />} />
          <Route path="/display/:branchId" element={<DisplayBoardPage />} />

          {/* Customer Portal & Public Appointment Self-Service */}
          <Route path="/manage/:manageToken" element={<ManageAppointmentPage />} />
          <Route path="/me/appointments" element={<CustomerPortalPage tab="appointments" />} />
          <Route path="/me/tokens" element={<CustomerPortalPage tab="tokens" />} />
          <Route path="/me/notifications" element={<NotificationsPage />} />
          <Route path="/notifications" element={<NotificationsPage />} />

          {/* Reception Desk */}
          <Route path="/reception" element={<ReceptionPage />} />
          <Route path="/reception/:branchId" element={<ReceptionPage />} />
          <Route path="/reception/:branchId/walk-in" element={<ReceptionPage />} />
          <Route path="/reception/:branchId/check-in" element={<ReceptionPage />} />

          {/* Agent Counter Console */}
          <Route path="/desk" element={<CounterConsolePage />} />
          <Route path="/agent" element={<CounterConsolePage />} />
          <Route path="/counter" element={<CounterConsolePage />} />
          <Route path="/counter/:counterId" element={<CounterConsolePage />} />
          <Route path="/staff/counter/:counterId" element={<CounterConsolePage />} />

          {/* Analytics */}
          <Route path="/analytics" element={<AnalyticsPage />} />
          <Route path="/org/analytics" element={<AnalyticsPage />} />
          <Route path="/manage/:branchId/analytics" element={<AnalyticsPage />} />

          {/* Manager / Organisation / Platform Admin */}
          <Route path="/admin" element={<AdminConsolePage initialTab="branches" />} />
          <Route path="/admin/branches" element={<AdminConsolePage initialTab="branches" />} />
          <Route path="/admin/services" element={<AdminConsolePage initialTab="services" />} />
          <Route path="/admin/counters" element={<AdminConsolePage initialTab="counters" />} />
          <Route path="/admin/schedule" element={<AdminConsolePage initialTab="schedule" />} />
          <Route path="/admin/policies" element={<AdminConsolePage initialTab="policies" />} />
          <Route path="/admin/members" element={<AdminConsolePage initialTab="members" />} />
          <Route path="/admin/notifications" element={<NotificationsPage />} />
          <Route path="/manage/:branchId/counters" element={<AdminConsolePage initialTab="counters" />} />
          <Route path="/manage/:branchId/schedule" element={<AdminConsolePage initialTab="schedule" />} />
          <Route path="/manage/:branchId/policies" element={<AdminConsolePage initialTab="policies" />} />
          <Route path="/org/branches" element={<AdminConsolePage initialTab="branches" />} />
          <Route path="/org/services" element={<AdminConsolePage initialTab="services" />} />
          <Route path="/org/members" element={<AdminConsolePage initialTab="members" />} />
          <Route path="/platform/organisations" element={<AdminConsolePage initialTab="platform" />} />
          <Route path="/platform/dlq" element={<AdminConsolePage initialTab="platform" />} />
          <Route path="/platform/health" element={<AdminConsolePage initialTab="platform" />} />

          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </Suspense>
    </AuthProvider>
  );
}
