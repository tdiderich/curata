/**
 * Startup check for the AUTH_MODE default. An unset AUTH_MODE falls back to
 * "none", which makes every route, /api/mcp included, unauthenticated with
 * full read/write on the first org. That default is right for local dev and
 * self-hosting behind a trusted network, so it stays; but a production build
 * that never set AUTH_MODE is far more likely a missed env var than a choice,
 * so say so loudly. Setting AUTH_MODE=none explicitly silences the warning.
 */
export function authModeStartupWarning(env: Record<string, string | undefined>): string | null {
  // header mode with no header to read fails closed (every request is
  // signed out), which looks like an outage; say why, in every environment.
  if (env.AUTH_MODE === "header" && !env.CURATA_TRUSTED_EMAIL_HEADER?.trim()) {
    return (
      "[curata] AUTH_MODE=header but CURATA_TRUSTED_EMAIL_HEADER is not set, so no request " +
      "can sign in. Set it to the header your auth proxy puts the signed-in email in."
    );
  }
  if (env.NODE_ENV !== "production") return null;
  if (env.AUTH_MODE !== undefined && env.AUTH_MODE !== "") return null;
  return (
    "[curata] AUTH_MODE is not set, so it defaults to \"none\": every request, " +
    "including /api/mcp and /api/mcp/stream, is unauthenticated with full read/write " +
    "access. Set AUTH_MODE to tailscale, header, oauth or clerk, or set AUTH_MODE=none " +
    "explicitly if this deployment is only reachable from a trusted network."
  );
}
