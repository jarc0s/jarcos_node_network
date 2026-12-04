import http from 'http';
import type { AddressInfo } from 'net';

import { ApiClient, ApiError, ApiClientConfig } from '../src';

interface TestServerState {
  pingHits: number;
  slowHits: number;
  flakyHits: number;
  methodHits: number;
  aborted: number;
  lastMethod: string;
}

function createTestServer(): { server: http.Server; state: TestServerState } {
  const state: TestServerState = {
    pingHits: 0,
    slowHits: 0,
    flakyHits: 0,
    methodHits: 0,
    aborted: 0,
    lastMethod: ''
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const send = (code: number, body: unknown): void => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    req.on('data', () => {});

    if (req.method === 'GET' && url.pathname === '/ping') {
      state.pingHits++;
      send(200, { ok: true, hits: state.pingHits });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/slow') {
      state.slowHits++;
      // Detect a prematurely closed connection (client abort) vs a normal finish
      res.on('close', () => {
        if (!res.writableEnded) {
          state.aborted++;
        }
      });
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        send(200, { ok: true, hits: state.slowHits });
      }, 1500);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/flaky') {
      state.flakyHits++;
      if (state.flakyHits <= 2) {
        send(500, { message: 'transient failure' });
        return;
      }
      send(200, { ok: true });
      return;
    }

    if (url.pathname === '/method') {
      state.methodHits++;
      state.lastMethod = req.method || '';
      send(200, { method: req.method });
      return;
    }

    send(200, { ok: true });
  });

  return { server, state };
}

describe('ApiClient', () => {
  const { server, state } = createTestServer();
  let baseURL: string;

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  let client!: ApiClient;

  const createClient = (config: Partial<ApiClientConfig> = {}): ApiClient =>
    new ApiClient({
      baseURL,
      environment: 'test',
      logging: { enabled: false },
      ...config
    });

  afterEach(() => {
    if (client) {
      client.destroy();
    }
  });

  describe('HTTP methods', () => {
    test('supports all documented HTTP methods', async () => {
      client = createClient();

      await client.get('/method');
      expect(state.lastMethod).toBe('GET');

      await client.post('/method', { a: 1 });
      expect(state.lastMethod).toBe('POST');

      await client.put('/method', { a: 1 });
      expect(state.lastMethod).toBe('PUT');

      await client.patch('/method', { a: 1 });
      expect(state.lastMethod).toBe('PATCH');

      await client.delete('/method');
      expect(state.lastMethod).toBe('DELETE');

      await client.head('/method');
      expect(state.lastMethod).toBe('HEAD');

      await client.options('/method');
      expect(state.lastMethod).toBe('OPTIONS');

      expect(state.methodHits).toBe(7);
    });
  });

  describe('updateConfig', () => {
    test('does not wipe baseURL when the new config omits it', async () => {
      client = createClient();

      // Old behavior merged a stray { baseURL: '' } and broke every
      // subsequent relative request
      client.updateConfig({ timeout: 5000 });

      const response = await client.get('/ping');
      expect(response.status).toBe(200);
      expect(response.data.ok).toBe(true);
    });

    test('applies a new baseURL to subsequent requests', async () => {
      client = createClient();
      const pingBefore = state.pingHits;

      client.updateConfig({ baseURL });

      const response = await client.get('/ping');
      expect(response.status).toBe(200);
      expect(state.pingHits).toBe(pingBefore + 1);
    });

    test('applies timeout to the axios instance', () => {
      client = createClient();

      client.updateConfig({ timeout: 1234 });

      expect(client.getAxiosInstance().defaults.timeout).toBe(1234);
    });

    test('deep-merges nested feature configs', () => {
      client = createClient();

      client.updateConfig({ retry: { maxAttempts: 7 } });

      const config = client.getConfig();
      expect(config.retry?.maxAttempts).toBe(7);
      expect(config.retry?.enabled).toBe(false); // preserved from defaults
    });

    test('reconfigures the cache manager', async () => {
      client = createClient({ cache: { enabled: true, defaultTTL: 60000 } });
      const pingBefore = state.pingHits;

      await client.get('/ping');
      await client.get('/ping');
      expect(state.pingHits).toBe(pingBefore + 1); // second call served from cache

      client.updateConfig({ cache: { enabled: false } });

      await client.get('/ping');
      expect(state.pingHits).toBe(pingBefore + 2); // cache disabled → real request
    });

    test('reconfigures the retry manager', async () => {
      client = createClient({
        retry: { enabled: true, maxAttempts: 3, baseDelay: 5, backoffFactor: 1, jitter: false }
      });

      await client.get('/flaky'); // recovers after 2 failures
      expect(state.flakyHits).toBe(3);

      client.updateConfig({ retry: { enabled: false } });
      state.flakyHits = 0;

      await expect(client.get('/flaky')).rejects.toBeInstanceOf(ApiError);
      expect(state.flakyHits).toBe(1); // no retries after disabling
    });

    test('reconfigures the deduplication manager', async () => {
      client = createClient();

      await Promise.all([client.get('/slow'), client.get('/slow')]);
      expect(state.slowHits).toBe(1); // deduplicated

      client.updateConfig({ deduplication: { enabled: false } });

      await Promise.all([client.get('/slow'), client.get('/slow')]);
      expect(state.slowHits).toBe(3); // no longer deduplicated
    });

    test('reconfigures the auth manager', () => {
      client = createClient();

      client.updateConfig({ auth: { enabled: true, refreshThreshold: 12345 } });

      const config = client.getConfig();
      expect(config.auth?.enabled).toBe(true);
      expect(config.auth?.refreshThreshold).toBe(12345);
    });
  });

  describe('destroy', () => {
    test('aborts in-flight deduplicated requests', async () => {
      client = createClient();

      const promise = client.get('/slow');
      // Let the request leave the building
      await new Promise((resolve) => setTimeout(resolve, 150));

      client.destroy();

      await expect(promise).rejects.toThrow(/cancel/i);

      // Give the server a moment to observe the aborted connection
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(state.aborted).toBeGreaterThan(0);
    });
  });
});
