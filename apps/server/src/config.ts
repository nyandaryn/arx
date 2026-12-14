import { resolve } from 'node:path';

export type SignupMode = 'open' | 'invite' | 'closed';

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  /** Built web vault (`bun run build:web`); `null` disables static serving. */
  webDir: string | null;
  signup: SignupMode;
  /** Take the client IP from `CF-Connecting-IP` / `X-Forwarded-For` (behind Cloudflare Tunnel or a proxy). */
  trustProxy: boolean;
  /** Public https URL, if any: enables HSTS. */
  publicUrl: string | null;
  production: boolean;
  /** Replication with other nodes (docs/ARCHITECTURE.md, «Кластер»); `null` runs a single server. */
  cluster: ClusterConfig | null;
}

export interface ClusterConfig {
  /** Shared by every node: authenticates and encrypts their traffic. */
  secret: string;
  /** This node's public address: what peers and clients use to reach it. */
  url: string;
  /** Addresses to join through. Other members are learned from them. */
  peers: string[];
}

export class ConfigError extends Error {}

export type Env = Record<string, string | undefined>;

const REPO_ROOT = resolve(import.meta.dir, '../../..');

function loadCluster(env: Env, publicUrl: string | null): ClusterConfig | null {
  const secret = env.ARX_CLUSTER_SECRET ?? '';
  const peers = (env.ARX_CLUSTER_PEERS ?? '')
    .split(',')
    .map((p) => p.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (!secret) {
    if (peers.length > 0) throw new ConfigError('ARX_CLUSTER_PEERS needs ARX_CLUSTER_SECRET');
    return null;
  }
  if (secret.length < 32) throw new ConfigError('ARX_CLUSTER_SECRET must be at least 32 characters');
  if (!publicUrl) throw new ConfigError('a cluster node needs ARX_PUBLIC_URL: peers reach it there');
  if (new URL(publicUrl).origin !== publicUrl) {
    throw new ConfigError('ARX_PUBLIC_URL of a cluster node must be a bare origin, without a path');
  }
  for (const peer of peers) {
    if (!URL.canParse(peer) || !/^https?:\/\//.test(peer)) {
      throw new ConfigError(`ARX_CLUSTER_PEERS: ${peer} is not an http(s) URL`);
    }
  }
  return { secret, url: publicUrl, peers };
}

export function loadConfig(env: Env = process.env): Config {
  const port = Number(env.ARX_PORT ?? 4090);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new ConfigError('ARX_PORT must be a port number');
  const signup = (env.ARX_SIGNUP ?? 'invite') as SignupMode;
  if (!['open', 'invite', 'closed'].includes(signup))
    throw new ConfigError('ARX_SIGNUP must be open, invite or closed');
  const webDir = env.ARX_WEB_DIR === '' ? null : resolve(env.ARX_WEB_DIR ?? `${REPO_ROOT}/apps/web/dist`);
  const publicUrl = env.ARX_PUBLIC_URL?.replace(/\/+$/, '') || null;
  if (publicUrl && !/^https?:\/\//.test(publicUrl))
    throw new ConfigError('ARX_PUBLIC_URL must be an http(s) URL');
  return {
    cluster: loadCluster(env, publicUrl),
    host: env.ARX_HOST ?? '127.0.0.1',
    port,
    dataDir: resolve(env.ARX_DATA_DIR ?? `${REPO_ROOT}/data`),
    webDir,
    signup,
    trustProxy: env.ARX_TRUST_PROXY === '1' || env.ARX_TRUST_PROXY === 'true',
    publicUrl,
    production: env.NODE_ENV === 'production',
  };
}
