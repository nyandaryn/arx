/**
 * Replication without a master: what travels between nodes and how a node merges it.
 *
 * Every replicated row has a place in its node's change feed (`seq`). A peer pulls the rows after its cursor
 * and merges each into its own database. A row the merge changes gets a new `seq` here, so it travels on to
 * further nodes; a row it does not change stops, which ends the exchange.
 *
 * Merging must converge: nodes that have seen the same rows hold the same state, whatever the order. The
 * rules, per table:
 *
 * - items: a later epoch of the user key beats an earlier one (old ciphertext can no longer be decrypted).
 *   Within an epoch, version vectors tell a later edit from a concurrent one. Of two concurrent edits the
 *   later version wins, and the other is kept in `item_conflicts`: a client saves it as a copy, so nothing
 *   is overwritten silently.
 * - users: the password with the key (highest key epoch, then version) and the 2FA state (highest version)
 *   are merged as separate groups. Two nodes that accepted the same e-mail during a split keep the older
 *   account under it and rename the other.
 * - sessions: only ever extended, until a tombstone or a password change. A session lives only at the
 *   user's current `auth_version`; every node drops the others on its own, so that needs no tombstones, and
 *   a session opened on the losing side of two concurrent password changes goes too.
 * - deleted sessions and accounts: tombstones win over everything.
 */
import type { RestoreItemsRequest, VersionVector } from '@arx/shared';
import { z } from 'zod';
import {
  type ConflictRow,
  encodeVector,
  type InviteRow,
  type ItemRow,
  type NodeRow,
  type SessionRow,
  type Store,
  type TombstoneRow,
  type UserRow,
  VERSION_SCALE,
} from './db.ts';

/** Bumped when nodes of different versions can no longer understand each other's pages. */
export const PROTOCOL = 1;
/** How far ahead of this node a version handed in by a client may claim to be. */
const MAX_CLOCK_AHEAD_MS = 15 * 60_000;

const PAGE_ROWS = 500;
const PAGE_CHARS = 8 * 1024 * 1024;

const Version = z.number().int().nonnegative();
const Text = z.string();
const Nullable = z.string().nullable();

const UserChange = z.object({
  id: Text,
  email: Text,
  auth_hash: Text,
  kdf: Text,
  salt: Text,
  protected_user_key: Text,
  auth_version: Version,
  key_epoch: Version,
  totp_secret: Nullable,
  totp_enabled: z.number().int(),
  totp_last_step: z.number().int().nullable(),
  totp_version: Version,
  recovery_hash: Nullable,
  created_at: Text,
  updated_at: Text,
});
const SessionChange = z.object({
  id: Text,
  user_id: Text,
  token_hash: Text,
  device_name: Text,
  device_type: z.enum(['web', 'extension', 'cli']),
  ip: Nullable,
  user_agent: Nullable,
  created_at: Text,
  last_used_at: Text,
  expires_at: Text,
  auth_version: Version,
});
const ItemChange = z.object({
  user_id: Text,
  id: Text,
  revision: Version,
  data: Nullable,
  created_at: Text,
  updated_at: Text,
  key_epoch: Version,
  vv: Text,
});
const ConflictChange = z.object({
  user_id: Text,
  item_id: Text,
  revision: Version,
  data: Nullable,
  key_epoch: Version,
  created_at: Text,
});
const InviteChange = z.object({
  code_hash: Text,
  note: Nullable,
  created_at: Text,
  expires_at: Text,
  used_at: Nullable,
  used_by: Nullable,
});
const TombstoneChange = z.object({ kind: z.enum(['session', 'user']), id: Text });
const NodeChange = z.object({ id: Text, url: Text, version: Version, removed: z.number().int() });

