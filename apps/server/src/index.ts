/**
 * Server entry: `bun apps/server/src/index.ts` (systemd in production, `bun run dev` locally).
 * Binds loopback by default; publish it through a reverse proxy or Cloudflare Tunnel that terminates TLS.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createApp, SESSION_MAX_MS } from './app.ts';
import { ClusterNode, deriveClusterKey } from './cluster.ts';
import { ConfigError, loadConfig } from './config.ts';
import { openDatabase, Store } from './db.ts';
import { RateLimiter } from './ratelimit.ts';
import { loadOrCreateServerKey } from './secrets.ts';
import { VERSION } from './version.ts';

function clientIp(req: Request, socketIp: string | null, trustProxy: boolean): string | null {
  if (trustProxy) {
    const cf = req.headers.get('cf-connecting-ip');
    if (cf) return cf.trim();
    const fwd = req.headers.get('x-forwarded-for');
    if (fwd) return fwd.split(',')[0]?.trim() || socketIp;
  }
  return socketIp;
}

async function main() {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`config: ${e.message}`);
      process.exit(2);
    }
    throw e;
  }

  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const db = openDatabase(join(config.dataDir, 'arx.db'));
  const store = new Store(db);
  const limiter = new RateLimiter();
  const cluster = config.cluster
    ? await ClusterNode.create({ store, config: config.cluster, version: VERSION })
    : null;
  const app = createApp({
    config,
    store,
    limiter,
    // Nodes must answer prelogin alike, or comparing their fake salts would reveal who has an account.
    serverKey: config.cluster
      ? deriveClusterKey(config.cluster.secret, 'prelogin')
      : loadOrCreateServerKey(config.dataDir),
    version: VERSION,
    cluster,
  });

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: 64 * 1024 * 1024,
    fetch(req, srv) {
      return app.fetch(req, clientIp(req, srv.requestIP(req)?.address ?? null, config.trustProxy));
    },
  });

  const housekeeping = setInterval(() => {
    limiter.sweep();
    store.deleteExpiredSessions(new Date().toISOString());
    store.purgeTombstones(new Date(Date.now() - 2 * SESSION_MAX_MS).toISOString());
  }, 10 * 60_000);
  cluster?.start();

  console.log(
    JSON.stringify({
      t: new Date().toISOString(),
      event: 'started',
      version: VERSION,
      url: server.url.href,
      signup: config.signup,
      web: config.webDir,
      node: store.nodeId,
      cluster: config.cluster ? config.cluster.url : null,
    }),
  );

  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log(JSON.stringify({ t: new Date().toISOString(), event: 'stopping', signal }));
    clearInterval(housekeeping);
    cluster?.stop();
    await server.stop();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
}

await main();
