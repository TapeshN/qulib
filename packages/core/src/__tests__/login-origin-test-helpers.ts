import http from 'node:http';

export interface RecordedRequest {
  method: string;
  url: string;
  body: string;
}

export interface LocalServer {
  url: string;
  port: number;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

/** Ephemeral HTTP server on 127.0.0.1 that records every request (method, path, body). */
export async function startRecordingServer(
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
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** Requests that carried credential material or were anything other than a plain GET. */
export function credentialLeaks(
  server: LocalServer,
  secrets: { username: string; password: string }
): RecordedRequest[] {
  const needles = [
    secrets.password,
    encodeURIComponent(secrets.password),
    secrets.username,
    encodeURIComponent(secrets.username),
  ];
  return server.requests.filter(
    (r) => r.method !== 'GET' || needles.some((n) => r.body.includes(n) || r.url.includes(n))
  );
}

export function html(res: http.ServerResponse, body: string, status = 200): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><body>${body}</body></html>`);
}

export const LOGIN_FORM = (action: string, extra = ''): string =>
  `<form method="post" action="${action}">` +
  '<input id="email" type="email" name="email" />' +
  '<input id="password" type="password" name="password" />' +
  `<button type="submit" ${extra}>Sign in</button></form>`;
