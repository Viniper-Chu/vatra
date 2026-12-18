import { isIP } from "node:net";

function isLoopbackHostname(rawHost: string): boolean {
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

function isBlockedIpv4(ip: string): boolean {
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

/** 「本地连接」的唯一判定口径（P-9 决定）：标记为本地，或免密且地址为回环。保存连接时以同一口径推导 isLocal 标记。 */
export function isLocalConnectionEndpoint(conn: {
  isLocal?: boolean;
  requiresApiKey?: boolean;
  baseUrl: string;
}): boolean {
  return Boolean(conn.isLocal) || (!conn.requiresApiKey && isLoopbackUrl(conn.baseUrl));
}

/** 校验外发请求 URL，按场景强制 HTTPS 或拦截元数据和私网地址。 */
export function assertSafeExternalFetchUrl(
  rawUrl: string,
  opts?: { requireHttps?: boolean; allowLoopback?: boolean },
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的目标 URL：${rawUrl}`);
  }
  if (opts?.requireHttps) {
    if (parsed.protocol !== "https:") {
      throw new Error("仅支持通过 HTTPS 安全链接访问目标资源。");
    }
  } else if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`不支持的请求协议：${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (host === "metadata.google.internal" || host === "169.254.169.254" || host === "0.0.0.0") {
    throw new Error(`安全策略拦截受保护的地址：${host}`);
  }
  if (!opts?.allowLoopback && isBlockedPrivateUrl(parsed)) {
    throw new Error(`安全策略拦截内网或本机私有地址：${parsed.hostname}`);
  }
  return parsed;
}

/** 连接 base URL 的规范形式：去首尾空白与末尾斜杠（拼接路径、比较连接目标均以此为准）。 */
export function trimBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/u, "");
}
