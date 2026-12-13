import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Shared fixtures for MCP form-login origin tests (local servers, a 0600 credential handle, host env). */

export interface RecordedRequest {
  method: string;
  url: string;
  body: string;
}

export interface LocalServer {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

export async function startLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<LocalServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: req.method ?? 'GET', url: req.url ?? '/', body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export const HANDLE_USERNAME = 'reviewer@example.test';
export const HANDLE_PASSWORD = ['Mcp', 'Bound', 'Handle', '-58'].join('');

export function leaksFrom(server: LocalServer): RecordedRequest[] {
  return server.requests.filter(
    (r) =>
      r.method !== 'GET' ||
      r.body.includes(HANDLE_PASSWORD) ||
      r.body.includes(encodeURIComponent(HANDLE_USERNAME))
  );
}

export function page(res: http.ServerResponse, body: string): void {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><body>${body}</body></html>`);
}

export const LOGIN_FORM = (action: string): string =>
  `<form method="post" action="${action}">` +
  '<input id="email" type="email" name="email" />' +
  '<input id="password" type="password" name="password" />' +
  '<button type="submit">Sign in</button></form>';

/** Same-origin app: /login serves a POST form, /session sets the session cookie and lands on /workspace. */
export function sameOriginLoginApp(req: http.IncomingMessage, res: http.ServerResponse): void {
  if (req.method === 'POST' && req.url === '/session') {
    res.writeHead(302, {
      'set-cookie': 'app_session=authenticated; Path=/; HttpOnly',
      location: '/workspace',
    });
    res.end();
    return;
  }
  if (req.url === '/login') {
    page(res, LOGIN_FORM('/session'));
    return;
  }
  page(res, '<h1>Workspace</h1>');
}

const ENV_KEYS = [
  'QULIB_MCP_ALLOW_FORM_LOGIN',
  'QULIB_MCP_ALLOWED_AUTH_ORIGINS',
  'QULIB_MCP_CREDENTIALS_DIR',
  'QULIB_MCP_ALLOW_PRIVATE_TARGETS',
  'QULIB_ALLOWED_TARGET_ORIGINS',
] as const;

/**
 * Runs `fn` with an MCP host configured for form login against local servers: a 0600 credential
 * handle `bound-reviewer` bound to `handleOrigins`, and host QULIB_MCP_ALLOWED_AUTH_ORIGINS set to
 * `hostAuthOrigins`. Restores the environment afterwards.
 */
export async function withMcpFormLoginHost<T>(
  opts: { handleOrigins: string[]; hostAuthOrigins: string[] },
  fn: () => Promise<T>
): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const credDir = mkdtempSync(join(tmpdir(), 'qulib-mcp-idp-'));
  try {
    const handleFile = join(credDir, 'bound-reviewer.json');
    writeFileSync(
      handleFile,
      JSON.stringify({ username: HANDLE_USERNAME, password: HANDLE_PASSWORD, allowedOrigins: opts.handleOrigins }),
      'utf8'
    );
    chmodSync(handleFile, 0o600);
    process.env.QULIB_MCP_ALLOW_FORM_LOGIN = '1';
    if (opts.hostAuthOrigins.length > 0) {
      process.env.QULIB_MCP_ALLOWED_AUTH_ORIGINS = opts.hostAuthOrigins.join(',');
    } else {
      delete process.env.QULIB_MCP_ALLOWED_AUTH_ORIGINS;
    }
    process.env.QULIB_MCP_CREDENTIALS_DIR = credDir;
    process.env.QULIB_MCP_ALLOW_PRIVATE_TARGETS = '1';
    delete process.env.QULIB_ALLOWED_TARGET_ORIGINS;
    return await fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(credDir, { recursive: true, force: true });
  }
}

export function parseTool(res: { content: [{ type: 'text'; text: string }] }): {
  error?: { code: string; message: string };
  [k: string]: unknown;
} {
  return JSON.parse(res.content[0].text) as { error?: { code: string; message: string } };
}
