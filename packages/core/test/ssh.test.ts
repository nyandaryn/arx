import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  exportPlainJson,
  finalizeSshKey,
  generateSshKey,
  isValidSshPublicKey,
  matchesQuery,
  newSshKey,
  normalizeSshPrivateKey,
  publicKeyFromPrivate,
  readArxExport,
  sshFingerprint,
  sshKeyFileName,
  sshKeyLabel,
  sshKeyProblem,
} from '../src/index.ts';

const hasSshKeygen = Bun.which('ssh-keygen') !== null;

function sshKeygen(...args: string[]): string {
  const run = Bun.spawnSync(['ssh-keygen', ...args], { stderr: 'pipe' });
  if (run.exitCode !== 0) throw new Error(`ssh-keygen ${args.join(' ')}: ${run.stderr.toString()}`);
  return run.stdout.toString();
}

function inTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'arx-ssh-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A key made by the real tool, read back as the texts a user would paste. */
function realKey(type: string[], opts: { passphrase?: string; comment?: string; pem?: boolean } = {}) {
  return inTempDir((dir) => {
    const path = join(dir, 'key');
    sshKeygen(
      ...type,
      '-q',
      '-f',
      path,
      '-N',
      opts.passphrase ?? '',
      '-C',
      opts.comment ?? 'user@host',
      ...(opts.pem ? ['-m', 'PEM'] : []),
    );
    return {
      privateKey: readFileSync(path, 'utf8'),
      publicKey: readFileSync(`${path}.pub`, 'utf8').trim(),
      fingerprint: sshKeygen('-lf', `${path}.pub`).split(' ')[1] ?? '',
    };
  });
}

describe('public keys', () => {
  // Public test key; its fingerprint was printed by `ssh-keygen -lf`.
  const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGBq6jSEDUCX5MJoVt3oRhKu4QyCqB3YS/ClF0Sc1mwL test@arx';

  test('recognizes a public key line', () => {
    expect(isValidSshPublicKey(KEY)).toBe(true);
    expect(isValidSshPublicKey('ssh-ed25519 not*base64')).toBe(false);
    expect(isValidSshPublicKey('hello world')).toBe(false);
    // The type word has to agree with the type inside the blob.
    expect(isValidSshPublicKey(KEY.replace('ssh-ed25519', 'ssh-rsa'))).toBe(false);
  });

  test('fingerprint and label', async () => {
    expect(await sshFingerprint(KEY)).toBe('SHA256:arjh4d3VRAP96x9czzmS8q9bTq8fJV6sWsz0IrIfDuo');
    expect(await sshFingerprint('garbage')).toBe('');
    expect(sshKeyLabel(KEY)).toBe('Ed25519');
    expect(sshKeyFileName(KEY)).toBe('id_ed25519');
  });
});

describe('private keys', () => {
  test('line endings and the final newline', () => {
    expect(normalizeSshPrivateKey('  a\r\nb\rc  ')).toBe('a\nb\nc\n');
    expect(normalizeSshPrivateKey(' \n ')).toBe('');
  });

  test('problems', () => {
    expect(sshKeyProblem({ privateKey: '', publicKey: '' })).toBe('private-missing');
    expect(sshKeyProblem({ privateKey: 'hello', publicKey: '' })).toBe('private-invalid');
    const damaged = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n';
    expect(sshKeyProblem({ privateKey: damaged, publicKey: '' })).toBe('private-invalid');
  });

  test('PEM and PuTTY are stored as they are, the public key comes from the user', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----\n';
    expect(sshKeyProblem({ privateKey: pem, publicKey: '' })).toBeNull();
    expect(publicKeyFromPrivate(pem)).toBeNull();
    expect(sshKeyProblem({ privateKey: 'PuTTY-User-Key-File-3: ssh-ed25519\n', publicKey: '' })).toBeNull();
    expect(sshKeyProblem({ privateKey: pem, publicKey: 'nonsense' })).toBe('public-invalid');
  });
});

