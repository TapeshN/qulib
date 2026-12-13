import { assertHttpUrl } from '@qulib/core';

export type FormLoginAuthOriginsResult =
  | { ok: true; origins: string[] }
  | { ok: false; message: string };

/**
 * The single place an MCP form-login run decides which origins may receive the host-local
 * credential. The answer is explicit: requested ∩ (host-approved ∪ target) ∩ handle-bound.
 *
 * - `requested` is the caller's `allowedAuthOrigins`, or just the login origin when none are given.
 *   Nothing else widens it — in particular `allowInitialIdpRedirect` is not an input here.
 * - Host-approved means the target origin or an entry in host QULIB_MCP_ALLOWED_AUTH_ORIGINS.
 *   Checked before the credential handle is read, so a policy violation never touches the handle.
 * - Handle-bound means listed in the handle file's immutable `allowedOrigins`. Pass `handleBound`
 *   once the handle has been resolved; omit it for the pre-credential host check. Core approves the
 *   target origin and navigates to the login origin on every run, so the handle must bind those
 *   two as well as every requested origin: nothing core can send the credential to is unbound.
 *
 * Any requested origin that fails a check is refused (never silently dropped), so the caller
 * gets a policy error instead of a run against a narrower set than it asked for.
 */
export function intersectFormLoginAuthOrigins(params: {
  targetOrigin: string;
  loginUrl: string;
  requested?: readonly string[];
  hostAllowed: ReadonlySet<string>;
  handleBound?: ReadonlySet<string>;
}): FormLoginAuthOriginsResult {
  const loginOrigin = assertHttpUrl(params.loginUrl, 'auth.loginUrl').origin;
  const hostApproved = (origin: string) => origin === params.targetOrigin || params.hostAllowed.has(origin);

  if (!hostApproved(loginOrigin)) {
    return {
      ok: false,
      message: `Cross-origin auth.loginUrl "${loginOrigin}" is not permitted by host QULIB_MCP_ALLOWED_AUTH_ORIGINS.`,
    };
  }

  const requested =
    params.requested && params.requested.length > 0
      ? params.requested.map((raw) => assertHttpUrl(raw, 'auth.allowedAuthOrigins').origin)
      : [loginOrigin];

  if (params.handleBound) {
    for (const [label, origin] of [
      ['target origin', params.targetOrigin],
      ['login origin', loginOrigin],
    ] as const) {
      if (!params.handleBound.has(origin)) {
        return {
          ok: false,
          message: `Credential handle origin mismatch: the ${label} "${origin}" is not in the handle's immutable allowedOrigins binding.`,
        };
      }
    }
  }

  const origins: string[] = [];
  for (const origin of requested) {
    if (!hostApproved(origin)) {
      return {
        ok: false,
        message: `Requested auth origin "${origin}" is not in host-owned QULIB_MCP_ALLOWED_AUTH_ORIGINS; untrusted MCP input cannot expand approved credential origins.`,
      };
    }
    if (params.handleBound && !params.handleBound.has(origin)) {
      return {
        ok: false,
        message: `Credential handle origin mismatch: requested auth origin "${origin}" is not in the handle's immutable allowedOrigins binding.`,
      };
    }
    if (!origins.includes(origin)) origins.push(origin);
  }
  return { ok: true, origins };
}
