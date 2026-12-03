import http from 'http';
import type { AddressInfo } from 'net';

import { ApiClient, AuthError, ErrorCode } from '../src';

type RefreshMode = 'success' | 'unauthorized';
type ProtectedMode = 'require-new-token' | 'always-401';

interface TestServerState {
  refreshMode: RefreshMode;
  protectedMode: ProtectedMode;
  accessTokenToIssue: string;
  refreshDelayMs: number;
  refreshHits: number;
  protectedHits: number;
  loginHits: number;
  protectedAuthHeaders: (string | undefined)[];
}

function createTestServer(): { server: http.Server; state: TestServerState } {
  const state: TestServerState = {
    refreshMode: 'success',
    protectedMode: 'require-new-token',
    accessTokenToIssue: 'old-token',
    refreshDelayMs: 0,
    refreshHits: 0,
    protectedHits: 0,
    loginHits: 0,
    protectedAuthHeaders: []
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const send = (code: number, body: unknown): void => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const drain = (): void => {
      req.on('data', () => {});
      req.on('end', () => {});
    };

    if (req.method === 'POST' && url.pathname === '/auth/login') {
      state.loginHits++;
      drain();
      send(200, {
        accessToken: state.accessTokenToIssue,
        refreshToken: 'rt-1',
        tokenType: 'Bearer',
        expiresIn: 3600,
        user: { id: 1, email: 'user@example.com' }
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/auth/refresh') {
      state.refreshHits++;
      drain();
      if (state.refreshMode === 'unauthorized') {
        send(401, { message: 'refresh token revoked' });
        return;
      }
      setTimeout(() => {
        send(200, {
          accessToken: 'new-token',
          refreshToken: 'rt-2',
          tokenType: 'Bearer',
          expiresIn: 3600,
          user: { id: 1 }
        });
      }, state.refreshDelayMs);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/protected') {
      state.protectedHits++;
      state.protectedAuthHeaders.push(req.headers.authorization);
      const authorized =
        state.protectedMode !== 'always-401' && req.headers.authorization === 'Bearer new-token';
      send(authorized ? 200 : 401, authorized ? { secret: 42 } : { message: 'unauthorized' });
      return;
    }

    drain();
    send(404, { message: 'not found' });
  });

  return { server, state };
}

function makeExpiringJwt(expiresInSeconds: number): string {
  const encode = (obj: Record<string, unknown>): string =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');
  return [
    encode({ alg: 'HS256', typ: 'JWT' }),
    encode({ exp: Math.floor(Date.now() / 1000) + expiresInSeconds }),
    'signature'
  ].join('.');
}

interface AttemptOutcome {
  hung: boolean;
  error: unknown;
  elapsed: number;
}

async function attempt(promise: Promise<unknown>, limitMs: number): Promise<AttemptOutcome> {
  const start = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'__hung__'>((resolve) => {
    timer = setTimeout(() => resolve('__hung__' as const), limitMs);
  });
  try {
    const outcome = await Promise.race([
      promise.then(
        () => 'fulfilled' as const,
        (error: unknown) => error
      ),
      timeout
    ]);
    const elapsed = Date.now() - start;
    if (outcome === '__hung__') {
      return { hung: true, error: undefined, elapsed };
    }
    if (outcome === 'fulfilled') {
      return { hung: false, error: undefined, elapsed };
    }
    return { hung: false, error: outcome, elapsed };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

describe('Auth token refresh', () => {
  const { server, state } = createTestServer();
  let baseURL: string;
  let api: ApiClient;

  const resetState = (): void => {
    state.refreshMode = 'success';
    state.protectedMode = 'require-new-token';
    state.accessTokenToIssue = 'old-token';
    state.refreshDelayMs = 0;
    state.refreshHits = 0;
    state.protectedHits = 0;
    state.loginHits = 0;
    state.protectedAuthHeaders = [];
  };

  const createClient = (): ApiClient =>
    new ApiClient({
      baseURL,
      logging: { enabled: false },
      timeout: 3000,
      // Deduplication is disabled so concurrent identical requests each reach
      // the server — the auth refresh flow is what these tests exercise.
      deduplication: { enabled: false },
      // Retry is disabled so auth failures surface as AuthError directly
      // instead of being wrapped in RetryExhaustedError.
      retry: { enabled: false },
      auth: {
        enabled: true,
        tokenStorage: 'memory',
        loginEndpoint: '/auth/login',
        refreshEndpoint: '/auth/refresh',
        autoRefresh: true,
        refreshThreshold: 300000
      }
    });

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    resetState();
    api = createClient();
  });

  afterEach(() => {
    api.destroy();
  });

  test('refresh endpoint returning 401 rejects promptly instead of deadlocking', async () => {
    state.refreshMode = 'unauthorized';
    await api.login({ email: 'user@example.com', password: 'password' });
    expect(state.loginHits).toBe(1);

    const outcome = await attempt(api.get('/protected'), 4000);

    // The request must settle quickly — a circular await would hang forever.
    expect(outcome.hung).toBe(false);
    expect(outcome.elapsed).toBeLessThan(3500);

    // The failure must surface as a typed auth error, not a generic one.
    expect(outcome.error).toBeInstanceOf(AuthError);
    const authError = outcome.error as AuthError;
    expect(authError.code).toBe(ErrorCode.REFRESH_TOKEN_EXPIRED);

    // Exactly one refresh attempt was made, and the tokens were cleared.
    expect(state.refreshHits).toBe(1);

    // A follow-up request must not trigger another refresh (tokens are gone)
    // and must fail fast as well.
    const second = await attempt(api.get('/protected'), 4000);
    expect(second.hung).toBe(false);
    expect(second.error).toBeInstanceOf(AuthError);
    expect(state.refreshHits).toBe(1);
  });

  test('refreshes once and retries the original request with the new token', async () => {
    await api.login({ email: 'user@example.com', password: 'password' });

    const response = await api.get<{ secret: number }>('/protected');

    expect(response.status).toBe(200);
    expect(response.data.secret).toBe(42);
    expect(state.refreshHits).toBe(1);
    expect(state.protectedAuthHeaders[0]).toBe('Bearer old-token');
    expect(state.protectedAuthHeaders[1]).toBe('Bearer new-token');

    // Subsequent requests reuse the refreshed token without refreshing again.
    const second = await api.get('/protected');
    expect(second.status).toBe(200);
    expect(state.refreshHits).toBe(1);
    expect(state.protectedAuthHeaders[2]).toBe('Bearer new-token');
  });

  test('concurrent 401s share a single token refresh', async () => {
    await api.login({ email: 'user@example.com', password: 'password' });

    // Slow the refresh endpoint down so all three 401s land while the
    // refresh is in flight, making the single-flight window deterministic.
    state.refreshDelayMs = 50;

    const results = await Promise.all([
      api.get<{ secret: number }>('/protected'),
      api.get<{ secret: number }>('/protected'),
      api.get<{ secret: number }>('/protected')
    ]);

    expect(results.map((r) => r.data.secret)).toEqual([42, 42, 42]);
    expect(state.refreshHits).toBe(1);
    expect(state.protectedAuthHeaders.filter((h) => h === 'Bearer old-token')).toHaveLength(3);
    expect(state.protectedAuthHeaders.filter((h) => h === 'Bearer new-token')).toHaveLength(3);
  });

  test('proactive refresh of an expiring token fails fast when refresh is rejected', async () => {
    // Issue a JWT that expires within the refresh threshold, so the request
    // interceptor proactively refreshes before sending the request.
    state.accessTokenToIssue = makeExpiringJwt(60);
    await api.login({ email: 'user@example.com', password: 'password' });

    state.refreshMode = 'unauthorized';
    const outcome = await attempt(api.get('/protected'), 4000);

    expect(outcome.hung).toBe(false);
    expect(outcome.elapsed).toBeLessThan(3500);
    expect(outcome.error).toBeInstanceOf(AuthError);
    expect((outcome.error as AuthError).code).toBe(ErrorCode.REFRESH_TOKEN_EXPIRED);

    // Only the proactive refresh hit the server; the unauthenticated request
    // that followed did not trigger a second refresh (tokens were cleared).
    expect(state.refreshHits).toBe(1);
    expect(state.protectedAuthHeaders).toContain(undefined);
  });

  test('a 401 after a successful refresh clears tokens and surfaces AuthError', async () => {
    await api.login({ email: 'user@example.com', password: 'password' });

    // Refresh succeeds but the new token is still rejected.
    state.protectedMode = 'always-401';

    const outcome = await attempt(api.get('/protected'), 4000);

    expect(outcome.hung).toBe(false);
    expect(outcome.error).toBeInstanceOf(AuthError);
    expect((outcome.error as AuthError).code).toBe(ErrorCode.TOKEN_EXPIRED);
    expect(state.refreshHits).toBe(1);
  });
});
