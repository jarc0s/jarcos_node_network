import http from 'http';
import type { AddressInfo } from 'net';

import { ApiClient, ApiError, RetryExhaustedError, ErrorCode } from '../src';

interface TestServerState {
  missingHits: number;
  serverErrorHits: number;
  flakyHits: number;
}

function createTestServer(): { server: http.Server; state: TestServerState } {
  const state: TestServerState = {
    missingHits: 0,
    serverErrorHits: 0,
    flakyHits: 0
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const send = (code: number, body: unknown): void => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    req.on('data', () => {});

    if (req.method === 'GET' && url.pathname === '/missing') {
      state.missingHits++;
      send(404, { message: 'resource not found' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/server-error') {
      state.serverErrorHits++;
      send(500, { message: 'internal boom' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/flaky') {
      state.flakyHits++;
      if (state.flakyHits <= 2) {
        send(500, { message: 'transient failure' });
        return;
      }
      send(200, { ok: true, attempt: state.flakyHits });
      return;
    }

    send(200, { ok: true });
  });

  return { server, state };
}

describe('RetryManager error semantics', () => {
  const { server, state } = createTestServer();
  let baseURL: string;

  const createClient = (retry: object): ApiClient =>
    new ApiClient({
      baseURL,
      environment: 'test',
      logging: { enabled: false },
      retry: retry as never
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
    state.missingHits = 0;
    state.serverErrorHits = 0;
    state.flakyHits = 0;
  });

  test('non-retryable failure (404) surfaces as the original error, without retrying', async () => {
    const api = createClient({ enabled: true, maxAttempts: 3, baseDelay: 5 });

    let error: unknown;
    try {
      await api.get('/missing');
    } catch (e) {
      error = e;
    }

    // The 404 must not be misrepresented as retry exhaustion.
    expect(error).toBeInstanceOf(ApiError);
    expect(error).not.toBeInstanceOf(RetryExhaustedError);
    expect((error as ApiError).code).toBe(ErrorCode.NOT_FOUND);
    expect((error as ApiError).status).toBe(404);

    // And it must not have been retried at all.
    expect(state.missingHits).toBe(1);

    api.destroy();
  });

  test('retryable failures exhausting all attempts throw RetryExhaustedError with the cause preserved', async () => {
    const api = createClient({ enabled: true, maxAttempts: 3, baseDelay: 5 });

    let error: unknown;
    try {
      await api.get('/server-error');
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(RetryExhaustedError);
    const exhausted = error as RetryExhaustedError;
    expect(exhausted.attempts).toBe(3);
    expect(exhausted.code).toBe(ErrorCode.RETRY_EXHAUSTED);

    // The underlying 500 ApiError is reachable as the cause.
    expect(exhausted.lastError).toBeInstanceOf(ApiError);
    expect((exhausted.lastError as ApiError).status).toBe(500);

    // All three attempts reached the server.
    expect(state.serverErrorHits).toBe(3);
    expect(api.getRetryStats().totalAttempts).toBe(3);
    expect(api.getRetryStats().successfulRetries).toBe(0);

    api.destroy();
  });

  test('flaky endpoint recovers after retryable failures', async () => {
    const api = createClient({ enabled: true, maxAttempts: 3, baseDelay: 5 });

    const response = await api.get<{ ok: boolean; attempt: number }>('/flaky');

    expect(response.status).toBe(200);
    expect(response.data.ok).toBe(true);
    expect(state.flakyHits).toBe(3);
    expect(api.getRetryStats().successfulRetries).toBe(1);

    api.destroy();
  });

  test('single-attempt configuration still reports exhaustion for retryable errors', async () => {
    const api = createClient({ enabled: true, maxAttempts: 1, baseDelay: 5 });

    let error: unknown;
    try {
      await api.get('/server-error');
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(RetryExhaustedError);
    expect((error as RetryExhaustedError).attempts).toBe(1);
    expect(state.serverErrorHits).toBe(1);

    api.destroy();
  });

  test('network errors are retried and exhaust as RetryExhaustedError', async () => {
    // Port 1 on loopback is closed -> connection refused (a retryable network error).
    const api = new ApiClient({
      baseURL: 'http://127.0.0.1:1',
      environment: 'test',
      logging: { enabled: false },
      timeout: 1000,
      retry: { enabled: true, maxAttempts: 2, baseDelay: 5 }
    });

    let error: unknown;
    try {
      await api.get('/anything');
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(RetryExhaustedError);
    expect((error as RetryExhaustedError).attempts).toBe(2);
    expect((error as RetryExhaustedError).lastError).toBeInstanceOf(ApiError);
    expect(api.getRetryStats().totalAttempts).toBe(2);

    api.destroy();
  });
});
