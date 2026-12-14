/**
 * Arx as a WebAuthn authenticator (passkey provider): the client-side checks of WebAuthn L3 §5.1.3 and
 * §5.1.4 plus the authenticator operations of §6.3.2 and §6.3.3, for ES256 credentials kept in the vault.
 *
 * Options and results use the JSON forms of WebAuthn L3 (binary values as base64url), because they cross
 * the page → content script → service worker boundary as JSON.
 *
 * Choices:
 * - Attestation is always "none"; the AAGUID identifies Arx.
 * - Credentials are synced, so BE and BS are set and the signature counter stays 0 (RPs skip the counter
 *   check for 0).
 * - UV is reported when the caller says the user was verified (the vault is unlocked with the master
 *   password and the user confirmed the operation).
 */
import {
  type Bytes,
  concatBytes,
  fromB64Url,
  randomBytes,
  sha256,
  toB64Url,
  utf8Encode,
} from '../crypto/bytes.ts';
import { isValidRpId } from '../domain.ts';
import type { Passkey } from '../vault/items.ts';
import { type CborValue, cborEncode } from './cbor.ts';

/** 39183f26-6ab9-4fb9-8a1b-78646050b1d9 */
export const ARX_AAGUID = Uint8Array.from([
  0x39, 0x18, 0x3f, 0x26, 0x6a, 0xb9, 0x4f, 0xb9, 0x8a, 0x1b, 0x78, 0x64, 0x60, 0x50, 0xb1, 0xd9,
]);

const ES256 = -7;

export interface CredentialDescriptorJSON {
  id: string;
  type: string;
  transports?: string[];
}

export interface CreationOptionsJSON {
  rp: { id?: string; name?: string };
  user: { id: string; name?: string; displayName?: string };
  challenge: string;
  pubKeyCredParams?: { type: string; alg: number }[];
  timeout?: number;
  excludeCredentials?: CredentialDescriptorJSON[];
  authenticatorSelection?: {
    authenticatorAttachment?: string;
    residentKey?: string;
    requireResidentKey?: boolean;
    userVerification?: string;
  };
  attestation?: string;
  extensions?: Record<string, unknown>;
}

export interface RequestOptionsJSON {
  challenge: string;
  timeout?: number;
  rpId?: string;
  allowCredentials?: CredentialDescriptorJSON[];
  userVerification?: string;
  extensions?: Record<string, unknown>;
}

export interface RegistrationResponseJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  authenticatorAttachment: 'platform';
  response: {
    clientDataJSON: string;
    attestationObject: string;
    authenticatorData: string;
    transports: string[];
    publicKey: string;
    publicKeyAlgorithm: number;
  };
  clientExtensionResults: Record<string, unknown>;
}

export interface AuthenticationResponseJSON {
  id: string;
  rawId: string;
  type: 'public-key';
  authenticatorAttachment: 'platform';
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string;
  };
  clientExtensionResults: Record<string, unknown>;
}

export type WebAuthnErrorName =
  | 'NotAllowedError'
  | 'InvalidStateError'
  | 'NotSupportedError'
  | 'SecurityError';

/** Carries the DOMException name the page should see. */
export class WebAuthnError extends Error {
  constructor(
    readonly domName: WebAuthnErrorName,
    message: string,
  ) {
    super(message);
    this.name = 'WebAuthnError';
  }
}

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_BS = 0x10;
const FLAG_AT = 0x40;

function originHost(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    throw new WebAuthnError('SecurityError', 'invalid origin');
  }
}

/** The RP ID a request resolves to, after the same-site checks a browser makes. */
export function resolveRpId(origin: string, requested: string | undefined): string {
  const rpId = (requested ?? originHost(origin)).toLowerCase();
  if (!isValidRpId(rpId, origin))
    throw new WebAuthnError('SecurityError', `RP ID ${rpId} is not valid for ${origin}`);
  return rpId;
}

/**
 * Whether Arx can serve a creation request at all; `false` means "leave it to the browser" (the RP wants
 * a security key, or an algorithm Arx does not implement).
 */
export function canCreate(options: CreationOptionsJSON): boolean {
  if (options.authenticatorSelection?.authenticatorAttachment === 'cross-platform') return false;
  const params = options.pubKeyCredParams ?? [];
  return params.length === 0 || params.some((p) => p.type === 'public-key' && p.alg === ES256);
}

function clientDataJSON(type: 'webauthn.create' | 'webauthn.get', challenge: string, origin: string): Bytes {
  return utf8Encode(
    JSON.stringify({ type, challenge: toB64Url(fromB64Url(challenge)), origin, crossOrigin: false }),
  );
}

async function authenticatorData(
  rpId: string,
  flags: number,
  counter: number,
  attested?: Bytes,
): Promise<Bytes> {
  const head = new Uint8Array(37);
  head.set(await sha256(utf8Encode(rpId)), 0);
  head[32] = flags;
  new DataView(head.buffer).setUint32(33, counter);
  return attested ? concatBytes(head, attested) : head;
}

/** COSE_Key for an EC2 P-256 public key, keys in CTAP2 canonical order. */
function coseKey(rawPublicKey: Uint8Array): Bytes {
  // raw = 0x04 || x(32) || y(32)
  return cborEncode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, ES256],
      [-1, 1],
      [-2, rawPublicKey.slice(1, 33)],
      [-3, rawPublicKey.slice(33, 65)],
    ]),
  );
}

