/** Typed HTTP client for the Arx server. Every response is validated against the shared contract. */
import {
  AccountInfo,
  type BatchCreateRequest,
  BatchCreateResponse,
  type ChangePasswordRequest,
  type ErrorCode,
  ErrorResponse,
  ItemResponse,
  type LoginRequest,
  PreloginResponse,
  type PutItemRequest,
  type RegisterRequest,
  type ResolveConflictRequest,
  ResolveConflictResponse,
  type RestoreItemsRequest,
  RestoreItemsResponse,
  type RotateKeyRequest,
  ServerInfo,
  SessionResponse,
  SessionsResponse,
  SyncResponse,
  type TwoFactorDisableRequest,
  TwoFactorEnableResponse,
  TwoFactorSetupResponse,
} from '@arx/shared';
import { z } from 'zod';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly body?: ErrorResponse,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export class NetworkError extends Error {
  constructor(cause: unknown) {
    super('server unreachable', { cause });
    this.name = 'NetworkError';
  }
}

/**
 * How long a request may wait for the server to start answering. A node that hangs must not hold a client
 * back from another one for as long as the browser would wait.
 */
const RESPONSE_TIMEOUT_MS = 15_000;
/** The answer itself, and calls that upload a whole vault: these take as long as the connection needs. */
const TRANSFER_TIMEOUT_MS = 5 * 60_000;

const Ok = z.object({ ok: z.literal(true) });

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

export class ApiClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private token: string | null = null,
    private readonly fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
    private readonly timeoutMs: number = RESPONSE_TIMEOUT_MS,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  setToken(token: string | null): void {
    this.token = token;
  }

  private async request<T>(
    method: Method,
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
    timeoutMs: number = this.timeoutMs,
  ): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const controller = new AbortController();
    let timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    let text: string;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
      });
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), TRANSFER_TIMEOUT_MS);
      text = await res.text();
    } catch (e) {
      throw new NetworkError(e);
    } finally {
      clearTimeout(timer);
    }
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!res.ok) {
      const parsed = ErrorResponse.safeParse(json);
      if (parsed.success) throw new ApiError(res.status, parsed.data.error, parsed.data.message, parsed.data);
      throw new ApiError(res.status, res.status === 401 ? 'unauthorized' : 'internal', `HTTP ${res.status}`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new ApiError(res.status, 'internal', 'unexpected response from server');
    return parsed.data;
  }

  info() {
    return this.request('GET', '/api/info', ServerInfo);
  }

  prelogin(email: string) {
    return this.request('POST', '/api/auth/prelogin', PreloginResponse, { email });
  }

  register(req: RegisterRequest) {
    return this.request('POST', '/api/auth/register', SessionResponse, req);
  }

  login(req: LoginRequest) {
    return this.request('POST', '/api/auth/login', SessionResponse, req);
  }

  logout() {
    return this.request('POST', '/api/auth/logout', Ok, {});
  }

  account() {
    return this.request('GET', '/api/account', AccountInfo);
  }

  sync(since: number) {
    return this.request('GET', `/api/sync?since=${since}`, SyncResponse);
  }

  putItem(id: string, req: PutItemRequest) {
    return this.request('PUT', `/api/items/${encodeURIComponent(id)}`, ItemResponse, req);
  }

  deleteItem(id: string, baseRevision: number) {
    return this.request(
      'DELETE',
      `/api/items/${encodeURIComponent(id)}?baseRevision=${baseRevision}`,
      ItemResponse,
    );
  }

  restoreItems(req: RestoreItemsRequest) {
    return this.request('POST', '/api/items/restore', RestoreItemsResponse, req, TRANSFER_TIMEOUT_MS);
  }

  batchCreate(req: BatchCreateRequest) {
    return this.request('POST', '/api/items/batch', BatchCreateResponse, req, TRANSFER_TIMEOUT_MS);
  }

  resolveConflict(id: string, revision: number, req: ResolveConflictRequest) {
    return this.request(
      'POST',
      `/api/items/${encodeURIComponent(id)}/conflicts/${revision}`,
      ResolveConflictResponse,
      req,
    );
  }

  changePassword(req: ChangePasswordRequest) {
    return this.request('POST', '/api/account/password', Ok, req);
  }

  rotateKey(req: RotateKeyRequest) {
    return this.request('POST', '/api/account/rotate-key', Ok, req, TRANSFER_TIMEOUT_MS);
  }

  deleteAccount(authKey: string) {
    return this.request('POST', '/api/account/delete', Ok, { authKey });
  }

  sessions() {
    return this.request('GET', '/api/account/sessions', SessionsResponse);
  }

  revokeSession(id: string) {
    return this.request('DELETE', `/api/account/sessions/${encodeURIComponent(id)}`, Ok);
  }

  twoFactorSetup(authKey: string) {
    return this.request('POST', '/api/account/2fa/setup', TwoFactorSetupResponse, { authKey });
  }

  twoFactorEnable(code: string) {
    return this.request('POST', '/api/account/2fa/enable', TwoFactorEnableResponse, { code });
  }

  twoFactorDisable(req: TwoFactorDisableRequest) {
    return this.request('POST', '/api/account/2fa/disable', Ok, req);
  }
}
