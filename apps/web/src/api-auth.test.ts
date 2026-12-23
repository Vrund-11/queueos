import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiFetch, configureApiAuth, unwrapList } from './lib/api.js';

describe('API client and in-memory auth token handling', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    configureApiAuth(
      () => null,
      async () => null,
    );
  });

  it('unwraps list payloads from arrays or envelope keys', () => {
    expect(unwrapList([{ id: '1' }])).toEqual([{ id: '1' }]);
    expect(unwrapList({ data: [{ id: '2' }] })).toEqual([{ id: '2' }]);
    expect(unwrapList({ branches: [{ id: '3' }] }, ['branches'])).toEqual([{ id: '3' }]);
    expect(unwrapList(null)).toEqual([]);
  });

  it('attaches in-memory bearer token, idempotency key, and credentials include', async () => {
    let capturedInit: RequestInit | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedInit = init;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    configureApiAuth(
      () => 'mem-jwt-123',
      async () => null,
      () => 'org-tenant-1',
    );

    const res = await apiFetch<{ ok: boolean }>('/api/v1/walk-ins', {
      method: 'POST',
      body: { branchId: 'b1' },
      idempotencyKey: 'wi-1234567890abcdef',
    });

    expect(res.ok).toBe(true);
    expect(capturedInit?.credentials).toBe('include');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer mem-jwt-123');
    expect(headers['X-Tenant-Org-Id']).toBe('org-tenant-1');
    expect(headers['Idempotency-Key']).toBe('wi-1234567890abcdef');
  });

  it('refreshes once on 401 and retries with rotated in-memory token', async () => {
    let currentToken = 'expired-token';
    const refreshSpy = vi.fn(async () => {
      currentToken = 'fresh-token';
      return currentToken;
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: 'TOKEN_EXPIRED',
              message: 'Expired',
              details: {},
              requestId: 'req-1',
            },
          }),
          { status: 401 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ user: { id: 'u1' } }), { status: 200 }));

    vi.stubGlobal('fetch', fetchMock);
    configureApiAuth(() => currentToken, refreshSpy);

    const data = await apiFetch<{ user: { id: string } }>('/api/v1/auth/me');
    expect(data.user.id).toBe('u1');
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(secondHeaders.Authorization).toBe('Bearer fresh-token');
  });

  it('parses structured ApiError envelope with requestId', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'SLOT_FULL',
              message: 'Selected slot has no remaining capacity',
              details: { remaining: 0 },
              requestId: 'req-slot-409',
            },
          }),
          { status: 409 },
        ),
      ),
    );

    await expect(apiFetch('/api/v1/appointments', { method: 'POST', body: {} })).rejects.toMatchObject({
      name: 'ApiError',
      status: 409,
      code: 'SLOT_FULL',
      requestId: 'req-slot-409',
    });

    const err = new ApiError(409, 'SLOT_FULL', 'Full', {}, 'req-1');
    expect(err.requestId).toBe('req-1');
  });
});
