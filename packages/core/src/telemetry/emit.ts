import type { TelemetryEvent, TelemetryEventKind, TelemetrySink } from './telemetry.interface.js';
import { sanitizeUrlPathname } from '../security/url-safety.js';

export function emitTelemetry(
  sink: TelemetrySink | undefined,
  kind: TelemetryEventKind,
  sessionId: string,
  metadata: TelemetryEvent['metadata'],
  durationMs?: number
): void {
  if (!sink) return;
  sink.emit({
    kind,
    timestamp: new Date().toISOString(),
    sessionId,
    metadata,
    ...(durationMs !== undefined && { durationMs }),
  });
}

/**
 * Strip userinfo, query string, fragment, AND credential-bearing path tokens
 * (e.g. `/reset/<token>`, `/magic/<token>`, high-entropy bearer segments)
 * before emitting a URL in telemetry or decision logs.
 *
 * Returns `'[redacted-non-url]'` on malformed or non-HTTP(S) inputs and never throws.
 */
export function redactUrlForTelemetry(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return '[redacted-non-url]';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '[redacted-non-url]';
  }
  const safePath = sanitizeUrlPathname(parsed.pathname);
  return `${parsed.protocol}//${parsed.host}${safePath}`;
}
