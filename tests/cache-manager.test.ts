import { CacheManager } from '../src/cache/cache-manager';
import { CacheAdapter } from '../src/types/cache';
import { Logger } from '../src/logging/logger';

describe('CacheManager', () => {
  describe('LRU eviction (memory adapter)', () => {
    test('evicts the least recently used entry when maxSize is exceeded', async () => {
      const cache = new CacheManager({ enabled: true, maxSize: 2, defaultTTL: 60000 });

      await cache.set('a', 'value-a');
      await cache.set('b', 'value-b');

      // Touch 'a' so 'b' becomes the least recently used entry
      await cache.get('a');

      await cache.set('c', 'value-c');

      expect(await cache.has('a')).toBe(true);
      expect(await cache.has('b')).toBe(false);
      expect(await cache.has('c')).toBe(true);
    });

    test('re-setting an existing key refreshes its recency', async () => {
      const cache = new CacheManager({ enabled: true, maxSize: 2, defaultTTL: 60000 });

      await cache.set('a', 'value-a');
      await cache.set('b', 'value-b');
      await cache.set('a', 'value-a-2');

      await cache.set('c', 'value-c');

      expect(await cache.has('a')).toBe(true);
      expect(await cache.has('b')).toBe(false);
      expect(await cache.get('a')).toEqual('value-a-2');
    });
  });

  describe('error handling', () => {
    test('logs adapter errors in has() instead of swallowing them silently', async () => {
      const warnings: string[] = [];
      const logger = new Logger({
        enabled: true,
        level: 'debug',
        adapter: {
          error: () => {},
          warn: (message: string) => { warnings.push(message); },
          info: () => {},
          debug: () => {},
          trace: () => {}
        }
      });

      const failingAdapter: CacheAdapter = {
        get: () => { throw new Error('adapter down'); },
        set: () => {},
        delete: () => false,
        clear: () => {},
        has: () => { throw new Error('adapter down'); },
        keys: () => [],
        size: () => 0
      };

      const cache = new CacheManager({ enabled: true, adapter: failingAdapter }, logger);

      await expect(cache.has('some-key')).resolves.toBe(false);
      expect(warnings.some(message => message.includes('has'))).toBe(true);
    });
  });

  describe('updateConfig', () => {
    test('toggling enabled off makes get/has/set no-ops', async () => {
      const cache = new CacheManager({ enabled: true, defaultTTL: 60000 });
      await cache.set('k', 'v');

      cache.updateConfig({ enabled: false });

      expect(cache.isEnabled()).toBe(false);
      expect(await cache.get('k')).toBeNull();
      expect(await cache.has('k')).toBe(false);
      await cache.set('k2', 'v2');
      expect(await cache.has('k2')).toBe(false);
    });

    test('adopts a new adapter when provided', async () => {
      const cache = new CacheManager({ enabled: true, maxSize: 10, defaultTTL: 60000 });
      await cache.set('a', 1);

      const store = new Map<string, any>();
      const customAdapter: CacheAdapter = {
        get: async (key: string) => store.get(key) ?? null,
        set: async (key: string, value: any) => { store.set(key, value); },
        delete: async (key: string) => store.delete(key),
        clear: async () => { store.clear(); },
        has: async (key: string) => store.has(key),
        keys: async () => Array.from(store.keys()),
        size: async () => store.size
      };

      cache.updateConfig({ adapter: customAdapter });

      // Entries from the previous adapter do not carry over
      expect(await cache.has('a')).toBe(false);

      await cache.set('x', 'y');
      expect(await cache.get('x')).toEqual('y');
    });

    test('resizing the memory adapter keeps existing entries', async () => {
      const cache = new CacheManager({ enabled: true, maxSize: 2, defaultTTL: 60000 });
      await cache.set('a', 1);
      await cache.set('b', 2);

      cache.updateConfig({ maxSize: 10 });

      expect(await cache.has('a')).toBe(true);
      expect(await cache.has('b')).toBe(true);

      // New limit is in effect: filling past the old capacity keeps entries
      await cache.set('c', 3);
      await cache.set('d', 4);
      await cache.set('e', 5);
      expect(await cache.has('a')).toBe(true);
    });

    test('preserves existing options when partially updating', async () => {
      const cache = new CacheManager({ enabled: true, maxSize: 5, defaultTTL: 60000, keyPrefix: 'p_' });
      await cache.set('k', 'v');

      cache.updateConfig({ maxSize: 50 });

      // keyPrefix/defaultTTL survived the partial update
      expect(await cache.get('k')).toEqual('v');
    });
  });
});
