import { isIP } from "node:net";

export function isLoopbackHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/gu, "");
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1"
  );
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function isBlockedPrivateUrl(parsed: URL): boolean {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (!rawHost) return true;
  if (
    isLoopbackHostname(rawHost) ||
    rawHost.endsWith(".local") ||
    rawHost.endsWith(".internal") ||
    rawHost === "metadata.google.internal"
  ) {
    return true;
  }
  const ipVer = isIP(rawHost);
  if (ipVer === 4) return isBlockedIpv4(rawHost);
  if (ipVer === 6) {
    if (
      rawHost === "::1" ||
      rawHost === "::" ||
      rawHost.startsWith("fe80:") ||
      rawHost.startsWith("fc") ||
      rawHost.startsWith("fd")
    ) {
      return true;
    }
    if (rawHost.startsWith("::ffff:")) {
      return isBlockedIpv4(rawHost.slice(7));
    }
  }
  return false;
}

export function isLocalConnectionEndpoint(conn: {
  isLocal?: boolean;
  requiresApiKey?: boolean;
  baseUrl: string;
}): boolean {
  return Boolean(conn.isLocal) || (!conn.requiresApiKey && isLoopbackUrl(conn.baseUrl));
}
