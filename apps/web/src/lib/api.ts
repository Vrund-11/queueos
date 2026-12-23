import type {
  AppointmentStatus,
  AuthResponse,
  CounterStatus,
  DstAmbiguousPolicy,
  ErrorEnvelope,
  MeResponse,
  MembershipSummary,
  NotificationChannel,
  NotificationStatus,
  OrderingMode,
  PublicTokenStatus,
  Role,
  TokenSource,
  TokenStatus,
} from '@queueos/contracts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;
  readonly requestId: string | null;

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
    requestId: string | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.requestId = requestId;
  }
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  idempotencyKey?: string;
  accessToken?: string | null;
  skipAuthRetry?: boolean;
  skipTenantHeader?: boolean;
  signal?: AbortSignal;
}

type TokenProvider = () => string | null;
type RefreshHandler = () => Promise<string | null>;
type OrgIdProvider = () => string | null;

let getAccessTokenRef: TokenProvider = () => null;
let refreshTokenRef: RefreshHandler = async () => null;
let getActiveOrgIdRef: OrgIdProvider = () => null;

export function configureApiAuth(
  getAccessToken: TokenProvider,
  refreshToken: RefreshHandler,
  getActiveOrgId?: OrgIdProvider,
): void {
  getAccessTokenRef = getAccessToken;
  refreshTokenRef = refreshToken;
  if (getActiveOrgId) {
    getActiveOrgIdRef = getActiveOrgId;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function unwrapEntity<T>(payload: unknown, key: string): T {
  if (isRecord(payload) && key in payload && payload[key] !== undefined) {
    return payload[key] as T;
  }
  return payload as T;
}

export function unwrapList<T>(payload: unknown, keys: readonly string[] = []): T[] {
  if (Array.isArray(payload)) {
    return payload as T[];
  }
  if (isRecord(payload)) {
    if (Array.isArray(payload.data)) {
      return payload.data as T[];
    }
    if (Array.isArray(payload.items)) {
      return payload.items as T[];
    }
    for (const key of keys) {
      const candidate = payload[key];
      if (Array.isArray(candidate)) {
        return candidate as T[];
      }
    }
  }
  return [];
}

async function parseErrorResponse(res: Response): Promise<ApiError> {
  const headerReqId = res.headers.get('x-request-id');
  try {
    const json: unknown = await res.json();
    if (isRecord(json) && isRecord(json.error)) {
      const err = json.error as ErrorEnvelope['error'];
      return new ApiError(
        res.status,
        typeof err.code === 'string' ? err.code : `HTTP_${res.status}`,
        typeof err.message === 'string' ? err.message : res.statusText || 'Request failed',
        isRecord(err.details) ? err.details : {},
        typeof err.requestId === 'string' ? err.requestId : headerReqId,
      );
    }
  } catch {
    // Non-JSON error response
  }
  return new ApiError(
    res.status,
    `HTTP_${res.status}`,
    res.statusText || 'Request failed',
    {},
    headerReqId,
  );
}

export async function apiFetch<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const {
    method = 'GET',
    body,
    idempotencyKey,
    accessToken,
    skipAuthRetry = false,
    skipTenantHeader = false,
    signal,
  } = options;

  const token = accessToken !== undefined ? accessToken : getAccessTokenRef();
  const activeOrgId = getActiveOrgIdRef();
  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (activeOrgId && !skipTenantHeader && !path.startsWith('/api/v1/public/')) {
    headers['X-Tenant-Org-Id'] = activeOrgId;
  }
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }

  const res = await fetch(path, {
    method,
    headers,
    credentials: 'include',
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });

  if (res.status === 401 && !skipAuthRetry && path !== '/api/v1/auth/refresh') {
    const nextToken = await refreshTokenRef();
    if (nextToken) {
      return apiFetch<T>(path, {
        ...options,
        accessToken: nextToken,
        skipAuthRetry: true,
      });
    }
  }

  if (!res.ok) {
    throw await parseErrorResponse(res);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  if (!text) {
    return undefined as T;
  }
  return JSON.parse(text) as T;
}

// ---------- Domain DTOs ----------

export interface PublicBranch {
  id: string;
  organisationId?: string;
  slug: string;
  name: string;
  timezone: string;
  address: string | null;
  status?: string;
  organisationName?: string;
  organisationSlug?: string;
  activeServiceCount?: number;
}

export interface PublicService {
  id: string;
  name: string;
  code: string;
  tokenPrefix: string;
  slotDurationMinutes: number;
  averageDurationMinutes: number;
  slotCapacity: number;
  capacityPerDay?: number | null;
  active?: boolean;
}

export interface AvailabilitySlot {
  slotStartUtc: string;
  slotEndUtc: string;
  slotStartLocal: string;
  utcOffset: string;
  dstAdjusted: boolean;
  capacity: number;
  remaining: number;
  available: boolean;
}

export interface CreateAppointmentResponse {
  appointmentId: string;
  status: AppointmentStatus;
  confirmationCode: string;
  branchTimezone: string;
  businessDate: string;
  slotStartUtc: string;
  slotEndUtc: string;
  slotUtcOffset: string;
  manageUrl: string;
}

export interface AppointmentSummaryItem {
  id: string;
  branchId: string;
  branchName?: string;
  branchTimezone?: string;
  serviceId: string;
  serviceName?: string;
  slotStartUtc: string;
  slotEndUtc: string;
  slotUtcOffset: string;
  businessDate: string;
  status: AppointmentStatus;
  confirmationCode: string;
  queueSessionId?: string | null;
}

export interface PublicAppointmentSummary {
  branchId: string;
  branchName: string;
  branchTimezone: string;
  serviceId: string;
  serviceName: string;
  slotStartUtc: string;
  slotEndUtc: string;
  slotUtcOffset: string;
  businessDate: string;
  status: AppointmentStatus;
}

export interface WalkInResponse {
  tokenId: string;
  queueSessionId: string;
  displayCode: string;
  tokenNumber: number;
  status: TokenStatus;
  positionAhead: number;
  estimatedWaitMinutes: number | null;
  isEstimate: true;
  estimateReason: 'configured_average' | 'rolling_average' | 'no_active_counters';
  publicTrackingUrl: string;
  publicStatusExpiresAt: string;
}

export interface DisplayBoardItem {
  displayCode: string;
  counterName: string;
  serviceName: string;
}

export interface DisplayBoardServiceSummary {
  serviceId: string;
  serviceName: string;
  waitingCount: number;
  activeCounters: number;
  estimatedWaitMinutes: number | null;
  isEstimate: true;
  upNext?: string[];
}

export interface DisplayBoardPayload {
  branchId: string;
  branchName: string;
  updatedAt: string;
  nowServing: DisplayBoardItem[];
  nowCalling: DisplayBoardItem[];
  services: DisplayBoardServiceSummary[];
  queueSessionIds?: string[];
}

export interface TodayQueueSessionSummary {
  queueSessionId: string;
  serviceId: string;
  serviceName: string;
  serviceCode: string;
  businessDate: string;
  status: string;
  waitingCount: number;
  calledCount: number;
  servingCount: number;
  openCounters: number;
  estimatedWaitMinutes: number | null;
  estimateReason?: 'configured_average' | 'rolling_average' | 'no_active_counters';
}

export interface QueueTokenItem {
  id: string;
  displayCode: string;
  serviceId: string;
  serviceName?: string;
  serviceCode?: string;
  queueSessionId: string;
  source: TokenSource;
  status: TokenStatus;
  priority: number;
  priorityReason?: string;
  requeueCount?: number;
  counterId?: string | null;
  counterName?: string | null;
  calledAt?: string | null;
  servingAt?: string | null;
  createdAt?: string;
  confirmationCode?: string | null;
  customerName?: string | null;
  publicTrackingUrl?: string | null;
  selectionExplanation?: SelectionExplanation | null;
  version?: number;
}

export interface TodayBookedAppointmentItem {
  id: string;
  confirmationCode: string;
  serviceId: string;
  serviceName: string;
  serviceCode: string;
  slotStartUtc: string;
  slotEndUtc: string;
  slotUtcOffset: string;
  status: AppointmentStatus;
  customerName: string;
}

export interface TodayQueuesResponse {
  branchId: string;
  businessDate?: string;
  counters?: CounterRecord[];
  sessions: TodayQueueSessionSummary[];
  tokens: QueueTokenItem[];
  appointments?: TodayBookedAppointmentItem[];
}

export interface MyTokenItem {
  id: string;
  queueSessionId: string;
  displayCode: string;
  source: TokenSource;
  status: TokenStatus;
  branchId: string;
  branchName: string;
  branchTimezone: string;
  serviceId: string;
  serviceName: string;
  counterName: string | null;
  positionAhead: number;
  activeCounters: number;
  estimatedWaitMinutes: number | null;
  estimateReason: 'configured_average' | 'rolling_average' | 'no_active_counters';
  createdAt: string;
  updatedAt: string;
}

export interface TokenEventRecord {
  id: string;
  eventType: string;
  actorId?: string | null;
  actorRole: string | null;
  counterId: string | null;
  fromStatus: string | null;
  toStatus: string;
  reason: string | null;
  metadata?: Record<string, unknown>;
  sequence: number;
  createdAt: string;
}

export interface BranchAuditEventRecord extends TokenEventRecord {
  queueSessionId: string;
  tokenId: string;
}

export interface SlotBucketRecord {
  id: string;
  branchId: string;
  serviceId: string;
  slotStartUtc: string;
  slotEndUtc: string;
  capacity: number;
  bookedCount: number;
}

export interface PlatformMetricsPayload {
  status: 'ok';
  uptimeSeconds: number;
  sseConnections: number;
  outbox: { pending: number; failed: number };
  memory: { rssBytes: number; heapUsedBytes: number };
}

export interface SelectionExplanation {
  tokenId: string;
  reason: string;
  ruleVersion: number;
  factors: {
    orderingMode: OrderingMode;
    basePriority: number;
    appointmentBoost: number;
    accessibilityBoost: number;
    staffOverrideBoost: number;
    computedPriority: number;
    preferredCounterMatched: boolean;
    waitingSeconds: number;
    tieBreaker: string;
  };
}

export interface CallNextResponse {
  token: {
    id: string;
    displayCode: string;
    serviceCode: string;
    source: TokenSource;
    status: TokenStatus;
    counterId: string;
    counterName: string;
    calledAt: string;
    version: number;
  } | null;
  reason?: string;
  selection?: SelectionExplanation;
}

export interface CounterRecord {
  id: string;
  branchId: string;
  name: string;
  counterNumber: number;
  status: CounterStatus;
  active: boolean;
  assignedUserId?: string | null;
  activeTokenId?: string | null;
  activeToken?: QueueTokenItem | null;
  serviceIds?: string[];
  services?: Array<{ id: string; name: string; code: string }>;
  noShowGraceSeconds?: number;
  allowRequeueOnNotReady?: boolean;
  maxRequeueCount?: number;
}

export interface OperatingHourEntry {
  weekday: number;
  isClosed: boolean;
  opensAt: string | null;
  closesAt: string | null;
  breakPeriods: Array<{ start: string; end: string }>;
}

export interface HolidayRecord {
  id: string;
  branchId: string | null;
  holidayDate: string;
  name: string;
  isFullDay: boolean;
  closedFrom: string | null;
  closedUntil: string | null;
}

export interface QueuePolicyRecord {
  id: string;
  branchId: string;
  serviceId: string | null;
  ruleVersion: number;
  orderingMode: OrderingMode;
  appointmentPriorityBoost: number;
  accessibilityPriorityBoost: number;
  maxQueueCapacity: number | null;
  allowPublicWalkIn: boolean;
  allowRequeueOnNotReady: boolean;
  maxRequeueCount: number;
  noShowGraceSeconds: number;
  checkinEarlyMinutes: number;
  checkinLateGraceMinutes: number;
  cancelCutoffMinutes: number;
  rescheduleCutoffMinutes: number;
  dstAmbiguousPolicy: DstAmbiguousPolicy;
  transferPolicyJson: {
    allowCrossService: boolean;
    preservePriority: boolean;
  };
  slaTargetWaitMinutes: number;
}

export interface WaitTimeAnalytics {
  branchId: string;
  from: string;
  to: string;
  averageWaitMinutes: number | null;
  averageServiceMinutes: number | null;
  slaComplianceRate: number | null;
  totalServed: number;
  hourly: Array<{
    hour: string;
    waitingCount: number;
    completedCount: number;
  }>;
}

export interface NoShowAnalytics {
  branchId: string;
  from: string;
  to: string;
  totalAppointments: number;
  noShowCount: number;
  noShowRate: number | null;
  appointmentUtilisationRate: number | null;
  counterThroughput: Array<{
    counterId: string;
    counterName: string;
    servedCount: number;
  }>;
}

export interface NotificationItem {
  id: string;
  channel: NotificationChannel;
  templateKey: string;
  subject: string;
  body: string;
  status: NotificationStatus;
  sentAt: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface OrgMemberRecord {
  id: string;
  userId?: string;
  email?: string;
  fullName?: string;
  organisationId: string;
  branchId: string | null;
  branchName?: string | null;
  role: Role;
  status: 'active' | 'revoked';
}

export interface InvitationRecord {
  id: string;
  organisationId: string;
  branchId: string | null;
  branchName?: string | null;
  email: string;
  role: Role;
  expiresAt: string;
  createdAt: string;
}

export interface CreateMembershipOrInviteResponse {
  invitation?: InvitationRecord;
  invitationToken?: string;
  acceptUrl?: string;
  membership?: OrgMemberRecord;
}

export interface DlqJobRecord {
  id: string;
  queue: string;
  jobId: string;
  name?: string;
  attempts: number;
  lastError: string;
  failedAt: string;
  payload?: unknown;
}

export interface PlatformOrganisationRecord {
  id: string;
  name: string;
  slug: string;
  timezone: string;
  status: 'active' | 'suspended' | 'archived';
  branchCount?: number;
  counterCount?: number;
}

// ---------- Endpoint Helpers ----------

export const queueApi = {
  // Auth
  login(body: { email: string; password: string }) {
    return apiFetch<AuthResponse>('/api/v1/auth/login', {
      method: 'POST',
      body,
      skipAuthRetry: true,
    });
  },
  register(body: {
    email: string;
    password: string;
    fullName: string;
    organisationSlug?: string;
  }) {
    return apiFetch<AuthResponse>('/api/v1/auth/register', {
      method: 'POST',
      body,
      skipAuthRetry: true,
    });
  },
  refresh() {
    return apiFetch<AuthResponse>('/api/v1/auth/refresh', {
      method: 'POST',
      skipAuthRetry: true,
    });
  },
  logout() {
    return apiFetch<{ ok: boolean }>('/api/v1/auth/logout', {
      method: 'POST',
      skipAuthRetry: true,
    });
  },
  me(accessToken?: string) {
    return apiFetch<MeResponse>('/api/v1/auth/me', { accessToken });
  },
  acceptInvitation(body: { token: string; fullName?: string; password?: string }) {
    return apiFetch<Record<string, unknown>>('/api/v1/auth/invitations/accept', {
      method: 'POST',
      body,
    });
  },

  // Public
  async listPublicBranches(): Promise<PublicBranch[]> {
    const res = await apiFetch<unknown>('/api/v1/public/branches');
    return unwrapList<PublicBranch>(res, ['branches']);
  },
  async listPublicServices(branchId: string): Promise<PublicService[]> {
    const res = await apiFetch<unknown>(
      `/api/v1/public/branches/${encodeURIComponent(branchId)}/services`,
    );
    return unwrapList<PublicService>(res, ['services']);
  },
  async getAvailability(branchId: string, serviceId: string, date: string): Promise<AvailabilitySlot[]> {
    const params = new URLSearchParams({ branchId, serviceId, date });
    const res = await apiFetch<unknown>(`/api/v1/public/availability?${params.toString()}`);
    return unwrapList<AvailabilitySlot>(res, ['slots']);
  },
  getDisplayBoard(branchId: string) {
    return apiFetch<DisplayBoardPayload>(
      `/api/v1/public/branches/${encodeURIComponent(branchId)}/display`,
    );
  },
  getPublicTokenStatus(publicToken: string) {
    return apiFetch<PublicTokenStatus>(
      `/api/v1/public/tokens/${encodeURIComponent(publicToken)}/status`,
    );
  },
  getPublicQueueSummary(queueSessionId: string) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/public/queues/${encodeURIComponent(queueSessionId)}/summary`,
    );
  },
  getPublicAppointment(manageToken: string) {
    return apiFetch<PublicAppointmentSummary>(
      `/api/v1/public/appointments/${encodeURIComponent(manageToken)}`,
    );
  },
  cancelPublicAppointment(manageToken: string, reason: string | undefined, idempotencyKey: string) {
    return apiFetch<{ status: AppointmentStatus }>(
      `/api/v1/public/appointments/${encodeURIComponent(manageToken)}/cancel`,
      {
        method: 'POST',
        body: { reason: reason || undefined },
        idempotencyKey,
      },
    );
  },
  reschedulePublicAppointment(
    manageToken: string,
    newSlotStartUtc: string,
    reason: string | undefined,
    idempotencyKey: string,
  ) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/public/appointments/${encodeURIComponent(manageToken)}/reschedule`,
      {
        method: 'POST',
        body: { newSlotStartUtc, reason: reason || undefined },
        idempotencyKey,
      },
    );
  },

  // Appointments
  createAppointment(
    body: {
      branchId: string;
      serviceId: string;
      slotStartUtc: string;
      customer: {
        name: string;
        phoneOrEmail?: string;
        accessibilityFlags: Record<string, boolean>;
      };
    },
    idempotencyKey: string,
    skipTenantHeader = false,
  ) {
    return apiFetch<CreateAppointmentResponse>('/api/v1/appointments', {
      method: 'POST',
      body,
      idempotencyKey,
      skipTenantHeader,
    });
  },
  async listMyAppointments(): Promise<AppointmentSummaryItem[]> {
    const res = await apiFetch<unknown>('/api/v1/appointments/me');
    return unwrapList<AppointmentSummaryItem>(res, ['appointments']);
  },
  async listMyTokens(): Promise<MyTokenItem[]> {
    const res = await apiFetch<unknown>('/api/v1/tokens/me');
    return unwrapList<MyTokenItem>(res, ['tokens']);
  },
  async getTokenEvents(tokenId: string): Promise<TokenEventRecord[]> {
    const res = await apiFetch<unknown>(`/api/v1/tokens/${encodeURIComponent(tokenId)}/events`);
    return unwrapList<TokenEventRecord>(res, ['events']);
  },
  async getBranchAuditEvents(branchId: string): Promise<BranchAuditEventRecord[]> {
    const res = await apiFetch<unknown>(
      `/api/v1/branches/${encodeURIComponent(branchId)}/audit-events`,
    );
    return unwrapList<BranchAuditEventRecord>(res, ['events']);
  },
  cancelAppointment(appointmentId: string, reason: string | undefined, idempotencyKey: string) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/appointments/${encodeURIComponent(appointmentId)}/cancel`,
      { method: 'POST', body: { reason: reason || undefined }, idempotencyKey },
    );
  },
  rescheduleAppointment(
    appointmentId: string,
    newSlotStartUtc: string,
    reason: string | undefined,
    idempotencyKey: string,
  ) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/appointments/${encodeURIComponent(appointmentId)}/reschedule`,
      { method: 'POST', body: { newSlotStartUtc, reason: reason || undefined }, idempotencyKey },
    );
  },
  checkInQueueAppointment(
    queueSessionId: string,
    body: { appointmentId?: string; confirmationCode?: string },
    idempotencyKey: string,
  ) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/queues/${encodeURIComponent(queueSessionId)}/check-in`,
      { method: 'POST', body, idempotencyKey },
    );
  },
  checkInMyAppointment(appointmentId: string) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/appointments/${encodeURIComponent(appointmentId)}/check-in`,
      { method: 'POST', body: {} },
    );
  },
  checkInPublicAppointment(body: { confirmationCode: string; branchId?: string }) {
    return apiFetch<Record<string, unknown>>('/api/v1/public/appointments/check-in', {
      method: 'POST',
      body,
    });
  },

  // Reception & Tokens
  createPublicWalkIn(
    body: {
      branchId: string;
      serviceId: string;
      customer: {
        name: string;
        phoneOrEmail?: string;
        accessibilityFlags: Record<string, boolean>;
      };
    },
    idempotencyKey: string,
  ) {
    return apiFetch<WalkInResponse>('/api/v1/public/walk-ins', {
      method: 'POST',
      body,
      idempotencyKey,
    });
  },
  createWalkIn(
    body: {
      branchId: string;
      serviceId: string;
      customer: {
        name: string;
        phoneOrEmail?: string;
        accessibilityFlags: Record<string, boolean>;
      };
    },
    idempotencyKey: string,
  ) {
    return apiFetch<WalkInResponse>('/api/v1/walk-ins', {
      method: 'POST',
      body,
      idempotencyKey,
    });
  },
  async getTodayQueues(branchId: string): Promise<TodayQueuesResponse> {
    const res = await apiFetch<unknown>(
      `/api/v1/branches/${encodeURIComponent(branchId)}/queues/today`,
    );
    if (isRecord(res)) {
      return {
        branchId: typeof res.branchId === 'string' ? res.branchId : branchId,
        businessDate: typeof res.businessDate === 'string' ? res.businessDate : undefined,
        counters: unwrapList<CounterRecord>(res, ['counters']),
        sessions: unwrapList<TodayQueueSessionSummary>(res, ['sessions']),
        tokens: unwrapList<QueueTokenItem>(res, ['tokens']),
        appointments: unwrapList<TodayBookedAppointmentItem>(res, ['appointments']),
      };
    }
    return { branchId, counters: [], sessions: [], tokens: [], appointments: [] };
  },
  openBranchQueueSession(
    branchId: string,
    serviceId: string,
    status: 'open' | 'paused' | 'closed' = 'open',
  ) {
    return apiFetch<{ session: { id: string; status: string } }>(
      `/api/v1/branches/${encodeURIComponent(branchId)}/queue-sessions`,
      { method: 'POST', body: { serviceId, status } },
    );
  },
  openQueueSession(queueSessionId: string) {
    return apiFetch<{ session: { id: string; status: string } }>(
      `/api/v1/queue-sessions/${encodeURIComponent(queueSessionId)}/open`,
      { method: 'POST', body: {} },
    );
  },
  pauseQueueSession(queueSessionId: string) {
    return apiFetch<{ session: { id: string; status: string } }>(
      `/api/v1/queue-sessions/${encodeURIComponent(queueSessionId)}/pause`,
      { method: 'POST', body: {} },
    );
  },
  closeQueueSession(queueSessionId: string) {
    return apiFetch<{ session: { id: string; status: string } }>(
      `/api/v1/queue-sessions/${encodeURIComponent(queueSessionId)}/close`,
      { method: 'POST', body: {} },
    );
  },
  checkInToken(
    tokenId: string,
    body: { appointmentId?: string; confirmationCode?: string } | undefined,
    idempotencyKey: string,
  ) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/tokens/${encodeURIComponent(tokenId)}/check-in`,
      { method: 'POST', body: body ?? {}, idempotencyKey },
    );
  },
  cancelToken(tokenId: string, idempotencyKey?: string) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/tokens/${encodeURIComponent(tokenId)}/cancel`,
      { method: 'POST', body: {}, idempotencyKey },
    );
  },
  overrideTokenPriority(tokenId: string, boost: number, reason: string) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/tokens/${encodeURIComponent(tokenId)}/priority`,
      { method: 'POST', body: { boost, reason } },
    );
  },

  // Staff Counter Operations
  async listCounters(branchId?: string): Promise<CounterRecord[]> {
    const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
    const res = await apiFetch<unknown>(`/api/v1/counters${qs}`);
    return unwrapList<CounterRecord>(res, ['counters']);
  },
  async openCounter(counterId: string) {
    const res = await apiFetch<unknown>(`/api/v1/counters/${encodeURIComponent(counterId)}/open`, {
      method: 'POST',
      body: {},
    });
    return unwrapEntity<CounterRecord>(res, 'counter');
  },
  async pauseCounter(counterId: string) {
    const res = await apiFetch<unknown>(`/api/v1/counters/${encodeURIComponent(counterId)}/pause`, {
      method: 'POST',
      body: {},
    });
    return unwrapEntity<CounterRecord>(res, 'counter');
  },
  async closeCounter(counterId: string) {
    const res = await apiFetch<unknown>(`/api/v1/counters/${encodeURIComponent(counterId)}/close`, {
      method: 'POST',
      body: {},
    });
    return unwrapEntity<CounterRecord>(res, 'counter');
  },
  callNext(counterId: string) {
    return apiFetch<CallNextResponse>(
      `/api/v1/counters/${encodeURIComponent(counterId)}/call-next`,
      { method: 'POST', body: {} },
    );
  },
  startToken(tokenId: string) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/tokens/${encodeURIComponent(tokenId)}/start`,
      { method: 'POST', body: {} },
    );
  },
  completeToken(tokenId: string) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/tokens/${encodeURIComponent(tokenId)}/complete`,
      { method: 'POST', body: {} },
    );
  },
  noShowToken(tokenId: string, overrideReason?: string) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/tokens/${encodeURIComponent(tokenId)}/no-show`,
      { method: 'POST', body: overrideReason ? { overrideReason } : {} },
    );
  },
  requeueToken(tokenId: string) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/tokens/${encodeURIComponent(tokenId)}/requeue`,
      { method: 'POST', body: {} },
    );
  },
  abandonToken(tokenId: string) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/tokens/${encodeURIComponent(tokenId)}/abandon`,
      { method: 'POST', body: {} },
    );
  },
  transferToken(
    tokenId: string,
    body: { targetServiceId: string; targetCounterId?: string | null; reason: string },
    idempotencyKey: string,
  ) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/tokens/${encodeURIComponent(tokenId)}/transfer`,
      { method: 'POST', body, idempotencyKey },
    );
  },

  // Analytics
  getWaitTimeAnalytics(branchId: string, from: string, to: string) {
    const params = new URLSearchParams({ branchId, from, to });
    return apiFetch<WaitTimeAnalytics>(`/api/v1/analytics/wait-times?${params.toString()}`);
  },
  getNoShowAnalytics(branchId: string, from: string, to: string) {
    const params = new URLSearchParams({ branchId, from, to });
    return apiFetch<NoShowAnalytics>(`/api/v1/analytics/no-shows?${params.toString()}`);
  },

  // Admin & Configuration
  async listBranches(): Promise<PublicBranch[]> {
    const res = await apiFetch<unknown>('/api/v1/branches');
    return unwrapList<PublicBranch>(res, ['branches']);
  },
  async createBranch(body: { name: string; slug: string; address?: string | null; timezone: string }) {
    const res = await apiFetch<unknown>('/api/v1/branches', { method: 'POST', body });
    return unwrapEntity<PublicBranch>(res, 'branch');
  },
  async updateBranch(
    branchId: string,
    body: { name?: string; address?: string | null; timezone?: string; status?: string },
  ) {
    const res = await apiFetch<unknown>(`/api/v1/branches/${encodeURIComponent(branchId)}`, {
      method: 'PATCH',
      body,
    });
    return unwrapEntity<PublicBranch>(res, 'branch');
  },
  deleteBranch(branchId: string) {
    return apiFetch<{ ok: boolean }>(`/api/v1/branches/${encodeURIComponent(branchId)}`, {
      method: 'DELETE',
    });
  },
  async listServices(): Promise<PublicService[]> {
    const res = await apiFetch<unknown>('/api/v1/services');
    return unwrapList<PublicService>(res, ['services']);
  },
  async createService(body: {
    name: string;
    code: string;
    tokenPrefix: string;
    averageDurationMinutes: number;
    slotDurationMinutes: number;
    slotCapacity: number;
    capacityPerDay?: number | null;
  }) {
    const res = await apiFetch<unknown>('/api/v1/services', { method: 'POST', body });
    return unwrapEntity<PublicService>(res, 'service');
  },
  async updateService(
    serviceId: string,
    body: Partial<{
      name: string;
      code: string;
      tokenPrefix: string;
      averageDurationMinutes: number;
      slotDurationMinutes: number;
      slotCapacity: number;
      capacityPerDay: number | null;
      active: boolean;
    }>,
  ) {
    const res = await apiFetch<unknown>(`/api/v1/services/${encodeURIComponent(serviceId)}`, {
      method: 'PATCH',
      body,
    });
    return unwrapEntity<PublicService>(res, 'service');
  },
  deleteService(serviceId: string) {
    return apiFetch<{ ok: boolean }>(`/api/v1/services/${encodeURIComponent(serviceId)}`, {
      method: 'DELETE',
    });
  },
  async createCounter(body: {
    branchId: string;
    name: string;
    counterNumber: number;
    serviceIds: string[];
  }) {
    const res = await apiFetch<unknown>('/api/v1/counters', { method: 'POST', body });
    return unwrapEntity<CounterRecord>(res, 'counter');
  },
  async updateCounter(
    counterId: string,
    body: {
      name?: string;
      status?: CounterStatus;
      active?: boolean;
      assignedUserId?: string | null;
      serviceIds?: string[];
    },
  ) {
    const res = await apiFetch<unknown>(`/api/v1/counters/${encodeURIComponent(counterId)}`, {
      method: 'PATCH',
      body,
    });
    return unwrapEntity<CounterRecord>(res, 'counter');
  },
  deleteCounter(counterId: string) {
    return apiFetch<{ ok: boolean }>(`/api/v1/counters/${encodeURIComponent(counterId)}`, {
      method: 'DELETE',
    });
  },
  async listSlotBuckets(
    branchId: string,
    serviceId: string,
    date: string,
  ): Promise<SlotBucketRecord[]> {
    const params = new URLSearchParams({ branchId, serviceId, date });
    const res = await apiFetch<unknown>(`/api/v1/slot-buckets?${params.toString()}`);
    return unwrapList<SlotBucketRecord>(res, ['slotBuckets']);
  },
  async overrideSlotBucketCapacity(body: {
    branchId: string;
    serviceId: string;
    slotStartUtc: string;
    capacity: number;
  }): Promise<SlotBucketRecord> {
    const res = await apiFetch<unknown>('/api/v1/slot-buckets/capacity', {
      method: 'PUT',
      body,
    });
    return unwrapEntity<SlotBucketRecord>(res, 'slotBucket');
  },
  async getOperatingHours(branchId: string): Promise<OperatingHourEntry[]> {
    const res = await apiFetch<unknown>(
      `/api/v1/branches/${encodeURIComponent(branchId)}/operating-hours`,
    );
    return unwrapList<OperatingHourEntry>(res, ['hours']);
  },
  async putOperatingHours(branchId: string, hours: OperatingHourEntry[]): Promise<OperatingHourEntry[]> {
    const res = await apiFetch<unknown>(
      `/api/v1/branches/${encodeURIComponent(branchId)}/operating-hours`,
      { method: 'PUT', body: { hours } },
    );
    return unwrapList<OperatingHourEntry>(res, ['hours']);
  },
  async listHolidays(branchId?: string): Promise<HolidayRecord[]> {
    const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
    const res = await apiFetch<unknown>(`/api/v1/holidays${qs}`);
    return unwrapList<HolidayRecord>(res, ['holidays']);
  },
  async createHoliday(body: {
    branchId?: string | null;
    holidayDate: string;
    name: string;
    isFullDay: boolean;
    closedFrom?: string | null;
    closedUntil?: string | null;
  }) {
    const res = await apiFetch<unknown>('/api/v1/holidays', { method: 'POST', body });
    return unwrapEntity<HolidayRecord>(res, 'holiday');
  },
  deleteHoliday(holidayId: string) {
    return apiFetch<void>(`/api/v1/holidays/${encodeURIComponent(holidayId)}`, {
      method: 'DELETE',
    });
  },
  async listQueuePolicies(branchId?: string): Promise<QueuePolicyRecord[]> {
    const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
    const res = await apiFetch<unknown>(`/api/v1/queue-policies${qs}`);
    return unwrapList<QueuePolicyRecord>(res, ['policies']);
  },
  async createQueuePolicy(
    body: Partial<QueuePolicyRecord> & { branchId: string; serviceId?: string | null },
  ) {
    const res = await apiFetch<unknown>('/api/v1/queue-policies', {
      method: 'POST',
      body,
    });
    return unwrapEntity<QueuePolicyRecord>(res, 'policy');
  },
  async updateQueuePolicy(policyId: string, body: Partial<QueuePolicyRecord>) {
    const res = await apiFetch<unknown>(`/api/v1/queue-policies/${encodeURIComponent(policyId)}`, {
      method: 'PUT',
      body,
    });
    return unwrapEntity<QueuePolicyRecord>(res, 'policy');
  },
  async listMemberships(): Promise<OrgMemberRecord[]> {
    const res = await apiFetch<unknown>('/api/v1/memberships');
    return unwrapList<OrgMemberRecord>(res, ['memberships']);
  },
  createMembership(body: { email: string; role: Role; branchId?: string | null }) {
    return apiFetch<CreateMembershipOrInviteResponse>('/api/v1/memberships', {
      method: 'POST',
      body,
    });
  },
  async listInvitations(): Promise<InvitationRecord[]> {
    const res = await apiFetch<unknown>('/api/v1/invitations');
    return unwrapList<InvitationRecord>(res, ['invitations']);
  },
  revokeInvitation(id: string) {
    return apiFetch<{ ok: boolean }>(`/api/v1/invitations/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },
  resendInvitation(id: string) {
    return apiFetch<CreateMembershipOrInviteResponse>(
      `/api/v1/invitations/${encodeURIComponent(id)}/resend`,
      { method: 'POST', body: {} },
    );
  },
  async updateMembership(
    id: string,
    body: { role?: Role; branchId?: string | null; status?: 'active' | 'revoked' },
  ) {
    const res = await apiFetch<unknown>(`/api/v1/memberships/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body,
    });
    return unwrapEntity<OrgMemberRecord>(res, 'membership');
  },
  async listNotifications(): Promise<NotificationItem[]> {
    const res = await apiFetch<unknown>('/api/v1/notifications');
    return unwrapList<NotificationItem>(res, ['notifications']);
  },
  markNotificationRead(id: string) {
    return apiFetch<Record<string, unknown>>(
      `/api/v1/notifications/${encodeURIComponent(id)}/read`,
      { method: 'POST', body: {} },
    );
  },

  // Platform Admin
  async listPlatformOrganisations(): Promise<PlatformOrganisationRecord[]> {
    const res = await apiFetch<unknown>('/api/v1/platform/organisations');
    return unwrapList<PlatformOrganisationRecord>(res, ['organisations']);
  },
  async createPlatformOrganisation(body: { name: string; slug: string; timezone: string }) {
    const res = await apiFetch<unknown>('/api/v1/platform/organisations', {
      method: 'POST',
      body,
    });
    return unwrapEntity<PlatformOrganisationRecord>(res, 'organisation');
  },
  async updatePlatformOrganisation(
    organisationId: string,
    body: { name?: string; timezone?: string; status?: 'active' | 'suspended' | 'archived' },
  ) {
    const res = await apiFetch<unknown>(
      `/api/v1/platform/organisations/${encodeURIComponent(organisationId)}`,
      { method: 'PATCH', body },
    );
    return unwrapEntity<PlatformOrganisationRecord>(res, 'organisation');
  },
  getPlatformMetrics() {
    return apiFetch<PlatformMetricsPayload>('/api/v1/metrics');
  },
  async listDlqJobs(): Promise<DlqJobRecord[]> {
    const res = await apiFetch<unknown>('/api/v1/platform/dlq');
    return unwrapList<DlqJobRecord>(res, ['jobs']);
  },
  retryDlqJob(jobId: string) {
    return apiFetch<{ ok: boolean }>(`/api/v1/platform/dlq/${encodeURIComponent(jobId)}/retry`, {
      method: 'POST',
      body: {},
    });
  },
};

export type { MembershipSummary };
