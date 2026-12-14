/**
 * Server items: an address, an account on it with its password and, optionally, the SSH key that opens
 * it. Arx only keeps them: it connects nowhere.
 */
import { isServer, isSshKey, type ServerItem, type SshKeyItem, type VaultEntry } from './items.ts';

export const DEFAULT_SSH_PORT = 22;

type Server = ServerItem['server'];

/** `host`, with `:port` when it is not 22 (an IPv6 address then goes in brackets). Empty without a host. */
export function serverAddress({ host, port }: Pick<Server, 'host' | 'port'>): string {
  if (!host) return '';
  if (port === DEFAULT_SSH_PORT) return host;
  return `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
}

/** `user@host[:port]`, the one-line summary for lists. */
export function serverLabel(server: Pick<Server, 'host' | 'port' | 'username'>): string {
  const address = serverAddress(server);
  return server.username && address ? `${server.username}@${address}` : address || server.username;
}

const SHELL_SAFE = /^[A-Za-z0-9_.:@%+,-]+$/;

/**
 * The command that connects: `ssh user@host`, with `-p PORT` when the port is not 22. Empty without a host.
 * It is pasted into a shell, so a value with anything unusual in it is quoted and stays one argument, and
 * one that starts with a dash is not read as an option.
 */
export function sshCommand({ host, port, username }: Pick<Server, 'host' | 'port' | 'username'>): string {
  if (!host) return '';
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const target = username ? `${username}@${bare}` : bare;
  return [
    'ssh',
    ...(port === DEFAULT_SSH_PORT ? [] : ['-p', String(port)]),
    ...(target.startsWith('-') ? ['--'] : []),
    SHELL_SAFE.test(target) ? target : `'${target.replaceAll("'", "'\\''")}'`,
  ].join(' ');
}

/** A port as typed by hand: empty means 22, `null` means it is not a port. */
export function parseSshPort(text: string): number | null {
  const t = text.trim();
  if (t === '') return DEFAULT_SSH_PORT;
  if (!/^\d{1,5}$/.test(t)) return null;
  const port = Number(t);
  return port >= 1 && port <= 65535 ? port : null;
}

/**
 * What a server's `sshKeyId` points at. The link is only an id, and the key can be moved to the trash or
 * deleted on its own (by an older client, too), so a link may lead nowhere: `missing`.
 */
export type LinkedSshKey =
  | { state: 'none' }
  | { state: 'ok' | 'trashed'; entry: VaultEntry<SshKeyItem> }
  | { state: 'missing' };

export function linkedSshKey(entries: readonly VaultEntry[], sshKeyId: string | null): LinkedSshKey {
  if (!sshKeyId) return { state: 'none' };
  const entry = entries.find((e) => e.id === sshKeyId);
  if (!entry || !isSshKey(entry)) return { state: 'missing' };
  return { state: entry.item.trashedAt ? 'trashed' : 'ok', entry };
}

/** Live servers that log in with the given SSH key item. */
export function serversUsingKey(entries: readonly VaultEntry[], keyId: string): VaultEntry<ServerItem>[] {
  return entries.filter(
    (e): e is VaultEntry<ServerItem> => isServer(e) && !e.item.trashedAt && e.item.server.sshKeyId === keyId,
  );
}