export const ChangePage = z.object({
  protocol: z.literal(PROTOCOL),
  /** The node that answered. */
  node: NodeChange,
  /** Pass as `since` to get the next page. */
  next: z.number().int().nonnegative(),
  more: z.boolean(),
  users: z.array(UserChange),
  sessions: z.array(SessionChange),
  items: z.array(ItemChange),
  conflicts: z.array(ConflictChange),
  invites: z.array(InviteChange),
  tombstones: z.array(TombstoneChange),
  nodes: z.array(NodeChange),
});
export type ChangePage = z.infer<typeof ChangePage>;

function withoutSeq<T extends { seq: number }>(row: T): Omit<T, 'seq'> {
  const { seq: _, ...rest } = row;
  return rest;
}

function userChange(u: UserRow): z.infer<typeof UserChange> {
  // The vault cursor and size are this node's own.
  const { seq: _s, revision: _r, vault_chars: _v, ...rest } = u;
  return rest;
}

type FeedRow =
  | { seq: number; kind: 'user'; row: UserRow }
  | { seq: number; kind: 'session'; row: SessionRow }
  | { seq: number; kind: 'item'; row: ItemRow }
  | { seq: number; kind: 'conflict'; row: ConflictRow }
  | { seq: number; kind: 'invite'; row: InviteRow }
  | { seq: number; kind: 'tombstone'; row: TombstoneRow }
  | { seq: number; kind: 'node'; row: NodeRow };

/** Feed rows after `from` up to `to`, in order, at most `limit` per table (`-1`: all). */
function feedRows(store: Store, from: number, to: number, limit: number): FeedRow[] {
  const read = <T>(table: string) =>
    store.db
      .query<T & { seq: number }, [number, number, number]>(
        `SELECT * FROM ${table} WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?`,
      )
      .all(from, to, limit);
  return [
    ...read<UserRow>('users').map((row): FeedRow => ({ seq: row.seq, kind: 'user', row })),
    ...read<SessionRow>('sessions').map((row): FeedRow => ({ seq: row.seq, kind: 'session', row })),
    ...read<ItemRow>('items').map((row): FeedRow => ({ seq: row.seq, kind: 'item', row })),
    ...read<ConflictRow>('item_conflicts').map((row): FeedRow => ({ seq: row.seq, kind: 'conflict', row })),
    ...read<InviteRow>('invites').map((row): FeedRow => ({ seq: row.seq, kind: 'invite', row })),
    ...read<TombstoneRow>('tombstones').map((row): FeedRow => ({ seq: row.seq, kind: 'tombstone', row })),
    ...read<NodeRow>('nodes').map((row): FeedRow => ({ seq: row.seq, kind: 'node', row })),
  ].sort((a, b) => a.seq - b.seq);
}

/**
 * One page of the change feed after `since`: whole rows, in the order they were written. A key rotation is
 * never cut, however long: half a rotated vault is unreadable if the sender then dies, because the old
 * wrapped key is already replaced.
 */
export function readChanges(
  store: Store,
  self: NodeRow,
  since: number,
  limits = { rows: PAGE_ROWS, chars: PAGE_CHARS },
): ChangePage {
  return store.db.transaction(() => {
    const head = store.head();
    // A cursor from the future: this node's clock went back. Start the peer over.
    const from = since > head ? 0 : since;
    let rows = feedRows(store, from, head, limits.rows + 1);
    let end = head;
    let chars = 0;
    for (const [i, entry] of rows.entries()) {
      if (i >= limits.rows || (i > 0 && chars >= limits.chars)) {
        end = store.atomicEnd((rows[i - 1] as FeedRow).seq);
        rows = feedRows(store, from, end, -1);
        break;
      }
      if (entry.kind === 'item' || entry.kind === 'conflict') chars += entry.row.data?.length ?? 0;
    }

    const page: ChangePage = {
      protocol: PROTOCOL,
      node: withoutSeq(self),
      next: end,
      more: end < head,
      users: [],
      sessions: [],
      items: [],
      conflicts: [],
      invites: [],
      tombstones: [],
      nodes: [],
    };
    const owners = new Set<string>();
    for (const entry of rows) {
      switch (entry.kind) {
        case 'user':
          page.users.push(userChange(entry.row));
          break;
        case 'session':
          owners.add(entry.row.user_id);
          page.sessions.push(withoutSeq(entry.row));
          break;
        case 'item':
          owners.add(entry.row.user_id);
          page.items.push(withoutSeq(entry.row));
          break;
        case 'conflict':
          owners.add(entry.row.user_id);
          page.conflicts.push(withoutSeq(entry.row));
          break;
        case 'invite':
          page.invites.push(withoutSeq(entry.row));
          break;
        case 'tombstone':
          page.tombstones.push({ kind: entry.row.kind, id: entry.row.id });
          break;
        case 'node':
          page.nodes.push(withoutSeq(entry.row));
          break;
      }
    }
    // A row can come before its owner in the feed (the owner's row moves on every change of it), so the
    // owner always travels along.
    const present = new Set(page.users.map((u) => u.id));
    for (const id of owners) {
      const user = present.has(id) ? null : store.userById(id);
      if (user) page.users.push(userChange(user));
    }
    return page;
  })();
}

