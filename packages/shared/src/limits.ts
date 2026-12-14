import type { KdfParams } from './api.ts';

export const LIMITS = {
  emailMax: 254,
  deviceNameMax: 100,
  /** One encrypted item, as text. Fits a long note plus several passkeys. */
  itemDataMaxChars: 1024 * 1024,
  itemsPerBatch: 1000,
  vaultMaxItems: 50_000,
  /** Total encrypted size of one vault. */
  vaultMaxChars: 200 * 1024 * 1024,
  requestBodyMaxBytes: 32 * 1024 * 1024,
} as const;

/**
 * The weakest KDF a client accepts and the server stores. Clients must enforce it on values the server
 * sends back (prelogin), or a hostile server could ask for a cheap KDF and brute-force the auth key.
 */
export const MIN_KDF = {
  iterations: 2,
  memoryKiB: 32 * 1024,
  parallelism: 1,
} as const;

export const DEFAULT_KDF: KdfParams = {
  type: 'argon2id',
  iterations: 3,
  memoryKiB: 64 * 1024,
  parallelism: 4,
};
