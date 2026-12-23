import { ChevronDown, ChevronUp, KeyRound, Shield, UserPlus } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ErrorAlert } from '../components/ui.js';
import { queueApi } from '../lib/api.js';
import { useAuth } from '../lib/auth.js';
import { resolveHomeRouteForMemberships } from '../lib/navigation.js';

interface DemoAccount {
  label: string;
  role: string;
  email: string;
  password: string;
}

const DEV_DEMO_ACCOUNTS: readonly DemoAccount[] = [
  {
    label: 'Org Admin',
    role: 'org_admin · Sunrise Demo',
    email: 'admin@sunrise-demo.queueos.local',
    password: 'QueueDev123!',
  },
  {
    label: 'Branch Manager',
    role: 'branch_manager · North Clinic',
    email: 'manager@sunrise-demo.queueos.local',
    password: 'QueueDev123!',
  },
  {
    label: 'Counter Agent 1',
    role: 'service_agent · North Clinic',
    email: 'agent1@sunrise-demo.queueos.local',
    password: 'QueueDev123!',
  },
  {
    label: 'Receptionist',
    role: 'receptionist · North Clinic',
    email: 'reception@sunrise-demo.queueos.local',
    password: 'QueueDev123!',
  },
  {
    label: 'Demo Customer',
    role: 'customer · Sunrise Demo',
    email: 'customer@sunrise-demo.queueos.local',
    password: 'QueueDev123!',
  },
  {
    label: 'Platform Admin',
    role: 'platform_admin · Global',
    email: 'platform@queueos.example',
    password: 'QueueDev123!',
  },
];

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const redirectParam = searchParams.get('redirect');

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const [demoOpen, setDemoOpen] = useState(false);

  const runLogin = async (targetEmail: string, targetPassword: string) => {
    setError(null);
    setSubmitting(true);
    try {
      const authRes = await login(targetEmail, targetPassword);
      const nextRoute =
        redirectParam && redirectParam.startsWith('/')
          ? redirectParam
          : resolveHomeRouteForMemberships(authRes.memberships, authRes.user.isPlatformAdmin);
      navigate(nextRoute, { replace: true });
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await runLogin(email, password);
  };

  return (
    <div className="grid min-h-screen bg-[#F0F9FF] lg:grid-cols-12">
      <aside className="flex flex-col justify-between bg-[#0F172A] p-8 text-white lg:col-span-5 lg:p-12">
        <div>
          <Link to="/" className="font-heading text-xl font-bold tracking-tight text-white">
            QueueOS
          </Link>
          <h1 className="mt-10 font-heading text-3xl font-bold leading-tight text-white">
            Role-scoped staff &amp; customer access
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-slate-300">
            Access reception walk-in desks, counter dispatch decks, branch analytics, or manage
            your upcoming appointments.
          </p>
        </div>

        <div className="mt-10 rounded-xl border border-slate-700 bg-slate-900/80 p-4 text-xs text-slate-300">
          <div className="flex items-center gap-2 font-heading font-semibold text-[#38BDF8]">
            <Shield className="h-4 w-4" aria-hidden="true" />
            <span>Session Security</span>
          </div>
          <p className="mt-1.5 leading-relaxed">
            Short-lived access tokens stay in memory; refresh rotation uses HTTP-only cookies with
            reuse detection.
          </p>
        </div>
      </aside>

      <main className="flex items-center justify-center p-6 sm:p-10 lg:col-span-7">
        <div className="w-full max-w-md rounded-2xl border border-[#E0F0F8] bg-white p-6 shadow-md sm:p-8">
          <div className="flex items-center justify-between">
            <h2 className="font-heading text-2xl font-bold text-[#0F172A]">Sign in</h2>
            <Link
              to="/register"
              className="text-sm font-semibold text-[#0369A1] hover:underline"
            >
              Create account
            </Link>
          </div>

          {error !== null && <ErrorAlert error={error} className="mt-4" />}

          <form onSubmit={(e) => void handleSubmit(e)} className="mt-6 space-y-4">
            <div>
              <label htmlFor="login-email" className="block text-sm font-semibold text-[#0F172A]">
                Email address
              </label>
              <input
                id="login-email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 text-sm text-[#0F172A]"
              />
            </div>

            <div>
              <label
                htmlFor="login-password"
                className="block text-sm font-semibold text-[#0F172A]"
              >
                Password
              </label>
              <input
                id="login-password"
                type="password"
                required
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 text-sm text-[#0F172A]"
              />
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-[#059669] px-4 py-2.5 text-sm font-semibold text-black transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              <KeyRound className="h-4 w-4" aria-hidden="true" />
              <span>{submitting ? 'Signing in...' : 'Sign in'}</span>
            </button>
          </form>

          {import.meta.env.DEV && (
            <div className="mt-6 rounded-xl border border-[#E0F0F8] bg-[#EFF7FB]">
              <button
                type="button"
                aria-expanded={demoOpen}
                onClick={() => setDemoOpen((o) => !o)}
                className="flex min-h-11 w-full items-center justify-between px-4 py-2.5 text-left text-xs font-semibold text-[#0F172A]"
              >
                <span className="font-heading">Local Demo Accounts (Dev Only)</span>
                {demoOpen ? (
                  <ChevronUp className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-4 w-4" aria-hidden="true" />
                )}
              </button>

              {demoOpen && (
                <div className="border-t border-[#E0F0F8] p-3 space-y-2">
                  <p className="text-[11px] text-[#475569]">
                    Seeded password: <code className="font-heading font-semibold">QueueDev123!</code>
                  </p>
                  <div className="grid gap-1.5">
                    {DEV_DEMO_ACCOUNTS.map((acct) => (
                      <button
                        key={acct.email}
                        type="button"
                        disabled={submitting}
                        onClick={() => {
                          setEmail(acct.email);
                          setPassword(acct.password);
                          void runLogin(acct.email, acct.password);
                        }}
                        className="flex min-h-10 items-center justify-between rounded-lg border border-[#E0F0F8] bg-white px-3 py-1.5 text-left text-xs transition-colors hover:border-[#0284C7] hover:bg-[#F0F9FF]"
                      >
                        <div>
                          <div className="font-semibold text-[#0F172A]">{acct.label}</div>
                          <div className="font-heading text-[11px] text-[#475569]">
                            {acct.email}
                          </div>
                        </div>
                        <span className="font-heading text-[10px] font-semibold text-[#0369A1]">
                          {acct.role}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

export function RegisterPage() {
  const { register } = useAuth();
  const navigate = useNavigate();

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [organisationSlug, setOrganisationSlug] = useState('sunrise-demo');
  const [error, setError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const authRes = await register({
        fullName,
        email,
        password,
        organisationSlug: organisationSlug.trim() || undefined,
      });
      navigate(
        resolveHomeRouteForMemberships(authRes.memberships, authRes.user.isPlatformAdmin),
        { replace: true },
      );
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="grid min-h-screen bg-[#F0F9FF] lg:grid-cols-12">
      <aside className="flex flex-col justify-between bg-[#0F172A] p-8 text-white lg:col-span-5 lg:p-12">
        <div>
          <Link to="/" className="font-heading text-xl font-bold tracking-tight text-white">
            QueueOS
          </Link>
          <h1 className="mt-10 font-heading text-3xl font-bold leading-tight text-white">
            Create your visitor account
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-slate-300">
            Track upcoming appointments, self-check-in within your window, and receive real-time
            queue notifications.
          </p>
        </div>
        <Link to="/book" className="text-sm font-semibold text-[#38BDF8] hover:underline">
          Or book without registering →
        </Link>
      </aside>

      <main className="flex items-center justify-center p-6 sm:p-10 lg:col-span-7">
        <div className="w-full max-w-md rounded-2xl border border-[#E0F0F8] bg-white p-6 shadow-md sm:p-8">
          <div className="flex items-center justify-between">
            <h2 className="font-heading text-2xl font-bold text-[#0F172A]">Register</h2>
            <Link to="/login" className="text-sm font-semibold text-[#0369A1] hover:underline">
              Sign in instead
            </Link>
          </div>

          {error !== null && <ErrorAlert error={error} className="mt-4" />}

          <form onSubmit={(e) => void handleSubmit(e)} className="mt-6 space-y-4">
            <div>
              <label htmlFor="reg-name" className="block text-sm font-semibold text-[#0F172A]">
                Full name
              </label>
              <input
                id="reg-name"
                type="text"
                required
                minLength={2}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Asha Demo"
                className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 text-sm text-[#0F172A]"
              />
            </div>

            <div>
              <label htmlFor="reg-email" className="block text-sm font-semibold text-[#0F172A]">
                Email address
              </label>
              <input
                id="reg-email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="asha.demo@example.test"
                className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 text-sm text-[#0F172A]"
              />
            </div>

            <div>
              <label
                htmlFor="reg-password"
                className="block text-sm font-semibold text-[#0F172A]"
              >
                Password (min 8 characters)
              </label>
              <input
                id="reg-password"
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 text-sm text-[#0F172A]"
              />
            </div>

            <div>
              <label htmlFor="reg-org" className="block text-sm font-semibold text-[#0F172A]">
                Organisation slug (optional)
              </label>
              <input
                id="reg-org"
                type="text"
                value={organisationSlug}
                onChange={(e) => setOrganisationSlug(e.target.value)}
                placeholder="sunrise-demo"
                className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] bg-white px-3.5 py-2 font-heading text-sm text-[#0F172A]"
              />
            </div>

            <button
              type="submit"
              disabled={submitting}
              className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-[#059669] px-4 py-2.5 text-sm font-semibold text-black transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              <UserPlus className="h-4 w-4" aria-hidden="true" />
              <span>{submitting ? 'Creating account...' : 'Create account'}</span>
            </button>
          </form>
        </div>
      </main>
    </div>
  );
}

export function AcceptInvitationPage() {
  const [searchParams] = useSearchParams();
  const { user, refreshSession } = useAuth();
  const navigate = useNavigate();

  const [token, setToken] = useState(() => searchParams.get('token') ?? '');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const [accepted, setAccepted] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await queueApi.acceptInvitation({
        token: token.trim(),
        ...(user ? {} : { fullName: fullName.trim() || undefined, password: password || undefined }),
      });
      await refreshSession();
      setAccepted(true);
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-[#F0F9FF] p-6">
      <div className="w-full max-w-md rounded-2xl border border-[#E0F0F8] bg-white p-6 shadow-md sm:p-8">
        <h1 className="font-heading text-2xl font-bold text-[#0F172A]">Accept Staff Invitation</h1>
        <p className="mt-1.5 text-sm text-[#475569]">
          {user
            ? `Signed in as ${user.email}. Confirm to accept your organisation role.`
            : 'Provide your invitation token (and name/password if creating a new account).'}
        </p>

        {error !== null && <ErrorAlert error={error} className="mt-4" />}

        {accepted ? (
          <div className="mt-6 space-y-4">
            <div className="rounded-xl border border-[#059669]/40 bg-[#ECFDF5] p-4 text-sm font-semibold text-[#064E3B]">
              Invitation accepted. Your workspace access is active.
            </div>
            <button
              type="button"
              onClick={() => navigate(user ? '/' : `/login?redirect=${encodeURIComponent('/invitations/accept')}`)}
              className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black"
            >
              {user ? 'Go to Workspace' : 'Continue to Sign In'}
            </button>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="mt-5 space-y-4">
            {!user && (
              <div className="rounded-lg border border-[#E0F0F8] bg-[#EFF7FB] p-3 text-xs text-[#475569]">
                Already have an account?{' '}
                <Link
                  to={`/login?redirect=${encodeURIComponent(`/invitations/accept?token=${token}`)}`}
                  className="font-semibold text-[#0369A1] underline"
                >
                  Sign in with your existing account
                </Link>{' '}
                to accept this invitation without creating a duplicate password.
              </div>
            )}
            <div>
              <label htmlFor="inv-token" className="block text-sm font-semibold text-[#0F172A]">
                Invitation Token
              </label>
              <input
                id="inv-token"
                type="text"
                required
                value={token}
                onChange={(e) => setToken(e.target.value)}
                className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3.5 py-2 font-heading text-xs text-[#0F172A]"
              />
            </div>

            {!user && (
              <>
                <div>
                  <label htmlFor="inv-name" className="block text-sm font-semibold text-[#0F172A]">
                    Full Name (new accounts)
                  </label>
                  <input
                    id="inv-name"
                    type="text"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3.5 py-2 text-sm text-[#0F172A]"
                  />
                </div>
                <div>
                  <label htmlFor="inv-pass" className="block text-sm font-semibold text-[#0F172A]">
                    Password (new accounts, min 8 chars)
                  </label>
                  <input
                    id="inv-pass"
                    type="password"
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="mt-1.5 min-h-11 w-full rounded-lg border border-[#CBD5E1] px-3.5 py-2 text-sm text-[#0F172A]"
                  />
                </div>
              </>
            )}

            <button
              type="submit"
              disabled={submitting || !token.trim()}
              className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-[#059669] px-4 py-2 text-sm font-semibold text-black hover:opacity-90 disabled:opacity-50"
            >
              {submitting ? 'Accepting...' : 'Accept Invitation'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