export interface MergeStats {
  applied: number;
  conflicts: number;
  /** Some account got a new user key, so this page must also travel on in one piece. */
  rotated: boolean;
}

function compareVectors(a: VersionVector, b: VersionVector): 'equal' | 'before' | 'after' | 'concurrent' {
  let less = false;
  let more = false;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[key] ?? 0;
    const y = b[key] ?? 0;
    if (x < y) less = true;
    if (x > y) more = true;
  }
  if (less && more) return 'concurrent';
  if (less) return 'before';
  return more ? 'after' : 'equal';
}

function mergeVectors(a: VersionVector, b: VersionVector): VersionVector {
  const merged = { ...a };
  for (const [key, value] of Object.entries(b)) merged[key] = Math.max(merged[key] ?? 0, value);
  return merged;
}

/** A total order on content with equal versions, so both nodes pick the same winner. */
function laterThan(
  a: { revision: number; data: string | null },
  b: { revision: number; data: string | null },
): boolean {
  if (a.revision !== b.revision) return a.revision > b.revision;
  return (a.data ?? '') > (b.data ?? '');
}

function mergeItem(store: Store, inc: z.infer<typeof ItemChange>, stats: MergeStats): void {
  const user = store.userById(inc.user_id);
  if (!user) return;
  store.observeVersion(inc.revision);
  // Written under a key that was replaced meanwhile; nobody can decrypt it any more.
  if (inc.key_epoch < user.key_epoch) return;
  const local = store.item(inc.user_id, inc.id);
  const apply = (row: Omit<ItemRow, 'seq'>) => {
    store.putItem({ ...row, seq: 0, created_at: local?.created_at ?? row.created_at });
    stats.applied++;
  };
  if (!local || inc.key_epoch > local.key_epoch) {
    apply(inc);
    return;
  }
  if (inc.key_epoch < local.key_epoch) return;

  const theirs = JSON.parse(inc.vv) as VersionVector;
  const ours = JSON.parse(local.vv) as VersionVector;
  const relation = compareVectors(ours, theirs);
  if (relation === 'before') {
    apply(inc);
    return;
  }
  if (relation === 'after') return;
  if (relation === 'equal') {
    if (laterThan(inc, local)) apply(inc);
    return;
  }

  const [winner, loser] = laterThan(inc, local) ? [inc, local] : [local, inc];
  if (
    loser.data !== null &&
    loser.data !== winner.data &&
    !store.conflict(inc.user_id, inc.id, loser.revision)
  ) {
    store.putConflict({
      user_id: inc.user_id,
      item_id: inc.id,
      revision: loser.revision,
      data: loser.data,
      key_epoch: loser.key_epoch,
      created_at: new Date(store.now()).toISOString(),
    });
    store.event(
      'replication_conflict',
      inc.user_id,
      null,
      { item: inc.id },
      new Date(store.now()).toISOString(),
    );
    stats.conflicts++;
  }
  apply({
    user_id: winner.user_id,
    id: winner.id,
    revision: winner.revision,
    data: winner.data,
    created_at: winner.created_at,
    updated_at: winner.updated_at,
    key_epoch: winner.key_epoch,
    vv: encodeVector(mergeVectors(ours, theirs)),
  });
}

