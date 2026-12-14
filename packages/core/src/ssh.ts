/**
 * SSH keys as text: the formats `ssh-keygen` reads and writes, no signing or agent here.
 *
 * The `openssh-key-v1` container keeps a copy of the public key outside its encrypted part, so the public
 * key and the fingerprint are known even for a key under a passphrase. Older containers (PEM, PuTTY) are
 * stored as they are; their public key comes from the user.
 */
import { concatBytes, fromB64, randomBytes, sha256, toB64, utf8Decode, utf8Encode } from './crypto/bytes.ts';
import type { SshKeyItem } from './vault/items.ts';

const OPENSSH_MAGIC = 'openssh-key-v1\0';
const OPENSSH_ARMOR =
  /^-----BEGIN OPENSSH PRIVATE KEY-----\n([A-Za-z0-9+/=\s]+)-----END OPENSSH PRIVATE KEY-----\n?$/;
const OTHER_PRIVATE_KEY =
  /^(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----\n[\s\S]+-----END [A-Z0-9 ]*PRIVATE KEY-----|PuTTY-User-Key-File-\d+: )/;
const PUBLIC_KEY_LINE = /^(ssh-|ecdsa-|sk-)[a-z0-9@.-]+ [A-Za-z0-9+/]+={0,2}( .*)?$/;

/** Why a pair of key texts cannot be saved. */
export type SshKeyProblem =
  | 'private-missing'
  | 'private-is-public'
  | 'private-invalid'
  | 'public-invalid'
  | 'public-mismatch';

// ---------------------------------------------------------------------------------- wire format

class Reader {
  private pos = 0;
  private readonly view: DataView;
  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get done(): boolean {
    return this.pos === this.bytes.length;
  }
  uint32(): number {
    const value = this.view.getUint32(this.pos);
    this.pos += 4;
    return value;
  }
  take(length: number): Uint8Array {
    if (this.pos + length > this.bytes.length) throw new RangeError('truncated');
    const part = this.bytes.subarray(this.pos, this.pos + length);
    this.pos += length;
    return part;
  }
  string(): Uint8Array {
    return this.take(this.uint32());
  }
  text(): string {
    return utf8Decode(this.string());
  }
}

function sshString(data: Uint8Array | string): Uint8Array {
  const bytes = typeof data === 'string' ? utf8Encode(data) : data;
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
}

// ------------------------------------------------------------------------------------ public keys

interface PublicKeyParts {
  algorithm: string;
  blob: Uint8Array;
}

function parsePublicKey(line: string): PublicKeyParts | null {
  const text = line.trim();
  if (text.includes('\n') || !PUBLIC_KEY_LINE.test(text)) return null;
  const [algorithm = '', encoded = ''] = text.split(' ');
  try {
    const blob = fromB64(encoded);
    return new Reader(blob).text() === algorithm ? { algorithm, blob } : null;
  } catch {
    return null;
  }
}

const sameBlob = (a: PublicKeyParts, b: PublicKeyParts) => toB64(a.blob) === toB64(b.blob);

export function isValidSshPublicKey(line: string): boolean {
  return parsePublicKey(line) !== null;
}

/** `SHA256:…`, as `ssh-keygen -l` prints it; empty for text that is not a public key. */
export async function sshFingerprint(publicKey: string): Promise<string> {
  const parts = parsePublicKey(publicKey);
  if (!parts) return '';
  return `SHA256:${toB64(await sha256(parts.blob)).replace(/=+$/, '')}`;
}

/** Bits of an RSA modulus: the first byte of an SSH mpint may be a zero that only keeps it positive. */
function rsaBits(blob: Uint8Array): number {
  try {
    const reader = new Reader(blob);
    reader.string(); // algorithm
    reader.string(); // exponent
    const modulus = reader.string();
    const start = modulus.findIndex((b) => b !== 0);
    if (start < 0) return 0;
    return (modulus.length - start) * 8 - (Math.clz32(modulus[start] ?? 0) - 24);
  } catch {
    return 0;
  }
}

/** Short name of a key's algorithm for people: `Ed25519`, `RSA 4096`, `ECDSA P-256`; empty if unknown. */
export function sshKeyLabel(publicKey: string): string {
  const parts = parsePublicKey(publicKey);
  if (!parts) return '';
  const { algorithm, blob } = parts;
  if (algorithm === 'ssh-ed25519') return 'Ed25519';
  if (algorithm === 'ssh-rsa') return `RSA ${rsaBits(blob) || ''}`.trim();
  const ecdsa = /^ecdsa-sha2-nistp(\d+)$/.exec(algorithm);
  if (ecdsa) return `ECDSA P-${ecdsa[1]}`;
  if (algorithm.startsWith('sk-ssh-ed25519')) return 'Ed25519-SK';
  if (algorithm.startsWith('sk-ecdsa')) return 'ECDSA-SK';
  return algorithm;
}

/** The usual file name for a key of this kind: `id_ed25519`, `id_rsa`. */
export function sshKeyFileName(publicKey: string): string {
  const algorithm = parsePublicKey(publicKey)?.algorithm ?? '';
  if (algorithm === 'ssh-ed25519') return 'id_ed25519';
  if (algorithm === 'ssh-rsa') return 'id_rsa';
  if (algorithm.startsWith('ecdsa-')) return 'id_ecdsa';
  if (algorithm.startsWith('sk-ssh-ed25519')) return 'id_ed25519_sk';
  if (algorithm.startsWith('sk-ecdsa')) return 'id_ecdsa_sk';
  return 'id_ssh';
}

// ----------------------------------------------------------------------------------- private keys

/** Line endings as on Unix and a final newline: `ssh` refuses a key file without it. */
export function normalizeSshPrivateKey(text: string): string {
  const body = text.replace(/\r\n?/g, '\n').trim();
  return body ? `${body}\n` : '';
}

