import { MemoryStorage, Vault } from '@arx/core';
import type { KdfParams } from '@arx/shared';
import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { openDatabase, Store } from '../src/db.ts';
import { RateLimiter } from '../src/ratelimit.ts';

export const FAST_KDF: KdfParams = { type: 'argon2id', iterations: 2, memoryKiB: 32 * 1024, parallelism: 1 };
export const SERVER = 'http://arx.test';

export function makeServer(over: Partial<Config> = {}) {
  const clock = { now: Date.now() };
  const config: Config = {
    host: '127.0.0.1',
    port: 0,
    dataDir: '/nonexistent',
    webDir: null,
    signup: 'open',
    trustProxy: false,
    publicUrl: null,
    production: false,
    cluster: null,
    ...over,
  };
  const store = new Store(openDatabase(':memory:'), () => clock.now);
  const limiter = new RateLimiter(() => clock.now);
  const app = createApp({
    config,
    store,
    limiter,
    serverKey: new Uint8Array(32).fill(7),
    version: 'test',
    now: () => clock.now,
    log: () => {},
  });
  const fetchFn = ((input: RequestInfo | URL, init?: RequestInit) =>
    app.fetch(new Request(input, init), '203.0.113.5')) as typeof fetch;
  return { app, store, config, clock, limiter, fetch: fetchFn };
}

export async function makeVault(server: ReturnType<typeof makeServer>, name = 'test') {
  return Vault.open({
    storage: new MemoryStorage(),
    device: { name, type: 'web' },
    defaultServerUrl: SERVER,
    fetch: server.fetch,
  });
}
