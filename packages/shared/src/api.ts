/**
 * The HTTP contract between the Arx server and its clients (web vault, browser extension).
 *
 * The server never sees plaintext: everything that describes a vault entry travels as an `EncString`
 * produced by the client. Binary values travel as unpadded base64url.
 */
import { z } from 'zod';
import { LIMITS, MIN_KDF } from './limits.ts';

export const B64Url = z.string().regex(/^[A-Za-z0-9_-]*$/, 'expected base64url');

/** Base64url of exactly `n` bytes. */
export const b64urlBytes = (n: number) => B64Url.length(Math.ceil((n * 4) / 3));

/** `1.<iv>.<ciphertext+tag>`: AES-256-GCM, 12-byte IV, see docs/CRYPTO.md. */
export const EncString = z
  .string()
  .max(LIMITS.itemDataMaxChars)
  .regex(/^1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/, 'expected EncString');
export type EncString = z.infer<typeof EncString>;

export const Email = z
  .string()
  .trim()
  .toLowerCase()
  .max(LIMITS.emailMax)
  .regex(/^[^\s@]+@[^\s@]+$/, 'invalid email');

export const KdfParams = z.object({
  type: z.literal('argon2id'),
  iterations: z.number().int().min(MIN_KDF.iterations).max(100),
  memoryKiB: z
    .number()
    .int()
    .min(MIN_KDF.memoryKiB)
    .max(1024 * 1024),
  parallelism: z.number().int().min(MIN_KDF.parallelism).max(16),
});
export type KdfParams = z.infer<typeof KdfParams>;

/** 32-byte key derived from the master password; the only password-derived value the server ever receives. */
export const AuthKey = b64urlBytes(32);
export const Salt = b64urlBytes(16);

export const DeviceType = z.enum(['web', 'extension', 'cli']);
export type DeviceType = z.infer<typeof DeviceType>;

export const Device = z.object({
  name: z.string().trim().min(1).max(LIMITS.deviceNameMax),
  type: DeviceType,
});
export type Device = z.infer<typeof Device>;

/** Lowercase UUID chosen by the client (it is part of the item's encryption context). */
export const ItemId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'expected UUID');

// ---------------------------------------------------------------------------------------------- auth

export const PreloginRequest = z.object({ email: Email });
export type PreloginRequest = z.infer<typeof PreloginRequest>;

export const PreloginResponse = z.object({ kdf: KdfParams, salt: Salt });
export type PreloginResponse = z.infer<typeof PreloginResponse>;

export const RegisterRequest = z.object({
  email: Email,
  authKey: AuthKey,
  kdf: KdfParams,
  salt: Salt,
  protectedUserKey: EncString,
  invite: z.string().max(200).optional(),
  device: Device,
});
export type RegisterRequest = z.infer<typeof RegisterRequest>;

export const LoginRequest = z.object({
  email: Email,
  authKey: AuthKey,
  totp: z
    .string()
    .regex(/^\d{6}$/)
    .optional(),
  recoveryCode: z.string().max(100).optional(),
  device: Device,
});
export type LoginRequest = z.infer<typeof LoginRequest>;

export const AccountInfo = z.object({
  id: z.string(),
  email: z.string(),
  kdf: KdfParams,
  salt: Salt,
  protectedUserKey: EncString,
  twoFactorEnabled: z.boolean(),
  createdAt: z.string(),
});
export type AccountInfo = z.infer<typeof AccountInfo>;

export const SessionResponse = z.object({
  token: z.string(),
  sessionId: z.string(),
  account: AccountInfo,
});
export type SessionResponse = z.infer<typeof SessionResponse>;

export const SessionInfo = z.object({
  id: z.string(),
  deviceName: z.string(),
  deviceType: DeviceType,
  createdAt: z.string(),
  lastUsedAt: z.string(),
  expiresAt: z.string(),
  ip: z.string().nullable(),
  current: z.boolean(),
});
export type SessionInfo = z.infer<typeof SessionInfo>;

export const SessionsResponse = z.object({ sessions: z.array(SessionInfo) });
export type SessionsResponse = z.infer<typeof SessionsResponse>;

// ------------------------------------------------------------------------------------------- account

export const ChangePasswordRequest = z.object({
  authKey: AuthKey,
  newAuthKey: AuthKey,
  newKdf: KdfParams,
  newSalt: Salt,
  newProtectedUserKey: EncString,
});
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequest>;

export const VerifyPasswordRequest = z.object({ authKey: AuthKey });
export type VerifyPasswordRequest = z.infer<typeof VerifyPasswordRequest>;

export const TwoFactorSetupResponse = z.object({ secret: z.string(), uri: z.string() });
export type TwoFactorSetupResponse = z.infer<typeof TwoFactorSetupResponse>;

export const TwoFactorEnableRequest = z.object({ code: z.string().regex(/^\d{6}$/) });
export type TwoFactorEnableRequest = z.infer<typeof TwoFactorEnableRequest>;

export const TwoFactorEnableResponse = z.object({ recoveryCode: z.string() });
export type TwoFactorEnableResponse = z.infer<typeof TwoFactorEnableResponse>;

export const TwoFactorDisableRequest = z.object({
  authKey: AuthKey,
  code: z
    .string()
    .regex(/^\d{6}$/)
    .optional(),
});
export type TwoFactorDisableRequest = z.infer<typeof TwoFactorDisableRequest>;

