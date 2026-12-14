/**
 * A node of the cluster: its side of the talk with other nodes.
 *
 * All nodes are equal. Each pulls from every other on a timer, and asks them to pull right after any local
 * write (a poke carries no data, so all data takes one path). A poke or a pull from an unknown node, signed
 * with the cluster secret, is how a joining node introduces itself; the list of nodes then replicates like
 * any other table.
 *
 * Trust: only holders of the cluster secret can talk here. Requests are signed; responses are encrypted and
 * bound to the request, because the feed holds what the proxies in between should not see (password hashes,
 * 2FA secrets, session hashes).
 */
import { timingSafeEqual } from 'node:crypto';
import { fromB64Url, SymmetricKey, toB64Url } from '@arx/core';
import type { ClusterConfig } from './config.ts';
import type { Store } from './db.ts';
import { HttpError, json, ok } from './http.ts';
import { applyChanges, ChangePage, learnNode, PROTOCOL, readChanges } from './replication.ts';
import { hmacSha256 } from './secrets.ts';

const POLL_MS = 10_000;
const POKE_DELAY_MS = 100;
const POKE_TIMEOUT_MS = 5_000;
/** Generous: a key rotation travels as one page, as large as the vault. */
const PULL_TIMEOUT_MS = 5 * 60_000;
/** Pages of one pull, as a brake on a peer that keeps claiming there is more. */
const MAX_PAGES = 100_000;
const MAX_CLOCK_SKEW_MS = 15 * 60_000;

/** The key every node derives for `purpose` from the cluster secret. */
export function deriveClusterKey(secret: string, purpose: string): Uint8Array {
  return hmacSha256(new TextEncoder().encode(secret), `arx/cluster/${purpose}`);
}

interface PeerState {
  running: Promise<void> | null;
  again: boolean;
  up: boolean | null;
}

export interface ClusterOptions {
  store: Store;
  config: ClusterConfig;
  version: string;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (event: Record<string, unknown>) => void;
}

export class ClusterNode {
  private readonly store: Store;
  private readonly config: ClusterConfig;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly log: (event: Record<string, unknown>) => void;
  private readonly peers = new Map<string, PeerState>();
  /**
   * Configured addresses that turned out to be another name of a known node, or this very node (a shared
   * `ARX_CLUSTER_PEERS` lists everyone). Nodes talk through the addresses they announce themselves.
   */
  private readonly aliases = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private pokeTimer: ReturnType<typeof setTimeout> | null = null;
  private firstRoundDone = false;

  private constructor(
    private readonly opts: ClusterOptions,
    private readonly authKey: Uint8Array,
    private readonly sealKey: SymmetricKey,
  ) {
    this.store = opts.store;
    this.config = opts.config;
    this.fetchFn = opts.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = opts.now ?? Date.now;
    this.log =
      opts.log ?? ((e) => console.log(JSON.stringify({ t: new Date(this.now()).toISOString(), ...e })));
  }

  static async create(opts: ClusterOptions): Promise<ClusterNode> {
    const { secret } = opts.config;
    const sealKey = await SymmetricKey.import(deriveClusterKey(secret, 'seal'));
    const node = new ClusterNode(opts, deriveClusterKey(secret, 'auth'), sealKey);
    opts.store.announceSelf(opts.config.url);
    return node;
  }

  /** Starts the timers. Tests drive `sync()` by hand instead. */
  start(): void {
    this.store.onChange = () => this.schedulePoke();
    this.timer = setInterval(() => void this.sync(), POLL_MS);
    void this.sync();
    this.schedulePoke();
  }

  stop(): void {
    this.store.onChange = () => {};
    if (this.timer) clearInterval(this.timer);
    if (this.pokeTimer) clearTimeout(this.pokeTimer);
  }

  // ---------------------------------------------------------------------------------------- membership

  /** Addresses clients may use, this node included. */
  nodes(): string[] {
    const urls: string[] = [];
    for (const [url, row] of this.store.nodesByUrl()) if (!row.removed) urls.push(url);
    return urls.sort();
  }

