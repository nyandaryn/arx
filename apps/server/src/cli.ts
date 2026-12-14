/**
 * Admin CLI, run on the server next to the data directory: `bun run admin <command>`.
 * It opens the same SQLite database as the running server (WAL allows both).
 *
 *   invite [--days N] [--note TEXT]   create a one-time registration code
 *   invites                           list invite codes (hashes are not reversible: codes are shown once)
 *   users                             list accounts
 *   reset-2fa <email>                 turn off two-factor login for an account that lost its device
 *   logout <email>                    end every session of an account
 *   delete-user <email> --yes         delete an account and its vault
 *   cluster-secret                    print a new secret for ARX_CLUSTER_SECRET
 *   cluster                           list the cluster's nodes and when this node last heard from them
 *   cluster-remove <url>              take a node out of the cluster, on every node
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.ts';
import { openDatabase, Store } from './db.ts';
import { newInviteCode, sha256Hex } from './secrets.ts';

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    days: { type: 'string', default: '7' },
    note: { type: 'string' },
    yes: { type: 'boolean', default: false },
  },
});

const [command, arg] = positionals;
if (command === 'cluster-secret') {
  // Needs no database: this comes first, while the cluster is still being planned.
  console.log(randomBytes(32).toString('base64url'));
  process.exit(0);
}
const config = loadConfig();
const dbPath = join(config.dataDir, 'arx.db');
if (!existsSync(dbPath)) fail(`no database at ${dbPath} (start the server once, or set ARX_DATA_DIR)`);
const store = new Store(openDatabase(dbPath));
const now = new Date();

function userOrFail(email: string | undefined) {
  if (!email) fail('e-mail required');
  const user = store.userByEmail(email.trim().toLowerCase());
  if (!user) fail(`no account ${email}`);
  return user;
}

switch (command) {
  case 'invite': {
    const days = Number(values.days);
    if (!Number.isFinite(days) || days <= 0) fail('--days must be positive');
    const code = newInviteCode();
    const expires = new Date(now.getTime() + days * 86400_000);
    store.insertInvite(sha256Hex(code), values.note ?? null, now.toISOString(), expires.toISOString());
    console.log(code);
    console.error(`valid until ${expires.toISOString()}`);
    break;
  }
  case 'invites':
    console.table(store.listInvites());
    break;
  case 'users':
    console.table(
      store.listUsers().map((u) => ({
        email: u.email,
        created: u.created_at,
        items: u.items,
        sessions: u.sessions,
        '2fa': u.totp_enabled === 1,
        sizeKB: Math.round(u.vault_chars / 1024),
      })),
    );
    break;
  case 'reset-2fa': {
    const user = userOrFail(arg);
    store.setTotp(user.id, { secret: null, enabled: false, recoveryHash: null, now: now.toISOString() });
    store.event('two_factor_reset_by_admin', user.id, null, null, now.toISOString());
    console.log(`two-factor login is off for ${user.email}`);
    break;
  }
  case 'logout': {
    const user = userOrFail(arg);
    const n = store.deleteOtherSessions(user.id, null);
    store.event('sessions_revoked_by_admin', user.id, null, { count: n }, now.toISOString());
    console.log(`${n} session(s) ended`);
    break;
  }
  case 'delete-user': {
    const user = userOrFail(arg);
    if (!values.yes) fail(`this deletes ${user.email} and the whole vault; repeat with --yes`);
    store.deleteUser(user.id);
    store.event('account_deleted_by_admin', user.id, null, { email: user.email }, now.toISOString());
    console.log(`deleted ${user.email}`);
    break;
  }
  case 'cluster': {
    const heard = new Map(store.peerCursors().map((c) => [c.node_id, c]));
    console.table(
      [...store.nodesByUrl().values()].map((n) => ({
        url: n.url,
        id: n.id,
        self: n.id === store.nodeId,
        removed: n.removed === 1,
        lastPull: heard.get(n.id)?.last_seen ?? null,
      })),
    );
    console.log(`this node: ${store.nodeId}, change feed at ${store.head()}`);
    break;
  }
  case 'cluster-remove': {
    if (!arg) fail('node address required');
    if (!store.removeNode(arg.replace(/\/+$/, ''))) fail(`no node ${arg}`);
    console.log(`${arg} is out of the cluster; stop its server, or it keeps serving its own copy`);
    break;
  }
  default:
    console.log(
      'usage: bun run admin <invite|invites|users|reset-2fa|logout|delete-user|cluster-secret|cluster|cluster-remove> [...]',
    );
    process.exit(command ? 1 : 0);
}