/** The public key inside an `openssh-key-v1` container; `null` for any other text or a damaged container. */
function openSshPublicKey(privateKey: string): string | null {
  const armored = OPENSSH_ARMOR.exec(privateKey);
  if (!armored) return null;
  try {
    const reader = new Reader(fromB64((armored[1] ?? '').replace(/\s+/g, '')));
    if (utf8Decode(reader.take(OPENSSH_MAGIC.length)) !== OPENSSH_MAGIC) return null;
    const cipher = reader.text();
    reader.string(); // KDF name
    reader.string(); // KDF options
    if (reader.uint32() !== 1) return null;
    const blob = reader.string();
    const secret = reader.string();
    if (!reader.done) return null;
    const algorithm = new Reader(blob).text();
    return `${algorithm} ${toB64(blob)}${cipher === 'none' ? plainComment(secret) : ''}`.trimEnd();
  } catch {
    return null;
  }
}

/** The comment of an unencrypted container, with a leading space; empty when there is none. */
function plainComment(secret: Uint8Array): string {
  const reader = new Reader(secret);
  const check = reader.uint32();
  if (reader.uint32() !== check) throw new RangeError('check numbers differ');
  const algorithm = reader.text();
  // The key material is a sequence of strings whose number depends on the algorithm.
  const fields: Record<string, number> = { 'ssh-ed25519': 2, 'ssh-rsa': 6 };
  const count = fields[algorithm] ?? (algorithm.startsWith('ecdsa-') ? 3 : -1);
  if (count < 0) return '';
  for (let i = 0; i < count; i++) reader.string();
  const comment = reader.text().trim();
  return comment && !/[\r\n]/.test(comment) ? ` ${comment}` : '';
}

/** The public key that can be read from a private key's text, if its format allows it. */
export function publicKeyFromPrivate(privateKey: string): string | null {
  return openSshPublicKey(normalizeSshPrivateKey(privateKey));
}

/** What is wrong with these key texts, or `null` when they can be saved. */
export function sshKeyProblem(key: { privateKey: string; publicKey: string }): SshKeyProblem | null {
  const privateKey = normalizeSshPrivateKey(key.privateKey);
  if (!privateKey) return 'private-missing';
  if (isValidSshPublicKey(privateKey)) return 'private-is-public';
  const derived = openSshPublicKey(privateKey);
  const readable = privateKey.startsWith('-----BEGIN OPENSSH')
    ? !!derived
    : OTHER_PRIVATE_KEY.test(privateKey);
  if (!readable) return 'private-invalid';
  const publicKey = key.publicKey.trim();
  if (!publicKey) return null;
  const given = parsePublicKey(publicKey);
  if (!given) return 'public-invalid';
  const own = derived ? parsePublicKey(derived) : null;
  return own && !sameBlob(own, given) ? 'public-mismatch' : null;
}

/**
 * The canonical form to store: normalized private key, public key (taken from the private one when the user
 * gave none) and its fingerprint. Call after `sshKeyProblem` says the texts are fine.
 */
export async function finalizeSshKey(key: SshKeyItem['ssh']): Promise<SshKeyItem['ssh']> {
  const privateKey = normalizeSshPrivateKey(key.privateKey);
  const publicKey = key.publicKey.trim() || openSshPublicKey(privateKey) || '';
  return { ...key, privateKey, publicKey, fingerprint: await sshFingerprint(publicKey) };
}

// ------------------------------------------------------------------------------------- generation

export interface GeneratedSshKey {
  privateKey: string;
  publicKey: string;
  fingerprint: string;
}

/** Thrown when this browser's Web Crypto has no Ed25519 (Chrome before 137). */
export class SshKeygenUnsupportedError extends Error {
  constructor() {
    super('Ed25519 is not available in this browser');
    this.name = 'SshKeygenUnsupportedError';
  }
}

const PKCS8_ED25519_LENGTH = 48;

function armor(data: Uint8Array): string {
  const lines = toB64(data).match(/.{1,70}/g) ?? [];
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

/**
 * A new Ed25519 key in the format of `ssh-keygen -t ed25519 -N ""`. It has no passphrase of its own: inside
 * the vault it is already encrypted, and whoever takes it out decides how to protect the file.
 */
export async function generateSshKey(comment: string): Promise<GeneratedSshKey> {
  const label = comment.replace(/\s+/g, ' ').trim();
  let pair: CryptoKeyPair;
  try {
    pair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
  } catch {
    throw new SshKeygenUnsupportedError();
  }
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  if (pkcs8.length !== PKCS8_ED25519_LENGTH) throw new SshKeygenUnsupportedError();
  const seed = pkcs8.subarray(pkcs8.length - 32);
  const algorithm = 'ssh-ed25519';
  const blob = concatBytes(sshString(algorithm), sshString(raw));

  const check = randomBytes(4);
  const secret = concatBytes(
    check,
    check,
    sshString(algorithm),
    sshString(raw),
    sshString(concatBytes(seed, raw)),
    sshString(label),
  );
  const padded = new Uint8Array(secret.length + ((8 - (secret.length % 8)) % 8));
  padded.set(secret);
  for (let i = secret.length; i < padded.length; i++) padded[i] = i - secret.length + 1;

  const container = concatBytes(
    utf8Encode(OPENSSH_MAGIC),
    sshString('none'),
    sshString('none'),
    sshString(''),
    new Uint8Array([0, 0, 0, 1]),
    sshString(blob),
    sshString(padded),
  );
  const publicKey = `${algorithm} ${toB64(blob)}${label ? ` ${label}` : ''}`;
  return { privateKey: armor(container), publicKey, fingerprint: await sshFingerprint(publicKey) };
}