describe('generated key', () => {
  test('has the shape of an OpenSSH key and reads back', async () => {
    const key = await generateSshKey('рабочий  сервер');
    expect(key.privateKey.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----\n')).toBe(true);
    expect(key.privateKey.endsWith('-----END OPENSSH PRIVATE KEY-----\n')).toBe(true);
    expect(key.publicKey.endsWith(' рабочий сервер')).toBe(true);
    expect(key.fingerprint).toBe(await sshFingerprint(key.publicKey));
    expect(publicKeyFromPrivate(key.privateKey)).toBe(key.publicKey);
    expect(sshKeyProblem(key)).toBeNull();
    expect((await generateSshKey('')).publicKey.split(' ')).toHaveLength(2);
  });

  test('two keys differ', async () => {
    expect((await generateSshKey('a')).privateKey).not.toBe((await generateSshKey('a')).privateKey);
  });

  test.skipIf(!hasSshKeygen)('ssh-keygen accepts it and signs with it', async () => {
    const key = await generateSshKey('arx-test');
    inTempDir((dir) => {
      const path = join(dir, 'id_ed25519');
      writeFileSync(path, key.privateKey);
      chmodSync(path, 0o600);
      expect(sshKeygen('-y', '-f', path).trim()).toBe(key.publicKey);
      expect(sshKeygen('-lf', path).split(' ')[1]).toBe(key.fingerprint);

      const message = join(dir, 'message');
      writeFileSync(message, 'hello');
      sshKeygen('-Y', 'sign', '-f', path, '-n', 'file', message);
      writeFileSync(join(dir, 'allowed'), `me ${key.publicKey}\n`);
      const verify = Bun.spawnSync(
        [
          'ssh-keygen',
          '-Y',
          'verify',
          '-f',
          join(dir, 'allowed'),
          '-I',
          'me',
          '-n',
          'file',
          '-s',
          `${message}.sig`,
        ],
        { stdin: Bun.file(message), stderr: 'pipe' },
      );
      expect(verify.exitCode).toBe(0);
    });
  });
});

describe.skipIf(!hasSshKeygen)('keys made by ssh-keygen', () => {
  const kinds: [string, string[], string, string][] = [
    ['ed25519', ['-t', 'ed25519'], 'Ed25519', 'id_ed25519'],
    ['rsa', ['-t', 'rsa', '-b', '3072'], 'RSA 3072', 'id_rsa'],
    ['ecdsa', ['-t', 'ecdsa', '-b', '256'], 'ECDSA P-256', 'id_ecdsa'],
  ];

  for (const [name, args, label, file] of kinds) {
    test(`${name}: public key, comment, label and fingerprint`, async () => {
      const real = realKey(args);
      expect(publicKeyFromPrivate(real.privateKey)).toBe(real.publicKey);
      expect(sshKeyProblem({ privateKey: real.privateKey, publicKey: '' })).toBeNull();
      const done = await finalizeSshKey(newSshKey({ ssh: { privateKey: real.privateKey } }).ssh);
      expect(done.publicKey).toBe(real.publicKey);
      expect(done.fingerprint).toBe(real.fingerprint);
      expect(sshKeyLabel(real.publicKey)).toBe(label);
      expect(sshKeyFileName(real.publicKey)).toBe(file);
    });
  }

  test('under a passphrase: the public key is still known, without its comment', async () => {
    const real = realKey(['-t', 'ed25519'], { passphrase: 'secret phrase' });
    const derived = publicKeyFromPrivate(real.privateKey);
    expect(real.publicKey.startsWith(`${derived} `)).toBe(true);
    const done = await finalizeSshKey(newSshKey({ ssh: { privateKey: real.privateKey } }).ssh);
    expect(done.fingerprint).toBe(real.fingerprint);
  });

  test('a pasted public key keeps its comment; one from another key is refused', async () => {
    const real = realKey(['-t', 'ed25519'], { passphrase: 'secret phrase' });
    expect(sshKeyProblem(real)).toBeNull();
    const done = await finalizeSshKey(newSshKey({ ssh: real }).ssh);
    expect(done.publicKey).toBe(real.publicKey);
    const other = realKey(['-t', 'ed25519']);
    expect(sshKeyProblem({ privateKey: real.privateKey, publicKey: other.publicKey })).toBe(
      'public-mismatch',
    );
    expect(sshKeyProblem({ privateKey: real.publicKey, publicKey: '' })).toBe('private-is-public');
  });

  test('a key with Windows line endings still gives a working file', async () => {
    const real = realKey(['-t', 'ed25519']);
    const done = await finalizeSshKey(
      newSshKey({ ssh: { privateKey: real.privateKey.replace(/\n/g, '\r\n') } }).ssh,
    );
    expect(done.privateKey).toBe(real.privateKey);
  });

  test('old PEM key: stored, fingerprint from the pasted public key', async () => {
    const real = realKey(['-t', 'rsa', '-b', '2048'], { pem: true });
    expect(real.privateKey.startsWith('-----BEGIN RSA PRIVATE KEY-----')).toBe(true);
    expect(publicKeyFromPrivate(real.privateKey)).toBeNull();
    const done = await finalizeSshKey(newSshKey({ ssh: real }).ssh);
    expect(done.fingerprint).toBe(real.fingerprint);
  });
});

describe('in the vault', () => {
  test('survives an Arx export', async () => {
    const key = await generateSshKey('backup');
    const item = newSshKey({ name: 'Сервер', ssh: { ...key, passphrase: 'p' } });
    const items = await readArxExport(exportPlainJson([{ id: '1', revision: 1, item }]));
    expect(items).toEqual([item]);
  });

  test('is found by name, comment and fingerprint, not by private key text', async () => {
    const key = await generateSshKey('deploy@ci');
    const entry = { id: '1', revision: 1, item: newSshKey({ name: 'Сервер', ssh: { ...key } }) };
    expect(matchesQuery(entry, 'серв')).toBe(true);
    expect(matchesQuery(entry, 'deploy@ci')).toBe(true);
    expect(matchesQuery(entry, key.fingerprint.slice(7, 20))).toBe(true);
    expect(matchesQuery(entry, 'OPENSSH')).toBe(false);
  });
});