/** WebCrypto signs ECDSA as r||s; WebAuthn wants an ASN.1 DER `Ecdsa-Sig-Value`. */
export function rawSignatureToDer(raw: Uint8Array): Bytes {
  const int = (bytes: Uint8Array): Bytes => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start++;
    let body = bytes.slice(start);
    if ((body[0] as number) & 0x80) body = concatBytes(Uint8Array.of(0), body);
    return concatBytes(Uint8Array.of(0x02, body.length), body);
  };
  const r = int(raw.slice(0, 32));
  const s = int(raw.slice(32, 64));
  return concatBytes(Uint8Array.of(0x30, r.length + s.length), r, s);
}

export interface CreateResult {
  passkey: Passkey;
  response: RegistrationResponseJSON;
}

/**
 * Creates a credential. `existing` are the passkeys already stored for this RP ID: a match with
 * `excludeCredentials` refuses the request, as the spec requires.
 */
export async function createCredential(
  origin: string,
  options: CreationOptionsJSON,
  ctx: { existing: readonly Passkey[]; userVerified: boolean; now?: string },
): Promise<CreateResult> {
  const rpId = resolveRpId(origin, options.rp.id);
  if (!canCreate(options)) throw new WebAuthnError('NotSupportedError', 'no supported algorithm');
  const userHandle = fromB64Url(options.user.id);
  if (userHandle.length < 1 || userHandle.length > 64)
    throw new WebAuthnError('NotSupportedError', 'invalid user.id');
  const excluded = new Set((options.excludeCredentials ?? []).map((c) => toB64Url(fromB64Url(c.id))));
  if (ctx.existing.some((p) => p.rpId === rpId && excluded.has(p.credentialId))) {
    throw new WebAuthnError('InvalidStateError', 'a credential for this account is already in Arx');
  }

  const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const rawPublic = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keyPair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));

  const credentialId = randomBytes(16);
  const attested = concatBytes(
    ARX_AAGUID,
    Uint8Array.of(credentialId.length >> 8, credentialId.length & 0xff),
    credentialId,
    coseKey(rawPublic),
  );
  const flags = FLAG_UP | (ctx.userVerified ? FLAG_UV : 0) | FLAG_BE | FLAG_BS | FLAG_AT;
  const authData = await authenticatorData(rpId, flags, 0, attested);
  const attestationObject = cborEncode(
    new Map<CborValue, CborValue>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ]),
  );
  const clientData = clientDataJSON('webauthn.create', options.challenge, origin);
  const id = toB64Url(credentialId);

  const extensions: Record<string, unknown> = {};
  if (options.extensions && 'credProps' in options.extensions) extensions.credProps = { rk: true };

  return {
    passkey: {
      credentialId: id,
      rpId,
      rpName: options.rp.name ?? '',
      userHandle: toB64Url(userHandle),
      userName: options.user.name ?? '',
      userDisplayName: options.user.displayName ?? '',
      privateKey: toB64Url(pkcs8),
      algorithm: ES256,
      counter: 0,
      discoverable: true,
      createdAt: ctx.now ?? new Date().toISOString(),
    },
    response: {
      id,
      rawId: id,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response: {
        clientDataJSON: toB64Url(clientData),
        attestationObject: toB64Url(attestationObject),
        authenticatorData: toB64Url(authData),
        transports: ['hybrid', 'internal'],
        publicKey: toB64Url(spki),
        publicKeyAlgorithm: ES256,
      },
      clientExtensionResults: extensions,
    },
  };
}

/** Passkeys that may answer an assertion request: same RP ID, and in `allowCredentials` when it is given. */
export function selectCredentials<T extends { passkey: Passkey }>(
  rpId: string,
  options: RequestOptionsJSON,
  candidates: readonly T[],
): T[] {
  const allowed = (options.allowCredentials ?? []).map((c) => toB64Url(fromB64Url(c.id)));
  return candidates.filter(({ passkey }) => {
    if (passkey.rpId !== rpId) return false;
    return allowed.length > 0 ? allowed.includes(passkey.credentialId) : passkey.discoverable;
  });
}

export async function getAssertion(
  origin: string,
  options: RequestOptionsJSON,
  passkey: Passkey,
  ctx: { userVerified: boolean },
): Promise<AuthenticationResponseJSON> {
  const rpId = resolveRpId(origin, options.rpId);
  if (passkey.rpId !== rpId) throw new WebAuthnError('NotAllowedError', 'credential belongs to another RP');
  const flags = FLAG_UP | (ctx.userVerified ? FLAG_UV : 0) | FLAG_BE | FLAG_BS;
  const authData = await authenticatorData(rpId, flags, passkey.counter);
  const clientData = clientDataJSON('webauthn.get', options.challenge, origin);
  const key = await crypto.subtle.importKey(
    'pkcs8',
    fromB64Url(passkey.privateKey),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const signed = concatBytes(authData, await sha256(clientData));
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, signed));
  return {
    id: passkey.credentialId,
    rawId: passkey.credentialId,
    type: 'public-key',
    authenticatorAttachment: 'platform',
    response: {
      clientDataJSON: toB64Url(clientData),
      authenticatorData: toB64Url(authData),
      signature: toB64Url(rawSignatureToDer(raw)),
      ...(passkey.userHandle ? { userHandle: passkey.userHandle } : {}),
    },
    clientExtensionResults: {},
  };
}
