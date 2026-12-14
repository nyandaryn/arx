/** Request/response helpers: errors, JSON bodies validated by the shared contract, security headers. */
import type { ErrorCode } from '@arx/shared';
import type { z } from 'zod';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly extra: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export const badRequest = (message: string) => new HttpError(400, 'bad_request', message);
export const unauthorized = (message = 'authentication required') =>
  new HttpError(401, 'unauthorized', message);
export const notFound = (message = 'not found') => new HttpError(404, 'not_found', message);

const API_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
};

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...API_HEADERS, ...headers },
  });
}

export const ok = () => json({ ok: true });

export function errorResponse(e: HttpError): Response {
  return json({ error: e.code, message: e.message, ...e.extra }, e.status, e.headers);
}

export async function readJson<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  const type = req.headers.get('content-type') ?? '';
  if (!type.toLowerCase().startsWith('application/json')) throw badRequest('expected application/json');
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw badRequest('malformed JSON');
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw badRequest(issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'invalid body');
  }
  return parsed.data;
}

/** Headers for the web vault's HTML and assets. */
export function webHeaders(opts: {
  hsts: boolean;
  html: boolean;
  connect?: string[];
}): Record<string, string> {
  const headers: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'cross-origin-opener-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  };
  if (opts.html) {
    headers['content-security-policy'] = [
      "default-src 'none'",
      // Argon2id runs as WebAssembly (hash-wasm), which needs 'wasm-unsafe-eval' — and nothing else.
      "script-src 'self' 'wasm-unsafe-eval'",
      "style-src 'self'",
      "img-src 'self' data: blob:",
      "font-src 'self'",
      // Other nodes of a cluster: the page moves to one when this server fails.
      ["connect-src 'self'", ...(opts.connect ?? [])].join(' '),
      "manifest-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; ');
  }
  if (opts.hsts) headers['strict-transport-security'] = 'max-age=31536000';
  return headers;
}
