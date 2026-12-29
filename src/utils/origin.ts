// Origin and Host validation for POST /mcp, and the HTTP bind address
// (DNS-rebinding mitigation; the spec requires servers to validate Origin).
//
// Origin rules: a missing Origin, non-http(s) schemes and loopback hosts are
// allowed, and so is the literal "null" except on a loopback bind, where any web
// page could send it from a sandboxed iframe to reach the local server; any other
// http(s) Origin must match the allowlist; an Origin that does not parse is denied.

export type OriginAllowlist = RegExp[] | "*";

const DEFAULT_WEB_HOST_PATTERNS: RegExp[] = [
  /^claude\.ai$/i, /^.+\.claude\.ai$/i,
  /^claude\.com$/i, /^.+\.claude\.com$/i,
  /^chatgpt\.com$/i, /^.+\.chatgpt\.com$/i,
  /^openai\.com$/i, /^.+\.openai\.com$/i,
  /^mistral\.ai$/i, /^.+\.mistral\.ai$/i,
];

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const LOOPBACK_BINDS = new Set(["localhost", "127.0.0.1", "::1"]);

function entryToHostPattern(entry: string): RegExp {
  let host = entry;
  try { host = new URL(entry).hostname; } catch { /* a bare hostname or glob */ }
  const wildcard = host.startsWith("*.");
  const escaped = (wildcard ? host.slice(2) : host).replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(wildcard ? `^.+\\.${escaped}$` : `^${escaped}$`, "i");
}

/** Unset or blank → defaults; "*" → "*"; otherwise a comma-separated list of
 *  origins, hostnames or `*.host` globs that REPLACES the defaults. */
export function parseMcpAllowedOrigins(raw: string | undefined): OriginAllowlist {
  if (!raw || raw.trim() === "") return [...DEFAULT_WEB_HOST_PATTERNS];
  if (raw.trim() === "*") return "*";
  return raw.split(",").map((s) => s.trim()).filter(Boolean).map(entryToHostPattern);
}

export function isAllowedOrigin(origin: string | undefined, allowlist: OriginAllowlist, allowNull: boolean): boolean {
  if (origin === undefined) return true;
  if (origin === "null") return allowNull || allowlist === "*";
  let u: URL;
  try { u = new URL(origin); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return true;
  if (LOOPBACK_HOSTS.includes(u.hostname)) return true;
  if (allowlist === "*") return true;
  return allowlist.some((re) => re.test(u.hostname));
}

/** An empty list means the Host check is off. */
export function isAllowedHost(hostHeader: string | undefined, allowedHosts: string[]): boolean {
  if (allowedHosts.length === 0) return true;
  if (!hostHeader) return false;
  let hostname: string;
  try { hostname = new URL(`http://${hostHeader}`).hostname; } catch { return false; }
  return allowedHosts.some((h) => h.toLowerCase() === hostname);
}

/**
 * Where to listen. `undefined` keeps Node's default (all interfaces, IPv6
 * included), which hosted runs need: Railway's edge reaches the container over
 * IPv6. A local run binds loopback. MCP_BIND_HOST (not HOST, which shells and
 * toolchains set) overrides both.
 */
export function resolveBindHost(env: NodeJS.ProcessEnv): string | undefined {
  const override = env.MCP_BIND_HOST?.trim();
  if (override) return override;
  return env.RAILWAY_PUBLIC_DOMAIN?.trim() ? undefined : "127.0.0.1";
}

export function isLoopbackBind(bindHost: string | undefined): boolean {
  return bindHost !== undefined && LOOPBACK_BINDS.has(bindHost);
}

/**
 * Hosts POST /mcp answers to. Configured hosts (MCP_ALLOWED_HOSTS, the Railway
 * domain) plus loopback; with none configured, loopback only when the bind is
 * loopback. An empty list (non-loopback bind, nothing configured) turns the
 * check off.
 */
export function resolveAllowedHosts(env: NodeJS.ProcessEnv, bindHost: string | undefined): string[] {
  const configured = [
    ...(env.MCP_ALLOWED_HOSTS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    env.RAILWAY_PUBLIC_DOMAIN?.trim(),
  ].filter((h): h is string => !!h);
  if (configured.length) return [...configured, ...LOOPBACK_HOSTS];
  return isLoopbackBind(bindHost) ? [...LOOPBACK_HOSTS] : [];
}