  /**
   * Addresses taken out of the cluster and not given to a new node since. A client that still has one in its
   * list learns here that waiting for it is no use: it comes back only empty.
   */
  removed(): string[] {
    const urls: string[] = [];
    for (const [url, row] of this.store.nodesByUrl()) if (row.removed) urls.push(url);
    return urls.sort();
  }

  /** Whether this node has talked to its peers since it started, so that it is not serving old data. */
  synced(): boolean {
    return this.firstRoundDone;
  }

  private peerUrls(): string[] {
    const known = this.store.nodesByUrl();
    const urls = new Set<string>();
    for (const [url, row] of known) if (!row.removed) urls.add(url);
    for (const url of this.config.peers) if (!known.has(url)) urls.add(url);
    urls.delete(this.config.url);
    for (const url of this.aliases) urls.delete(url);
    return [...urls];
  }

  private isRemoved(): boolean {
    return this.store.node(this.store.nodeId)?.removed === 1;
  }

  // -------------------------------------------------------------------------------------------- signing

  private signature(method: string, pathAndQuery: string, ts: string, id: string, url: string): string {
    return toB64Url(hmacSha256(this.authKey, [method, pathAndQuery, ts, id, url].join('\n')));
  }

  private signedHeaders(method: string, pathAndQuery: string) {
    const ts = String(this.now());
    const signature = this.signature(method, pathAndQuery, ts, this.store.nodeId, this.config.url);
    return {
      signature,
      headers: {
        'user-agent': `arx-cluster/${this.opts.version}`,
        'x-arx-node-id': this.store.nodeId,
        'x-arx-node-url': this.config.url,
        'x-arx-ts': ts,
        'x-arx-signature': signature,
      },
    };
  }

  /** Checks a peer's request; returns its signature (responses are bound to it) and who it came from. */
  private verify(req: Request, url: URL): { signature: string; id: string; peerUrl: string } {
    const denied = (why: string) => new HttpError(401, 'unauthorized', why);
    const id = req.headers.get('x-arx-node-id') ?? '';
    const peerUrl = req.headers.get('x-arx-node-url') ?? '';
    const ts = req.headers.get('x-arx-ts') ?? '';
    const signature = req.headers.get('x-arx-signature') ?? '';
    const expected = this.signature(req.method, `${url.pathname}${url.search}`, ts, id, peerUrl);
    let given: Uint8Array;
    try {
      given = fromB64Url(signature);
    } catch {
      throw denied('bad signature');
    }
    const want = fromB64Url(expected);
    if (given.length !== want.length || !timingSafeEqual(given, want)) throw denied('bad signature');
    if (Math.abs(this.now() - Number(ts)) > MAX_CLOCK_SKEW_MS) {
      throw denied('clocks differ too much; check NTP on both nodes');
    }
    return { signature, id, peerUrl };
  }

  // ------------------------------------------------------------------------------- serving other nodes

  /** `/api/cluster/*`. */
  async handle(req: Request, url: URL): Promise<Response> {
    const peer = this.verify(req, url);
    const row = this.store.node(peer.id);
    if (row?.removed) throw new HttpError(403, 'forbidden', 'this node was removed from the cluster');
    if (!row && peer.id !== this.store.nodeId) {
      // Version 0: the node's own row, once pulled, is authoritative.
      this.store.db.transaction(() => {
        this.store.putNode({ id: peer.id, url: peer.peerUrl, version: 0, removed: 0 });
      })();
      this.log({ event: 'cluster_node_joined', node: peer.id, url: peer.peerUrl });
    }

    if (url.pathname === '/api/cluster/changes' && req.method === 'GET') {
      const raw = url.searchParams.get('since') ?? '0';
      if (!/^\d+$/.test(raw)) throw new HttpError(400, 'bad_request', 'since must be a number');
      const self = this.store.node(this.store.nodeId);
      if (!self) throw new Error('this node is not announced');
      const page = readChanges(this.store, self, Number(raw));
      return json({ sealed: await this.sealKey.encryptJson(page, peer.signature) });
    }
    if (url.pathname === '/api/cluster/poke' && req.method === 'POST') {
      if (peer.peerUrl !== this.config.url) void this.pull(peer.peerUrl);
      return ok();
    }
    throw new HttpError(404, 'not_found', 'not found');
  }

