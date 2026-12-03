import http from 'http';
import type { AddressInfo } from 'net';

import { ApiClient } from '../src';

interface WireHit {
  requestId?: string;
  retryAttempt?: string;
}

interface FlakyResponse {
  ok: boolean;
  attemptHeader: string | null;
  requestIdHeader: string | null;
}

describe('Request interceptor pipeline', () => {
  const hits: WireHit[] = [];
  let flakyHits = 0;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const send = (code: number, body: unknown): void => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    req.on('data', () => {});

    if (req.method === 'GET' && url.pathname === '/flaky') {
      flakyHits++;
      hits.push({
        requestId: req.headers['x-request-id'] as string | undefined,
        retryAttempt: req.headers['x-retry-attempt'] as string | undefined
      });
      if (flakyHits <= 2) {
        send(500, { message: 'transient failure' });
        return;
      }
      send(200, {
        ok: true,
        attemptHeader: req.headers['x-retry-attempt'] || null,
        requestIdHeader: req.headers['x-request-id'] || null
      } as FlakyResponse);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/users') {
      hits.push({
        requestId: req.headers['x-request-id'] as string | undefined
      });
      send(200, [{ id: 1 }]);
      return;
    }

    send(404, { message: 'not found' });
  });

  let baseURL: string;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    hits.length = 0;
    flakyHits = 0;
  });

  test('all retry attempts share one request ID and carry the retry count', async () => {
    const api = new ApiClient({
      baseURL,
      environment: 'test',
      logging: { enabled: false },
      retry: { enabled: true, maxAttempts: 3, baseDelay: 5 }
    });

    const response = await api.get<FlakyResponse>('/flaky');

    expect(response.status).toBe(200);
    expect(response.data.ok).toBe(true);

    // Three HTTP attempts were needed...
    expect(hits).toHaveLength(3);

    // ...but they all belong to ONE logical request (single request ID).
    const requestIds = hits.map((hit) => hit.requestId);
    expect(requestIds[0]).toBeTruthy();
    expect(new Set(requestIds).size).toBe(1);

    // Only the retried attempts carry the retry counter header.
    expect(hits[0].retryAttempt).toBeUndefined();
    expect(hits[1].retryAttempt).toBe('1');
    expect(hits[2].retryAttempt).toBe('2');

    // The response annotation reflects the number of retries performed.
    expect(response.retryAttempt).toBe(2);

    // The wire request ID matches the internally tracked request ID.
    expect(response.data.requestIdHeader).toBe(requestIds[0]);
    expect((response.config as any).metadata?.requestId).toBe(requestIds[0]);

    api.destroy();
  });

  test('plain requests carry a request ID header', async () => {
    const api = new ApiClient({
      baseURL,
      environment: 'test',
      logging: { enabled: false }
    });

    await api.get('/users');

    expect(hits).toHaveLength(1);
    expect(typeof hits[0].requestId).toBe('string');
    expect((hits[0].requestId as string).startsWith('req_')).toBe(true);

    api.destroy();
  });
});
