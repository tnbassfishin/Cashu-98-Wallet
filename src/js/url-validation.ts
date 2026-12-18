export type SafeUrlOptions = {
  allowLocalHttp?: boolean;
  allowOnionHttp?: boolean;
  disallowPrivateHosts?: boolean;
};

const LOCAL_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Returns true if the hostname refers to loopback, link-local, RFC1918 private
 * IPv4, unique-local/link-local IPv6, or local-only mDNS/internal domains.
 */
export function isPrivateOrLocalHost(hostname: string): boolean {
  let host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/(%25|%)[a-z0-9._-]+$/i, "")
    .replace(/\.+$/, "");
  // Canonicalize numeric/octal/hex IPv4 literals or uncompressed IPv6 addresses
  // when callers pass raw host strings directly without prior URL parsing.
  if (host && !host.includes("/") && !host.includes("?")) {
    try {
      const candidate = host.includes(":")
        ? `http://[${host}]/`
        : `http://${host}/`;
      const normalized = new URL(candidate).hostname
        .toLowerCase()
        .replace(/^\[|\]$/g, "")
        .replace(/\.+$/, "");
      if (normalized) {
        host = normalized;
      }
    } catch {
      // Keep original normalized host for explicit pattern checks below
    }
  }
  if (
    !host ||
    host === "localhost" ||
    host === "::" ||
    host === "::0" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:0" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0.0.0.0" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }

  // IPv4 literal check
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [a, b, c, d] = [
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4]),
    ];
    if (a > 255 || b > 255 || c > 255 || d > 255) {
      return true;
    }
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224
    ) {
      return true;
    }
  }

  // IPv6 unique-local (fc00::/7), link-local (fe80::/10), deprecated site-local
  // (fec0::/10), multicast (ff00::/8), IPv4-mapped (::ffff: / 0:0:0:0:0:ffff:),
  // IPv4-compatible (::x:y / ::a.b.c.d), NAT64 (64:ff9b::), 6to4 (2002::/16),
  // Teredo (2001::/32), documentation (2001:db8::/32), discard-only (100::/64),
  // all-zero unspecified
  if (host.includes(":")) {
    if (
      /^[0:]+$/.test(host) ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe8") ||
      host.startsWith("fe9") ||
      host.startsWith("fea") ||
      host.startsWith("feb") ||
      host.startsWith("fec") ||
      host.startsWith("fed") ||
      host.startsWith("fee") ||
      host.startsWith("fef") ||
      host.startsWith("ff") ||
      host.startsWith("64:ff9b:") ||
      host.startsWith("2002:") ||
      /^2001:(0{1,4}:|:)/.test(host) ||
      /^2001:0?db8:/.test(host) ||
      /^0?100:/.test(host) ||
      host.startsWith("::ffff:") ||
      /^(0{1,4}:){5}ffff:/i.test(host) ||
      /^::([0-9a-f]{1,4}:[0-9a-f]{1,4}|\d{1,3}(\.\d{1,3}){3})$/.test(host)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Validates that a URL uses HTTPS (or optionally HTTP for localhost/.onion)
 * and does not embed credentials.
 */
export function assertSafeHttpsUrl(
  rawUrl: string,
  options: SafeUrlOptions = {}
): URL {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("URL must be a non-empty string");
  }
  const trimmed = rawUrl.trim();
  if (/\s/.test(trimmed)) {
    throw new Error("Invalid URL format");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid URL format");
  }
  if (!parsed.hostname || parsed.hostname.includes("%")) {
    throw new Error("Invalid URL hostname");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URL must not contain embedded credentials");
  }
  if (options.disallowPrivateHosts && isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error("URL must not target a private or local host");
  }
  if (parsed.protocol === "https:") {
    return parsed;
  }
  if (parsed.protocol === "http:") {
    const hostname = parsed.hostname.toLowerCase();
    if (options.allowLocalHttp && LOCAL_HTTP_HOSTS.has(hostname)) {
      return parsed;
    }
    if (options.allowOnionHttp && hostname.endsWith(".onion")) {
      return parsed;
    }
  }
  throw new Error(`Insecure or unsupported URL protocol: ${parsed.protocol}`);
}

/**
 * Validates that a Nostr relay URL uses WSS, has no embedded credentials,
 * and does not target private/local network hosts.
 */
export function assertSafeWssRelayUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("Relay URL must be a non-empty string");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("Invalid relay URL format");
  }
  if (parsed.protocol !== "wss:") {
    throw new Error(
      `Insecure or unsupported relay protocol: ${parsed.protocol}`
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("Relay URL must not contain embedded credentials");
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new Error("Relay URL must not target a private or local host");
  }
  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Filters a list of candidate relay URLs to only safe public wss:// relays.
 */
export function filterSafeWssRelayUrls(relays?: string[]): string[] {
  if (!Array.isArray(relays)) return [];
  const valid: string[] = [];
  for (const relay of relays) {
    try {
      valid.push(assertSafeWssRelayUrl(relay));
    } catch {
      // Drop unsafe or malformed relay URLs
    }
  }
  return valid;
}

/**
 * Validates a bare hostname (optionally with port) for Lightning Addresses.
 */
export function assertValidHttpsOriginHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || /[\s/?#@\\]/.test(trimmed)) {
    throw new Error("Invalid hostname");
  }
  const parsed = assertSafeHttpsUrl(`https://${trimmed}`, {
    disallowPrivateHosts: true,
  });
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("Invalid hostname");
  }
  return parsed.host;
}

const SAFE_DATA_IMAGE_RE =
  /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

/**
 * Validates an untrusted external image URL (mint icon, Nostr avatar, LNURL image).
 * Allows only public HTTPS URLs or raster base64 data:image URIs (blocks http:,
 * private/local hosts, SVG scripts, and javascript: URIs).
 */
export function safeHttpsImageUrl(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== "string") return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return trimmed;
  }
  try {
    return assertSafeHttpsUrl(trimmed, {
      disallowPrivateHosts: true,
    }).toString();
  } catch {
    return undefined;
  }
}
