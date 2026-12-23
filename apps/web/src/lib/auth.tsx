import type { AuthResponse, AuthUser, MembershipSummary, Role } from '@queueos/contracts';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { configureApiAuth, queueApi } from './api.js';

interface AuthContextValue {
  user: AuthUser | null;
  memberships: MembershipSummary[];
  activeMembership: MembershipSummary | null;
  activeRole: Role | null;
  accessToken: string | null;
  isBootstrapping: boolean;
  platformInspectedOrgId: string | null;
  setPlatformInspectedOrgId: (orgId: string | null) => void;
  setActiveMembershipId: (id: string) => void;
  refreshSession: () => Promise<string | null>;
  login: (email: string, password: string) => Promise<AuthResponse>;
  register: (input: {
    email: string;
    password: string;
    fullName: string;
    organisationSlug?: string;
  }) => Promise<AuthResponse>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [memberships, setMemberships] = useState<MembershipSummary[]>([]);
  const [activeMembershipId, setActiveMembershipId] = useState<string | null>(null);
  const [platformInspectedOrgId, setPlatformInspectedOrgId] = useState<string | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [isBootstrapping, setIsBootstrapping] = useState(true);

  const tokenRef = useRef<string | null>(null);
  const activeOrgIdRef = useRef<string | null>(null);
  const refreshInFlightRef = useRef<Promise<string | null> | null>(null);

  const applyAuthSession = useCallback((res: AuthResponse) => {
    tokenRef.current = res.accessToken;
    setAccessToken(res.accessToken);
    setUser(res.user);
    setMemberships(res.memberships);
    setActiveMembershipId((prev) => {
      const nextId =
        prev && res.memberships.some((m) => m.id === prev && m.status === 'active')
          ? prev
          : (res.memberships.find((m) => m.status === 'active')?.id ?? null);
      if (!res.user.isPlatformAdmin) {
        const activeM = res.memberships.find((m) => m.id === nextId);
        activeOrgIdRef.current = activeM?.organisationId ?? null;
      }
      return nextId;
    });
  }, []);

  const clearAuthSession = useCallback(() => {
    tokenRef.current = null;
    activeOrgIdRef.current = null;
    setAccessToken(null);
    setUser(null);
    setMemberships([]);
    setActiveMembershipId(null);
    setPlatformInspectedOrgId(null);
  }, []);

  const refreshSession = useCallback(async (): Promise<string | null> => {
    if (refreshInFlightRef.current) {
      return refreshInFlightRef.current;
    }

    const promise = (async () => {
      try {
        const res = await queueApi.refresh();
        applyAuthSession(res);
        return res.accessToken;
      } catch {
        clearAuthSession();
        return null;
      } finally {
        refreshInFlightRef.current = null;
      }
    })();

    refreshInFlightRef.current = promise;
    return promise;
  }, [applyAuthSession, clearAuthSession]);

  useEffect(() => {
    configureApiAuth(
      () => tokenRef.current,
      refreshSession,
      () => activeOrgIdRef.current,
    );
  }, [refreshSession]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await queueApi.refresh();
        if (active) applyAuthSession(res);
      } catch {
        if (active) clearAuthSession();
      } finally {
        if (active) setIsBootstrapping(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [applyAuthSession, clearAuthSession]);

  const login = useCallback(
    async (email: string, password: string) => {
      const res = await queueApi.login({ email, password });
      applyAuthSession(res);
      return res;
    },
    [applyAuthSession],
  );

  const register = useCallback(
    async (input: {
      email: string;
      password: string;
      fullName: string;
      organisationSlug?: string;
    }) => {
      const res = await queueApi.register(input);
      applyAuthSession(res);
      return res;
    },
    [applyAuthSession],
  );

  const logout = useCallback(async () => {
    try {
      await queueApi.logout();
    } finally {
      clearAuthSession();
    }
  }, [clearAuthSession]);

  const activeMembership = useMemo(() => {
    if (!memberships.length) return null;
    return (
      memberships.find((m) => m.id === activeMembershipId && m.status === 'active') ??
      memberships.find((m) => m.status === 'active') ??
      null
    );
  }, [memberships, activeMembershipId]);

  useEffect(() => {
    activeOrgIdRef.current = user?.isPlatformAdmin
      ? platformInspectedOrgId
      : (activeMembership?.organisationId ?? null);
  }, [user?.isPlatformAdmin, platformInspectedOrgId, activeMembership?.organisationId]);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      memberships,
      activeMembership,
      activeRole: activeMembership?.role ?? null,
      accessToken,
      isBootstrapping,
      platformInspectedOrgId,
      setPlatformInspectedOrgId,
      setActiveMembershipId,
      refreshSession,
      login,
      register,
      logout,
    }),
    [
      user,
      memberships,
      activeMembership,
      accessToken,
      isBootstrapping,
      platformInspectedOrgId,
      refreshSession,
      login,
      register,
      logout,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
