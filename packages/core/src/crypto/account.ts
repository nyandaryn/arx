/**
 * Account key hierarchy.
 *
 * The user key is 32 random bytes generated once at registration. It encrypts every vault item and is
 * stored on the server only as `protectedUserKey` = AES-GCM(wrapKey, userKey). Changing the master
 * password re-wraps the user key; the items stay as they are.
 */
import { DEFAULT_KDF, type KdfParams } from '@arx/shared';
import { type Bytes, fromB64Url, randomBytes, toB64Url } from './bytes.ts';
import { deriveAuthKey, deriveMasterKey, deriveWrapKey } from './kdf.ts';
import { DecryptionError, SymmetricKey } from './symmetric.ts';

const USER_KEY_AAD = 'arx/v1/user-key';
const SALT_LENGTH = 16;

export interface PasswordKeys {
  /** base64url; what the server checks at login. */
  authKey: string;
  wrapKey: SymmetricKey;
}

export interface NewAccountKeys {
  salt: string;
  kdf: KdfParams;
  authKey: string;
  protectedUserKey: string;
  userKey: SymmetricKey;
}

export async function derivePasswordKeys(
  password: string,
  salt: string,
  kdf: KdfParams,
): Promise<PasswordKeys> {
  const masterKey = await deriveMasterKey(password, fromB64Url(salt), kdf);
  try {
    const authKey = await deriveAuthKey(masterKey);
    const wrapKey = await deriveWrapKey(masterKey);
    return { authKey: toB64Url(authKey), wrapKey };
  } finally {
    masterKey.fill(0);
  }
}

async function wrapUserKey(userKey: SymmetricKey, password: string, kdf: KdfParams) {
  const salt = toB64Url(randomBytes(SALT_LENGTH));
  const { authKey, wrapKey } = await derivePasswordKeys(password, salt, kdf);
  const raw = userKey.exportRaw();
  try {
    const protectedUserKey = await wrapKey.encrypt(raw, USER_KEY_AAD);
    return { salt, kdf, authKey, protectedUserKey };
  } finally {
    raw.fill(0);
  }
}

export async function createAccountKeys(
  password: string,
  kdf: KdfParams = DEFAULT_KDF,
): Promise<NewAccountKeys> {
  const userKey = await SymmetricKey.generate({ extractable: true });
  return { ...(await wrapUserKey(userKey, password, kdf)), userKey };
}

/** New salt, KDF and wrapping for an existing user key (master password change). */
export async function rewrapUserKey(
  userKey: SymmetricKey,
  newPassword: string,
  kdf: KdfParams = DEFAULT_KDF,
): Promise<Omit<NewAccountKeys, 'userKey'>> {
  return wrapUserKey(userKey, newPassword, kdf);
}

export class WrongPasswordError extends Error {
  constructor() {
    super('wrong master password');
    this.name = 'WrongPasswordError';
  }
}

export async function unwrapUserKey(wrapKey: SymmetricKey, protectedUserKey: string): Promise<SymmetricKey> {
  let raw: Bytes;
  try {
    raw = await wrapKey.decrypt(protectedUserKey, USER_KEY_AAD);
  } catch (e) {
    if (e instanceof DecryptionError) throw new WrongPasswordError();
    throw e;
  }
  try {
    return await SymmetricKey.import(raw, { extractable: true });
  } finally {
    raw.fill(0);
  }
}

export function itemAad(userId: string, itemId: string): string {
  return `arx/v1/item/${userId}/${itemId}`;
}