function mergeConflict(store: Store, inc: z.infer<typeof ConflictChange>, stats: MergeStats): void {
  const user = store.userById(inc.user_id);
  if (!user || inc.key_epoch < user.key_epoch) return;
  const local = store.conflict(inc.user_id, inc.item_id, inc.revision);
  // Resolved anywhere means resolved everywhere.
  if (local && (local.data === null || inc.data !== null)) return;
  store.putConflict(inc);
  stats.applied++;
}

/** ISO-8601 timestamps in one format compare as text. */
function laterIso(a: string, b: string): string {
  return a > b ? a : b;
}

const CONFLICT_PREFIX = 'conflict-';

/** Where an account goes when it loses its e-mail to an older one. The same on every node. */
function conflictEmail(user: { id: string; email: string }): string {
  return `${CONFLICT_PREFIX}${user.id.slice(0, 8)}+${user.email}`;
}

function olderThan(a: { created_at: string; id: string }, b: { created_at: string; id: string }): boolean {
  return a.created_at === b.created_at ? a.id < b.id : a.created_at < b.created_at;
}

function writeUser(
  store: Store,
  row: Omit<UserRow, 'seq' | 'revision' | 'vault_chars'>,
  isNew: boolean,
): void {
  const params = {
    id: row.id,
    email: row.email,
    auth_hash: row.auth_hash,
    kdf: row.kdf,
    salt: row.salt,
    protected_user_key: row.protected_user_key,
    auth_version: row.auth_version,
    key_epoch: row.key_epoch,
    totp_secret: row.totp_secret,
    totp_enabled: row.totp_enabled,
    totp_last_step: row.totp_last_step,
    totp_version: row.totp_version,
    recovery_hash: row.recovery_hash,
    created_at: row.created_at,
    updated_at: row.updated_at,
    seq: store.nextSeq(),
  };
  if (isNew) {
    store.db
      .query(
        `INSERT INTO users (id, email, auth_hash, kdf, salt, protected_user_key, auth_version, key_epoch,
           totp_secret, totp_enabled, totp_last_step, totp_version, recovery_hash, created_at, updated_at, seq)
         VALUES ($id, $email, $auth_hash, $kdf, $salt, $protected_user_key, $auth_version, $key_epoch,
           $totp_secret, $totp_enabled, $totp_last_step, $totp_version, $recovery_hash, $created_at,
           $updated_at, $seq)`,
      )
      .run(params);
    return;
  }
  store.db
    .query(
      `UPDATE users SET email = $email, auth_hash = $auth_hash, kdf = $kdf, salt = $salt,
         protected_user_key = $protected_user_key, auth_version = $auth_version, key_epoch = $key_epoch,
         totp_secret = $totp_secret, totp_enabled = $totp_enabled, totp_last_step = $totp_last_step,
         totp_version = $totp_version, recovery_hash = $recovery_hash, created_at = $created_at,
         updated_at = $updated_at, seq = $seq
       WHERE id = $id`,
    )
    .run(params);
}