/** A password change (possibly to the same password) that also replaces the user key. */
export const RotateKeyRequest = ChangePasswordRequest.extend({
  /** Every live item of the vault, re-encrypted under the new user key. */
  items: z.array(z.object({ id: ItemId, data: EncString })).max(LIMITS.vaultMaxItems),
});
export type RotateKeyRequest = z.infer<typeof RotateKeyRequest>;

// --------------------------------------------------------------------------------------------- vault

/** Node id -> the last version of an item that node wrote. Few entries: one per node of the cluster. */
export const VersionVector = z
  .record(z.string().regex(/^[0-9a-f]{1,64}$/), z.number().int().nonnegative())
  .refine((vv) => Object.keys(vv).length <= 64, 'too many nodes');
export type VersionVector = z.infer<typeof VersionVector>;

export const ItemRecord = z.object({
  id: ItemId,
  revision: z.number().int().nonnegative(),
  /** `null` for a deleted item (tombstone). */
  data: EncString.nullable(),
  updatedAt: z.string(),
  /** This version's history across cluster nodes and the key generation it is under: see `RestoreItems`. */
  vv: VersionVector.optional(),
  keyEpoch: z.number().int().nonnegative().optional(),
});
export type ItemRecord = z.infer<typeof ItemRecord>;

/**
 * Versions from a client's cache, handed to the node it moved to: the node they were on may be gone for good.
 * Merged exactly as if they had come from that node, so a version with no news changes nothing.
 */
export const RestoreItemsRequest = z.object({
  items: z
    .array(
      z.object({
        id: ItemId,
        revision: z.number().int().positive(),
        data: EncString,
        updatedAt: z.string().max(40),
        vv: VersionVector,
        keyEpoch: z.number().int().nonnegative(),
      }),
    )
    .min(1)
    .max(LIMITS.itemsPerBatch),
});
export type RestoreItemsRequest = z.infer<typeof RestoreItemsRequest>;

export const RestoreItemsResponse = z.object({ ok: z.literal(true) });
export type RestoreItemsResponse = z.infer<typeof RestoreItemsResponse>;

export const ConflictRevision = z.number().int().positive();

export const ItemConflict = z.object({ id: ItemId, revision: ConflictRevision, data: EncString });
export type ItemConflict = z.infer<typeof ItemConflict>;

/** Saves a version that lost as its own item (or not, `null`), and closes the conflict on every node. */
export const ResolveConflictRequest = z.object({
  copy: z.object({ id: ItemId, data: EncString }).nullable(),
});
export type ResolveConflictRequest = z.infer<typeof ResolveConflictRequest>;

export const ResolveConflictResponse = z.object({ item: ItemRecord.nullable() });
export type ResolveConflictResponse = z.infer<typeof ResolveConflictResponse>;

export const SyncResponse = z.object({
  /**
   * Place in this server's change feed the response is consistent with; pass it as `since` next time. It
   * means nothing on another node: a client that moves there starts over with `since=0`.
   */
  revision: z.number().int().nonnegative(),
  /** `true` when `items` is the whole vault rather than the changes since `since`. */
  full: z.boolean(),
  items: z.array(ItemRecord),
  /** Lets a client notice that its cached user key wrapping is stale (password changed elsewhere). */
  protectedUserKey: EncString,
  /** Addresses of all nodes, if this server is in a cluster: where to go when this one fails. */
  nodes: z.array(z.string()).optional(),
  /** Versions that lost to a concurrent edit on another node; a client saves them as copies. */
  conflicts: z.array(ItemConflict).optional(),
});
export type SyncResponse = z.infer<typeof SyncResponse>;

export const PutItemRequest = z.object({
  data: EncString,
  /** Revision the client edited; `null` creates the item and fails if the id already exists. */
  baseRevision: z.number().int().nonnegative().nullable(),
});
export type PutItemRequest = z.infer<typeof PutItemRequest>;

export const ItemResponse = z.object({ item: ItemRecord, revision: z.number().int() });
export type ItemResponse = z.infer<typeof ItemResponse>;

export const BatchCreateRequest = z.object({
  items: z
    .array(z.object({ id: ItemId, data: EncString }))
    .min(1)
    .max(LIMITS.itemsPerBatch),
});
export type BatchCreateRequest = z.infer<typeof BatchCreateRequest>;

export const BatchCreateResponse = z.object({ items: z.array(ItemRecord), revision: z.number().int() });
export type BatchCreateResponse = z.infer<typeof BatchCreateResponse>;

// -------------------------------------------------------------------------------------------- errors

export const ErrorCode = z.enum([
  'bad_request',
  'unauthorized',
  'invalid_credentials',
  'two_factor_required',
  'invalid_two_factor',
  'forbidden',
  'not_found',
  'conflict',
  'rate_limited',
  'signup_closed',
  'invalid_invite',
  'email_taken',
  'payload_too_large',
  'quota_exceeded',
  'peer_unreachable',
  'internal',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ErrorResponse = z.object({
  error: ErrorCode,
  message: z.string(),
  /** Present on `conflict`: the server's current version of the item. */
  current: ItemRecord.optional(),
});
export type ErrorResponse = z.infer<typeof ErrorResponse>;

export const ServerInfo = z.object({
  name: z.literal('arx'),
  version: z.string(),
  signup: z.enum(['open', 'invite', 'closed']),
  /** Addresses of all nodes, if this server is in a cluster. */
  nodes: z.array(z.string()).optional(),
  /** Addresses taken out of the cluster, if any: a client stops waiting for what such a node may know. */
  removed: z.array(z.string()).optional(),
  /** `false` until a node that just started has talked to its peers: its data may be behind. */
  synced: z.boolean().optional(),
});
export type ServerInfo = z.infer<typeof ServerInfo>;