  // ----------------------------------------------------------------------------------- talking to others

  /** One round: pulls from every peer, whatever is reachable. */
  async sync(): Promise<void> {
    if (this.isRemoved()) {
      this.log({ event: 'cluster_node_removed', node: this.store.nodeId });
      this.stop();
      this.firstRoundDone = true;
      return;
    }
    await Promise.all(this.peerUrls().map((url) => this.pull(url)));
    this.firstRoundDone = true;
  }

  /** Pulls from every peer now, and names those that could not be reached. */
  async catchUp(): Promise<string[]> {
    const urls = this.peerUrls();
    await Promise.all(urls.map((url) => this.pull(url)));
    return urls.filter((url) => this.peers.get(url)?.up === false);
  }

  /** Pulls from a peer; a request during a running pull runs once more after it. Never rejects. */
  private pull(url: string): Promise<void> {
    let state = this.peers.get(url);
    if (!state) {
      state = { running: null, again: false, up: null };
      this.peers.set(url, state);
    }
    const peer = state;
    if (peer.running) {
      peer.again = true;
      return peer.running;
    }
    const run = async () => {
      do {
        peer.again = false;
        try {
          await this.pullPages(url);
          if (peer.up !== true) this.log({ event: 'cluster_peer_up', url });
          peer.up = true;
        } catch (e) {
          if (peer.up !== false) this.log({ event: 'cluster_peer_down', url, error: String(e) });
          peer.up = false;
        }
      } while (peer.again);
      peer.running = null;
    };
    peer.running = run();
    return peer.running;
  }

  private async pullPages(url: string): Promise<void> {
    let reinstalledAs: string | null = null;
    for (let i = 0; i < MAX_PAGES; i++) {
      const id: string | undefined = reinstalledAs ?? this.store.nodesByUrl().get(url)?.id;
      const since = id ? this.store.peerCursor(id) : 0;
      const path = `/api/cluster/changes?since=${since}`;
      const { headers, signature } = this.signedHeaders('GET', path);
      const res = await this.fetchFn(`${url}${path}`, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(PULL_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const { sealed } = (await res.json()) as { sealed: string };
      const body = (await this.sealKey.decryptJson(sealed, signature)) as { protocol?: number };
      if (body.protocol !== PROTOCOL) {
        throw new Error(`peer speaks protocol ${body.protocol}, this node ${PROTOCOL}: update both`);
      }
      const page = ChangePage.parse(body);
      if (page.node.id === this.store.nodeId) {
        if (page.node.url !== this.config.url) {
          throw new Error(
            `${page.node.url} has this node's id: its database was copied. Give one of them an empty data directory`,
          );
        }
        this.aliases.add(url);
        return;
      }
      if (page.node.url !== url) {
        // Another name of that node. Its cursor is kept under the address it announces itself.
        learnNode(this.store, page.node);
        this.aliases.add(url);
        await this.pull(page.node.url);
        return;
      }
      if (id && id !== page.node.id && since > 0) {
        // Reinstalled on the same address: the cursor belongs to its previous life. Start over.
        reinstalledAs = page.node.id;
        continue;
      }
      const { conflicts } = applyChanges(this.store, page);
      if (conflicts > 0) this.log({ event: 'cluster_item_conflicts', url, conflicts });
      if (!page.more) return;
    }
    throw new Error('peer never finished its feed');
  }

  private schedulePoke(): void {
    if (this.pokeTimer) return;
    this.pokeTimer = setTimeout(() => {
      this.pokeTimer = null;
      void this.pokeAll();
    }, POKE_DELAY_MS);
  }

  /** Asks every peer to pull. Failures are fine: the timers catch up. */
  async pokeAll(): Promise<void> {
    await Promise.all(
      this.peerUrls().map(async (url) => {
        const path = '/api/cluster/poke';
        const { headers } = this.signedHeaders('POST', path);
        await this.fetchFn(`${url}${path}`, {
          method: 'POST',
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(POKE_TIMEOUT_MS),
        }).catch(() => undefined);
      }),
    );
  }
}