function mergeUser(store: Store, inc: z.infer<typeof UserChange>, stats: MergeStats): void {
  if (store.hasTombstone('user', inc.id)) return;
  store.observeVersion(Math.max(inc.auth_version, inc.totp_version, inc.key_epoch));
  const local = store.userById(inc.id);

  if (!local) {
    const clash = store.userByEmail(inc.email);
    let email = inc.email;
    if (clash) {
      // Two nodes accepted this e-mail while they could not talk.
      if (olderThan(clash, inc)) {
        email = conflictEmail(inc);
      } else {
        writeUser(store, { ...clash, email: conflictEmail(clash) }, false);
      }
      store.event(
        'replication_email_clash',
        inc.id,
        null,
        { email: inc.email },
        new Date(store.now()).toISOString(),
      );
    }
    writeUser(store, { ...inc, email }, true);
    if (inc.key_epoch > 0) stats.rotated = true;
    stats.applied++;
    return;
  }

  const authLater =
    inc.key_epoch !== local.key_epoch
      ? inc.key_epoch > local.key_epoch
      : inc.auth_version !== local.auth_version
        ? inc.auth_version > local.auth_version
        : inc.auth_hash > local.auth_hash;
  const totpLater =
    inc.totp_version !== local.totp_version
      ? inc.totp_version > local.totp_version
      : (inc.totp_secret ?? '') > (local.totp_secret ?? '');
  const sameTotp = inc.totp_version === local.totp_version && inc.totp_secret === local.totp_secret;

  const merged = { ...local };
  if (authLater) {
    merged.auth_hash = inc.auth_hash;
    merged.kdf = inc.kdf;
    merged.salt = inc.salt;
    merged.protected_user_key = inc.protected_user_key;
    merged.auth_version = inc.auth_version;
    merged.key_epoch = inc.key_epoch;
  }
  if (totpLater) {
    merged.totp_secret = inc.totp_secret;
    merged.totp_enabled = inc.totp_enabled;
    merged.recovery_hash = inc.recovery_hash;
    merged.totp_version = inc.totp_version;
    merged.totp_last_step = inc.totp_last_step;
  } else if (sameTotp && inc.totp_last_step !== null) {
    merged.totp_last_step = Math.max(local.totp_last_step ?? 0, inc.totp_last_step);
  }
  // E-mails never change except by losing a clash.
  if (inc.email !== local.email && inc.email.startsWith(CONFLICT_PREFIX)) merged.email = inc.email;

  const changed =
    authLater || totpLater || merged.totp_last_step !== local.totp_last_step || merged.email !== local.email;
  if (!changed) return;
  writeUser(store, { ...merged, updated_at: laterIso(inc.updated_at, local.updated_at) }, false);
  if (merged.key_epoch > local.key_epoch) stats.rotated = true;
  if (authLater) {
    store.db
      .query('DELETE FROM sessions WHERE user_id = ? AND auth_version <> ?')
      .run(inc.id, merged.auth_version);
  }
  stats.applied++;
}

function mergeSession(store: Store, inc: z.infer<typeof SessionChange>, stats: MergeStats): void {
  if (store.hasTombstone('session', inc.id)) return;
  const user = store.userById(inc.user_id);
  if (!user || inc.auth_version !== user.auth_version) return;
  if (Date.parse(inc.expires_at) <= store.now()) return;
  const local = store.sessionById(inc.id);
  if (!local) {
    store.putSession({ ...inc, seq: 0 });
    stats.applied++;
    return;
  }
  const later = inc.last_used_at > local.last_used_at;
  const merged: SessionRow = {
    ...local,
    ip: later ? inc.ip : local.ip,
    last_used_at: later ? inc.last_used_at : local.last_used_at,
    expires_at: laterIso(inc.expires_at, local.expires_at),
    auth_version: inc.auth_version,
  };
  if (
    merged.last_used_at === local.last_used_at &&
    merged.expires_at === local.expires_at &&
    merged.auth_version === local.auth_version
  ) {
    return;
  }
  store.putSession(merged);
  stats.applied++;
}

function mergeInvite(store: Store, inc: z.infer<typeof InviteChange>, stats: MergeStats): void {
  const local = store.invite(inc.code_hash);
  if (local) {
    // Used anywhere means used everywhere; the first use is the one that counts.
    if (!inc.used_at || (local.used_at && local.used_at <= inc.used_at)) return;
  }
  store.putInvite(inc);
  stats.applied++;
}

