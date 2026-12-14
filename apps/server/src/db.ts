/** SQLite storage: schema migrations and the queries the routes need. */
import { Database } from 'bun:sqlite';
import type { DeviceType, KdfParams } from '@arx/shared';

const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    auth_hash TEXT NOT NULL,
    kdf TEXT NOT NULL,
    salt TEXT NOT NULL,
    protected_user_key TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0,
    vault_chars INTEGER NOT NULL DEFAULT 0,
    totp_secret TEXT,
    totp_enabled INTEGER NOT NULL DEFAULT 0,
    totp_last_step INTEGER,
    recovery_hash TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    device_name TEXT NOT NULL,
    device_type TEXT NOT NULL,
    ip TEXT,
    user_agent TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  CREATE TABLE items (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    data TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, id)
  );
  CREATE INDEX items_revision ON items(user_id, revision);
  CREATE TABLE invites (
    code_hash TEXT PRIMARY KEY,
    note TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    used_by TEXT
  );
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    type TEXT NOT NULL,
    ip TEXT,
    detail TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX events_user ON events(user_id, id);
  `,
  // Replication (docs/ARCHITECTURE.md, «Кластер»). Every replicated row gets a place in this node's change
  // feed (`seq`). Rows are numbered above every revision handed out so far, so a client's old sync cursor
  // simply fetches its vault once more.
  `
  CREATE TABLE node_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    node_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    version INTEGER NOT NULL
  );
  INSERT INTO node_state (id, node_id, seq, version)
    VALUES (1, lower(hex(randomblob(16))), (SELECT COALESCE(MAX(revision), 0) FROM users), 0);

  ALTER TABLE items ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE items ADD COLUMN key_epoch INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE items ADD COLUMN vv TEXT NOT NULL DEFAULT '{}';
  UPDATE items SET seq = rowid + (SELECT seq FROM node_state);
  UPDATE users SET revision = COALESCE((SELECT MAX(i.seq) FROM items i WHERE i.user_id = users.id), revision);
  UPDATE node_state SET seq = COALESCE((SELECT MAX(seq) FROM items), seq);
  DROP INDEX items_revision;
  CREATE INDEX items_user_seq ON items(user_id, seq);
  CREATE INDEX items_seq ON items(seq);

  ALTER TABLE users ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN key_epoch INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN totp_version INTEGER NOT NULL DEFAULT 0;
  UPDATE users SET seq = rowid + (SELECT seq FROM node_state);
  UPDATE node_state SET seq = COALESCE((SELECT MAX(seq) FROM users), seq);
  CREATE INDEX users_seq ON users(seq);

  ALTER TABLE sessions ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
  UPDATE sessions SET seq = rowid + (SELECT seq FROM node_state);
  UPDATE node_state SET seq = COALESCE((SELECT MAX(seq) FROM sessions), seq);
  CREATE INDEX sessions_seq ON sessions(seq);

  ALTER TABLE invites ADD COLUMN seq INTEGER NOT NULL DEFAULT 0;
  UPDATE invites SET seq = rowid + (SELECT seq FROM node_state);
  UPDATE node_state SET seq = COALESCE((SELECT MAX(seq) FROM invites), seq);
  CREATE INDEX invites_seq ON invites(seq);

  CREATE TABLE tombstones (
    kind TEXT NOT NULL,
    id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (kind, id)
  );
  CREATE INDEX tombstones_seq ON tombstones(seq);

  CREATE TABLE item_conflicts (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    data TEXT,
    key_epoch INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (user_id, item_id, revision)
  );
  CREATE INDEX item_conflicts_seq ON item_conflicts(seq);

  CREATE TABLE nodes (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    version INTEGER NOT NULL,
    removed INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL
  );
  CREATE INDEX nodes_seq ON nodes(seq);

  CREATE TABLE peer_cursors (
    node_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    last_seen TEXT
  );

  CREATE TABLE atomic_ranges (
    from_seq INTEGER NOT NULL,
    to_seq INTEGER NOT NULL,
    PRIMARY KEY (from_seq, to_seq)
  );
  `,
];

/**
 * A version is a hybrid logical clock: wall-clock milliseconds times this, plus a counter. It reads like a
 * timestamp, always grows on one node and always exceeds any version the node has seen from a peer.
 * It stays a safe integer until the year 2248.
 */
export const VERSION_SCALE = 1024;

export interface UserRow {
  id: string;
  email: string;
  auth_hash: string;
  kdf: string;
  salt: string;
  protected_user_key: string;
  revision: number;
  vault_chars: number;
  totp_secret: string | null;
  totp_enabled: number;
  totp_last_step: number | null;
  recovery_hash: string | null;
  created_at: string;
  updated_at: string;
  seq: number;
  /** Version of the password and key below; a session is valid only at this version or later. */
  auth_version: number;
  /** Version of the last key rotation; ciphertext of an older epoch can no longer be decrypted. */
  key_epoch: number;
  totp_version: number;
}

export interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  device_name: string;
  device_type: DeviceType;
  ip: string | null;
  user_agent: string | null;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  seq: number;
  auth_version: number;
}

export interface ItemRow {
  user_id: string;
  id: string;
  /** Version of this content. The same on every node, so it can be the client's `baseRevision`. */
  revision: number;
  data: string | null;
  created_at: string;
  updated_at: string;
  /** Place in this node's change feed; numbers differ between nodes. */
  seq: number;
  key_epoch: number;
  /** Version vector, JSON `{nodeId: revision}`: tells a later edit from a concurrent one. */
  vv: string;
}

export interface ConflictRow {
  user_id: string;
  item_id: string;
  revision: number;
  /** `null` once a client has turned it into a copy. */
  data: string | null;
  key_epoch: number;
  created_at: string;
  seq: number;
}

export interface InviteRow {
  code_hash: string;
  note: string | null;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  used_by: string | null;
  seq: number;
}

export interface TombstoneRow {
  kind: 'session' | 'user';
  id: string;
  seq: number;
  created_at: string;
}

export interface NodeRow {
  id: string;
  url: string;
  version: number;
  removed: number;
  seq: number;
}

export function openDatabase(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  db.run('PRAGMA journal_mode = WAL');
  db.run('PRAGMA synchronous = NORMAL');
  db.run('PRAGMA foreign_keys = ON');
  db.run('PRAGMA busy_timeout = 5000');
  migrate(db);
  return db;
}

/** For the test of upgrading a database that already has a schema. */
export const migrateForTest = (db: Database): void => migrate(db);

function migrate(db: Database): void {
  const { user_version: current } = db.query('PRAGMA user_version').get() as { user_version: number };
  if (current > MIGRATIONS.length) {
    throw new Error(`database schema ${current} is newer than this server (${MIGRATIONS.length})`);
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.run(MIGRATIONS[v] as string);
      db.run(`PRAGMA user_version = ${v + 1}`);
    })();
  }
}

/** Typed accessors. Every method is a single statement or one transaction. */
/** Sorted, so that the same version vector is the same text on every node. */
export function encodeVector(vv: Record<string, number>): string {
  return JSON.stringify(Object.fromEntries(Object.entries(vv).sort(([a], [b]) => (a < b ? -1 : 1))));
}

export class Store {
  readonly nodeId: string;
  /** Called on every write peers must learn about (possibly inside a transaction). */
  onChange: () => void = () => {};

  constructor(
    readonly db: Database,
    private readonly clock: () => number = Date.now,
  ) {
    const row = db.query<{ node_id: string }, []>('SELECT node_id FROM node_state').get();
    this.nodeId = row?.node_id as string;
    // Feed positions must never repeat, or a peer's cursor would skip new rows. A database restored from a
    // backup has forgotten the numbers it gave out since; numbering from the clock jumps over all of them.
    db.query('UPDATE node_state SET seq = MAX(seq, ?)').run(clock() * VERSION_SCALE);
  }

  now(): number {
    return this.clock();
  }

  // ------------------------------------------------------------------------------------- replication

  /** Next place in the change feed. Call in the transaction of the write it numbers. */
  nextSeq(): number {
    this.onChange();
    return (
      this.db.query<{ seq: number }, []>('UPDATE node_state SET seq = seq + 1 RETURNING seq').get() as {
        seq: number;
      }
    ).seq;
  }

  /** Next version: later than anything written or seen here, whatever the wall clock says. */
  nextVersion(): number {
    const wall = this.clock() * VERSION_SCALE;
    return (
      this.db
        .query<{ version: number }, [number]>(
          'UPDATE node_state SET version = MAX(version + 1, ?) RETURNING version',
        )
        .get(wall) as { version: number }
    ).version;
  }

  /** Remembers a peer's version, so that the next local write is later than it. */
  observeVersion(version: number): void {
    this.db.query('UPDATE node_state SET version = MAX(version, ?)').run(version);
  }

  head(): number {
    return (this.db.query<{ seq: number }, []>('SELECT seq FROM node_state').get() as { seq: number }).seq;
  }

  /** Marks feed positions that must reach a peer in one page (a key rotation). */
  addAtomicRange(fromSeq: number, toSeq: number): void {
    this.db.query('INSERT OR IGNORE INTO atomic_ranges (from_seq, to_seq) VALUES (?, ?)').run(fromSeq, toSeq);
  }

  /** Where a page that would end at `seq` must end instead, not to cut an atomic range. */
  atomicEnd(seq: number): number {
    let end = seq;
    for (;;) {
      const row = this.db
        .query<{ end: number | null }, [number, number]>(
          'SELECT MAX(to_seq) AS end FROM atomic_ranges WHERE from_seq <= ? AND to_seq > ?',
        )
        .get(end, end);
      if (!row?.end) return end;
      end = row.end;
    }
  }

  // ---------------------------------------------------------------------------------------- users

  userByEmail(email: string): UserRow | null {
    return this.db.query<UserRow, [string]>('SELECT * FROM users WHERE email = ?').get(email);
  }

  userById(id: string): UserRow | null {
    return this.db.query<UserRow, [string]>('SELECT * FROM users WHERE id = ?').get(id);
  }

  userCount(): number {
    return this.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM users').get()?.n ?? 0;
  }

  listUsers(): (UserRow & { items: number; sessions: number })[] {
    return this.db
      .query<UserRow & { items: number; sessions: number }, []>(
        `SELECT u.*,
           (SELECT COUNT(*) FROM items i WHERE i.user_id = u.id AND i.data IS NOT NULL) AS items,
           (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id) AS sessions
         FROM users u ORDER BY u.created_at`,
      )
      .all();
  }

  insertUser(u: {
    id: string;
    email: string;
    authHash: string;
    kdf: KdfParams;
    salt: string;
    protectedUserKey: string;
    now: string;
  }): void {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO users (id, email, auth_hash, kdf, salt, protected_user_key, created_at, updated_at, seq,
             auth_version)
           VALUES ($id, $email, $authHash, $kdf, $salt, $protectedUserKey, $now, $now, $seq, $authVersion)`,
        )
        .run({ ...u, kdf: JSON.stringify(u.kdf), seq: this.nextSeq(), authVersion: this.nextVersion() });
    })();
  }

  /**
   * Changes the master password; with `rotated`, the user key too. `keepSession` stays valid at the new
   * version. Delete the other sessions yourself; a peer drops whatever it still has of them on its own.
   */
  updatePassword(
    userId: string,
    v: {
      authHash: string;
      kdf: KdfParams;
      salt: string;
      protectedUserKey: string;
      now: string;
      keepSession: string;
      rotated?: boolean;
    },
  ): void {
    this.db.transaction(() => {
      const authVersion = this.nextVersion();
      this.db
        .query(
          `UPDATE users SET auth_hash = $authHash, kdf = $kdf, salt = $salt, protected_user_key = $protectedUserKey,
             updated_at = $now, auth_version = $authVersion, key_epoch = $keyEpoch, seq = $seq WHERE id = $userId`,
        )
        .run({
          authHash: v.authHash,
          kdf: JSON.stringify(v.kdf),
          salt: v.salt,
          protectedUserKey: v.protectedUserKey,
          now: v.now,
          authVersion,
          keyEpoch: v.rotated ? authVersion : (this.userById(userId)?.key_epoch ?? 0),
          seq: this.nextSeq(),
          userId,
        });
      this.db
        .query('UPDATE sessions SET auth_version = ?, seq = ? WHERE user_id = ? AND id = ?')
        .run(authVersion, this.nextSeq(), userId, v.keepSession);
    })();
  }

  setTotp(
    userId: string,
    v: { secret: string | null; enabled: boolean; recoveryHash: string | null; now: string },
  ) {
    this.db.transaction(() => {
      this.db
        .query(
          `UPDATE users SET totp_secret = $secret, totp_enabled = $enabled, recovery_hash = $recoveryHash,
             totp_last_step = NULL, updated_at = $now, totp_version = $version, seq = $seq WHERE id = $userId`,
        )
        .run({
          secret: v.secret,
          enabled: v.enabled ? 1 : 0,
          recoveryHash: v.recoveryHash,
          now: v.now,
          version: this.nextVersion(),
          seq: this.nextSeq(),
          userId,
        });
    })();
  }

  /** Records a used TOTP step; `false` if it (or a later one) was already used (replay). */
  useTotpStep(userId: string, step: number): boolean {
    return this.db.transaction(() => {
      const res = this.db
        .query(
          `UPDATE users SET totp_last_step = $step, seq = $seq
           WHERE id = $userId AND (totp_last_step IS NULL OR totp_last_step < $step)`,
        )
        .run({ userId, step, seq: this.nextSeq() });
      return res.changes === 1;
    })();
  }

  deleteUser(userId: string): void {
    this.db.transaction(() => {
      this.db.query('DELETE FROM users WHERE id = ?').run(userId);
      this.addTombstone('user', userId);
    })();
  }

  addTombstone(kind: TombstoneRow['kind'], id: string): void {
    this.db
      .query('INSERT OR IGNORE INTO tombstones (kind, id, seq, created_at) VALUES (?, ?, ?, ?)')
      .run(kind, id, this.nextSeq(), new Date(this.clock()).toISOString());
  }

  hasTombstone(kind: TombstoneRow['kind'], id: string): boolean {
    return this.db.query('SELECT 1 FROM tombstones WHERE kind = ? AND id = ?').get(kind, id) !== null;
  }

  /** Session tombstones outlive any session they could cancel; deleted accounts are remembered for good. */
  purgeTombstones(before: string): number {
    return this.db.query("DELETE FROM tombstones WHERE kind = 'session' AND created_at < ?").run(before)
      .changes;
  }

  // ------------------------------------------------------------------------------------- sessions

  insertSession(s: Omit<SessionRow, 'seq' | 'auth_version'>): void {
    this.db.transaction(() => {
      this.putSession({ ...s, seq: 0, auth_version: this.userById(s.user_id)?.auth_version ?? 0 });
    })();
  }

  /** Stores a session row under a fresh `seq`. */
  putSession(s: SessionRow): void {
    this.db
      .query(
        `INSERT INTO sessions (id, user_id, token_hash, device_name, device_type, ip, user_agent, created_at,
           last_used_at, expires_at, seq, auth_version)
         VALUES ($id, $user_id, $token_hash, $device_name, $device_type, $ip, $user_agent, $created_at,
           $last_used_at, $expires_at, $seq, $auth_version)
         ON CONFLICT (id) DO UPDATE SET ip = excluded.ip, last_used_at = excluded.last_used_at,
           expires_at = excluded.expires_at, seq = excluded.seq, auth_version = excluded.auth_version`,
      )
      .run({ ...s, seq: this.nextSeq() });
  }

  sessionById(id: string): SessionRow | null {
    return this.db.query<SessionRow, [string]>('SELECT * FROM sessions WHERE id = ?').get(id);
  }

  sessionByTokenHash(hash: string): SessionRow | null {
    return this.db.query<SessionRow, [string]>('SELECT * FROM sessions WHERE token_hash = ?').get(hash);
  }

  touchSession(id: string, lastUsedAt: string, expiresAt: string, ip: string | null): void {
    this.db.transaction(() => {
      this.db
        .query(
          'UPDATE sessions SET last_used_at = $lastUsedAt, expires_at = $expiresAt, ip = $ip, seq = $seq WHERE id = $id',
        )
        .run({ id, lastUsedAt, expiresAt, ip, seq: this.nextSeq() });
    })();
  }

  sessionsOf(userId: string): SessionRow[] {
    return this.db
      .query<SessionRow, [string]>('SELECT * FROM sessions WHERE user_id = ? ORDER BY last_used_at DESC')
      .all(userId);
  }

  deleteSession(userId: string, id: string): boolean {
    return this.db.transaction(() => {
      const gone =
        this.db.query('DELETE FROM sessions WHERE user_id = ? AND id = ?').run(userId, id).changes === 1;
      if (gone) this.addTombstone('session', id);
      return gone;
    })();
  }

  deleteOtherSessions(userId: string, keepId: string | null): number {
    return this.db.transaction(() => {
      const gone = this.db
        .query<{ id: string }, [string, string | null]>(
          'DELETE FROM sessions WHERE user_id = ? AND id IS NOT ? RETURNING id',
        )
        .all(userId, keepId);
      for (const { id } of gone) this.addTombstone('session', id);
      return gone.length;
    })();
  }

  /** Every node expires sessions on its own, so this needs no tombstones. */
  deleteExpiredSessions(now: string): number {
    return this.db.query('DELETE FROM sessions WHERE expires_at < ?').run(now).changes;
  }

  // ---------------------------------------------------------------------------------------- items

  item(userId: string, id: string): ItemRow | null {
    return this.db
      .query<ItemRow, [string, string]>('SELECT * FROM items WHERE user_id = ? AND id = ?')
      .get(userId, id);
  }

  liveItems(userId: string): ItemRow[] {
    return this.db
      .query<ItemRow, [string]>('SELECT * FROM items WHERE user_id = ? AND data IS NOT NULL ORDER BY seq')
      .all(userId);
  }

  itemsSince(userId: string, since: number): ItemRow[] {
    return this.db
      .query<ItemRow, [string, number]>('SELECT * FROM items WHERE user_id = ? AND seq > ? ORDER BY seq')
      .all(userId, since);
  }

  /**
   * A write from a client on this node: stamps a new version and puts the row into the change feed.
   * `outsideHistory` leaves it out of the version vector, so that two nodes writing the same content under
   * one id on their own (copies of a conflict) are not taken for a new conflict.
   */
  writeItem(
    userId: string,
    id: string,
    data: string | null,
    now: string,
    opts: { outsideHistory?: boolean } = {},
  ): ItemRow {
    return this.db.transaction(() => {
      const user = this.userById(userId);
      if (!user) throw new Error('user vanished');
      const existing = this.item(userId, id);
      const revision = this.nextVersion();
      return this.putItem({
        user_id: userId,
        id,
        revision,
        data,
        created_at: existing?.created_at ?? now,
        updated_at: now,
        seq: 0,
        key_epoch: user.key_epoch,
        vv: opts.outsideHistory
          ? '{}'
          : encodeVector({ ...(existing ? JSON.parse(existing.vv) : {}), [this.nodeId]: revision }),
      });
    })();
  }

  /** Stores a row under a fresh `seq` and moves the vault's sync cursor to it. */
  putItem(row: ItemRow): ItemRow {
    const stored = { ...row, seq: this.nextSeq() };
    this.db
      .query(
        `INSERT INTO items (user_id, id, revision, data, created_at, updated_at, seq, key_epoch, vv)
         VALUES ($user_id, $id, $revision, $data, $created_at, $updated_at, $seq, $key_epoch, $vv)
         ON CONFLICT (user_id, id) DO UPDATE SET revision = excluded.revision, data = excluded.data,
           updated_at = excluded.updated_at, seq = excluded.seq, key_epoch = excluded.key_epoch, vv = excluded.vv`,
      )
      .run({ ...stored });
    this.db
      .query('UPDATE users SET revision = ?, updated_at = ? WHERE id = ?')
      .run(stored.seq, stored.updated_at, stored.user_id);
    return stored;
  }

  /** The vault's sync cursor: where a client's next `since` should point. */
  vaultCursor(userId: string): number {
    return this.userById(userId)?.revision ?? 0;
  }

  // -------------------------------------------------------------------------------- item conflicts

  /** Versions that lost to a concurrent edit on another node, until a client saves them as copies. */
  pendingConflicts(userId: string): ConflictRow[] {
    return this.db
      .query<ConflictRow, [string]>(
        'SELECT * FROM item_conflicts WHERE user_id = ? AND data IS NOT NULL ORDER BY seq',
      )
      .all(userId);
  }

  conflict(userId: string, itemId: string, revision: number): ConflictRow | null {
    return this.db
      .query<ConflictRow, [string, string, number]>(
        'SELECT * FROM item_conflicts WHERE user_id = ? AND item_id = ? AND revision = ?',
      )
      .get(userId, itemId, revision);
  }

  /** Stores a conflict row under a fresh `seq`. */
  putConflict(row: Omit<ConflictRow, 'seq'>): void {
    this.db
      .query(
        `INSERT INTO item_conflicts (user_id, item_id, revision, data, key_epoch, created_at, seq)
         VALUES ($user_id, $item_id, $revision, $data, $key_epoch, $created_at, $seq)
         ON CONFLICT (user_id, item_id, revision) DO UPDATE SET data = excluded.data, seq = excluded.seq`,
      )
      .run({
        user_id: row.user_id,
        item_id: row.item_id,
        revision: row.revision,
        data: row.data,
        key_epoch: row.key_epoch,
        created_at: row.created_at,
        seq: this.nextSeq(),
      });
  }

  /** `false` if there is no such pending conflict. */
  resolveConflict(userId: string, itemId: string, revision: number): boolean {
    return this.db.transaction(() => {
      const row = this.conflict(userId, itemId, revision);
      if (!row || row.data === null) return false;
      this.putConflict({ ...row, data: null });
      return true;
    })();
  }

  /** Recomputes the stored size of a vault (quota). Call inside a transaction after writes. */
  refreshVaultSize(userId: string): number {
    const row = this.db
      .query<{ chars: number; count: number }, [string]>(
        'SELECT COALESCE(SUM(LENGTH(data)), 0) AS chars, COUNT(data) AS count FROM items WHERE user_id = ?',
      )
      .get(userId);
    this.db.query('UPDATE users SET vault_chars = ? WHERE id = ?').run(row?.chars ?? 0, userId);
    return row?.chars ?? 0;
  }

  liveItemCount(userId: string): number {
    return (
      this.db
        .query<{ n: number }, [string]>(
          'SELECT COUNT(*) AS n FROM items WHERE user_id = ? AND data IS NOT NULL',
        )
        .get(userId)?.n ?? 0
    );
  }

  // -------------------------------------------------------------------------------------- invites

  insertInvite(codeHash: string, note: string | null, now: string, expiresAt: string): void {
    this.db.transaction(() => {
      this.db
        .query('INSERT INTO invites (code_hash, note, created_at, expires_at, seq) VALUES (?, ?, ?, ?, ?)')
        .run(codeHash, note, now, expiresAt, this.nextSeq());
    })();
  }

  invite(codeHash: string): InviteRow | null {
    return this.db.query<InviteRow, [string]>('SELECT * FROM invites WHERE code_hash = ?').get(codeHash);
  }

  /** Stores an invite row under a fresh `seq`. */
  putInvite(row: Omit<InviteRow, 'seq'>): void {
    this.db
      .query(
        `INSERT INTO invites (code_hash, note, created_at, expires_at, used_at, used_by, seq)
         VALUES ($code_hash, $note, $created_at, $expires_at, $used_at, $used_by, $seq)
         ON CONFLICT (code_hash) DO UPDATE SET used_at = excluded.used_at, used_by = excluded.used_by,
           seq = excluded.seq`,
      )
      .run({
        code_hash: row.code_hash,
        note: row.note,
        created_at: row.created_at,
        expires_at: row.expires_at,
        used_at: row.used_at,
        used_by: row.used_by,
        seq: this.nextSeq(),
      });
  }

  /** Marks an unused, unexpired invite as used. `false` if there is none. */
  consumeInvite(codeHash: string, email: string, now: string): boolean {
    return this.db.transaction(
      () =>
        this.db
          .query(
            `UPDATE invites SET used_at = $now, used_by = $email, seq = $seq
             WHERE code_hash = $codeHash AND used_at IS NULL AND expires_at > $now`,
          )
          .run({ codeHash, email, now, seq: this.nextSeq() }).changes === 1,
    )();
  }

  listInvites(): {
    note: string | null;
    created_at: string;
    expires_at: string;
    used_at: string | null;
    used_by: string | null;
  }[] {
    return this.db
      .query('SELECT note, created_at, expires_at, used_at, used_by FROM invites ORDER BY created_at')
      .all() as never;
  }

  // ---------------------------------------------------------------------------------------- nodes

  nodeRows(): NodeRow[] {
    return this.db.query<NodeRow, []>('SELECT * FROM nodes ORDER BY version').all();
  }

  /**
   * The newest row of every address, removed or not. Reinstalling a node on the same address gives it a
   * new id, and its newer row hides the old one.
   */
  nodesByUrl(): Map<string, NodeRow> {
    const byUrl = new Map<string, NodeRow>();
    for (const row of this.nodeRows()) byUrl.set(row.url, row);
    return byUrl;
  }

  node(id: string): NodeRow | null {
    return this.db.query<NodeRow, [string]>('SELECT * FROM nodes WHERE id = ?').get(id);
  }

  /** Stores a node's row under a fresh `seq`. */
  putNode(row: Omit<NodeRow, 'seq'>): void {
    this.db
      .query(
        `INSERT INTO nodes (id, url, version, removed, seq) VALUES ($id, $url, $version, $removed, $seq)
         ON CONFLICT (id) DO UPDATE SET url = excluded.url, version = excluded.version,
           removed = excluded.removed, seq = excluded.seq`,
      )
      .run({ id: row.id, url: row.url, version: row.version, removed: row.removed, seq: this.nextSeq() });
  }

  /** Writes this node's own address into the shared list, if it is new. */
  announceSelf(url: string): void {
    this.db.transaction(() => {
      const mine = this.node(this.nodeId);
      if (mine?.url === url) return;
      this.putNode({ id: this.nodeId, url, version: this.nextVersion(), removed: mine?.removed ?? 0 });
    })();
  }

  /** Takes an address out of the cluster on every node. `false` if it is unknown. */
  removeNode(url: string): boolean {
    return this.db.transaction(() => {
      const rows = this.nodeRows().filter((r) => r.url === url);
      for (const row of rows) this.putNode({ ...row, removed: 1, version: this.nextVersion() });
      return rows.length > 0;
    })();
  }

  peerCursor(nodeId: string): number {
    return (
      this.db.query<{ seq: number }, [string]>('SELECT seq FROM peer_cursors WHERE node_id = ?').get(nodeId)
        ?.seq ?? 0
    );
  }

  setPeerCursor(nodeId: string, seq: number): void {
    this.db
      .query(
        `INSERT INTO peer_cursors (node_id, seq, last_seen) VALUES (?1, ?2, ?3)
         ON CONFLICT (node_id) DO UPDATE SET seq = ?2, last_seen = ?3`,
      )
      .run(nodeId, seq, new Date(this.clock()).toISOString());
  }

  peerCursors(): { node_id: string; seq: number; last_seen: string | null }[] {
    return this.db.query('SELECT node_id, seq, last_seen FROM peer_cursors').all() as never;
  }

  // --------------------------------------------------------------------------------------- events

  event(
    type: string,
    userId: string | null,
    ip: string | null,
    detail: Record<string, unknown> | null,
    now: string,
  ) {
    this.db
      .query('INSERT INTO events (user_id, type, ip, detail, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(userId, type, ip, detail ? JSON.stringify(detail) : null, now);
  }
}