function mergeTombstone(store: Store, inc: z.infer<typeof TombstoneChange>, stats: MergeStats): void {
  if (store.hasTombstone(inc.kind, inc.id)) return;
  store.addTombstone(inc.kind, inc.id);
  store.db.query(`DELETE FROM ${inc.kind === 'user' ? 'users' : 'sessions'} WHERE id = ?`).run(inc.id);
  stats.applied++;
}

function mergeNode(store: Store, inc: z.infer<typeof NodeChange>, stats: MergeStats): void {
  store.observeVersion(inc.version);
  const local = store.node(inc.id);
  if (local && local.version >= inc.version) return;
  store.putNode(inc);
  stats.applied++;
}

/** Whatever a finished exchange left behind under a replaced user key can never be decrypted. */
function dropStaleEpochs(store: Store): void {
  const stale = 'key_epoch < (SELECT u.key_epoch FROM users u WHERE u.id = user_id)';
  const gone = store.db
    .query<{ user_id: string; id: string }, []>(
      `DELETE FROM items WHERE data IS NOT NULL AND ${stale} RETURNING user_id, id`,
    )
    .all();
  store.db.query(`DELETE FROM item_conflicts WHERE ${stale}`).run();
  const at = new Date(store.now()).toISOString();
  for (const userId of new Set(gone.map((g) => g.user_id))) {
    const count = gone.filter((g) => g.user_id === userId).length;
    store.refreshVaultSize(userId);
    store.event('replication_stale_items_dropped', userId, null, { count }, at);
  }
}

/**
 * Versions an account's client saved from a node that failed: the same merge as if they had come from there.
 * The epoch cannot be ahead of the account's, and the clock not ahead of this node's: the version would
 * otherwise outrank everything, and the clock is shared by all accounts.
 */
export function mergeRestored(store: Store, user: UserRow, items: RestoreItemsRequest['items']): number {
  const stats: MergeStats = { applied: 0, conflicts: 0, rotated: false };
  const latest = (store.now() + MAX_CLOCK_AHEAD_MS) * VERSION_SCALE;
  store.db.transaction(() => {
    for (const item of items) {
      if (item.keyEpoch > user.key_epoch || item.revision > latest) continue;
      mergeItem(
        store,
        {
          user_id: user.id,
          id: item.id,
          revision: item.revision,
          data: item.data,
          created_at: item.updatedAt,
          updated_at: item.updatedAt,
          key_epoch: item.keyEpoch,
          vv: encodeVector(item.vv),
        },
        stats,
      );
    }
    if (stats.applied > 0) store.refreshVaultSize(user.id);
  })();
  return stats.conflicts;
}

/** Remembers a node without taking anything else from it. */
export function learnNode(store: Store, node: ChangePage['node']): void {
  store.db.transaction(() => mergeNode(store, node, { applied: 0, conflicts: 0, rotated: false }))();
}

/** Merges one page in one transaction and moves the cursor of the node it came from. */
export function applyChanges(store: Store, page: ChangePage): MergeStats {
  const stats: MergeStats = { applied: 0, conflicts: 0, rotated: false };
  store.db.transaction(() => {
    const before = store.head();
    mergeNode(store, page.node, stats);
    for (const row of page.nodes) mergeNode(store, row, stats);
    // Tombstones first: an account deleted and registered again must not clash with its own past.
    for (const row of page.tombstones) mergeTombstone(store, row, stats);
    for (const row of page.users) mergeUser(store, row, stats);
    for (const row of page.sessions) mergeSession(store, row, stats);
    for (const row of page.items) mergeItem(store, row, stats);
    for (const row of page.conflicts) mergeConflict(store, row, stats);
    for (const row of page.invites) mergeInvite(store, row, stats);
    for (const userId of new Set(page.items.map((i) => i.user_id))) {
      if (store.userById(userId)) store.refreshVaultSize(userId);
    }
    if (!page.more && stats.applied > 0) dropStaleEpochs(store);
    if (stats.rotated) store.addAtomicRange(before + 1, store.head());
    store.setPeerCursor(page.node.id, page.next);
  })();
  return stats;
}
