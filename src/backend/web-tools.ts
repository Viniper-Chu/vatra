import { isIP } from "node:net";
import type { ToolSchemaDef } from "./providers/types";

export const WEB_SEARCH_TOOL_DEF: ToolSchemaDef = {
  name: "web_search",
  description:
    "实时联网搜索公开网页资料、文档、新闻与技术方案，返回标题、链接与摘要（无需 API 密钥）。",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "检索关键词" },
      maxResults: { type: "integer", description: "返回条数上限（默认 6，最多 12）" },
    },
    required: ["query"],
  },
};

export const WEB_FETCH_TOOL_DEF: ToolSchemaDef = {
  name: "web_fetch",
  description: "抓取并清洗指定 http/https 网页或公开接口正文，转为便于阅读的纯文本/Markdown。",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "完整 http:// 或 https:// 地址" },
      maxChars: { type: "integer", description: "返回最大字符数（默认 18000，上限 48000）" },
    },
    required: ["url"],
  },
};

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/gu, "&")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&nbsp;/gu, " ")
    .replace(/&#(\d+);/gu, (_m, n) => String.fromCharCode(Number(n) || 32));
}

function htmlToPlainText(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/giu, " ")
      .replace(/<style[\s\S]*?<\/style>/giu, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/giu, " ")
      .replace(/<\/?(?:p|div|section|article|header|footer|h[1-6]|li|tr|blockquote|pre)[^>]*>/giu, "\n")
      .replace(/<br\s*\/?>/giu, "\n")
      .replace(/<[^>]+>/gu, " "),
  )
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .replace(/[ \t]{2,}/gu, " ")
    .trim();
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isBlockedPrivateUrl(parsed: URL): boolean {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (!rawHost) return true;
  if (
    rawHost === "localhost" ||
    rawHost.endsWith(".localhost") ||
    rawHost.endsWith(".local") ||
    rawHost.endsWith(".internal") ||
    rawHost === "metadata.google.internal"
  ) {
    return true;
  }
  const ipVer = isIP(rawHost);
  if (ipVer === 4) return isBlockedIpv4(rawHost);
  if (ipVer === 6) {
    if (rawHost === "::1" || rawHost === "::" || rawHost.startsWith("fe80:") || rawHost.startsWith("fc") || rawHost.startsWith("fd")) {
      return true;
    }
    if (rawHost.startsWith("::ffff:")) {
      return isBlockedIpv4(rawHost.slice(7));
    }
  }
  return false;
}

const WEB_FETCH_MAX_BYTES = 2 * 1024 * 1024;
const WEB_FETCH_MAX_REDIRECTS = 4;

export async function executeWebSearch(
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ output: string; isError?: boolean }> {
  const query = String(args.query ?? "").trim();
  if (!query) {
    return { output: "搜索关键词 query 不能为空。", isError: true };
  }
  const maxResults = Math.min(12, Math.max(1, Number(args.maxResults ?? 6) || 6));
  const timerCtrl = new AbortController();
  const onAbort = () => timerCtrl.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(() => timerCtrl.abort(), 12000);

  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
      signal: timerCtrl.signal,
    });
    if (!res.ok) {
      return { output: `联网搜索请求失败（HTTP ${res.status}）。`, isError: true };
    }
    const html = await res.text();
    const hits: Array<{ title: string; url: string; snippet: string }> = [];
    const anchorRe = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/giu;
    const snippetRe = /<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/giu;

    const anchors = [...html.matchAll(anchorRe)];
    const snippets = [...html.matchAll(snippetRe)];

    for (let i = 0; i < Math.min(maxResults, anchors.length); i++) {
      let href = decodeHtmlEntities(anchors[i][1] ?? "");
      try {
        if (href.startsWith("//")) href = `https:${href}`;
        const parsed = new URL(href, "https://duckduckgo.com");
        const uddg = parsed.searchParams.get("uddg");
        if (uddg) href = uddg;
      } catch {
        // keep raw href
      }
      const title = htmlToPlainText(anchors[i][2] ?? "");
      const rawSnip = snippets[i]?.[1] ?? snippets[i]?.[2] ?? "";
      const snippet = htmlToPlainText(rawSnip);
      if (title && href) {
        hits.push({ title, url: href, snippet });
      }
    }

    if (hits.length === 0) {
      return { output: `未检出「${query}」的公开搜索结果（可换用英文关键词或直接指定 URL 调用 web_fetch）。` };
    }
    const formatted = hits
      .map((h, idx) => `${idx + 1}. **${h.title}**\n   链接：${h.url}${h.snippet ? `\n   摘要：${h.snippet}` : ""}`)
      .join("\n\n");
    return { output: formatted };
  } catch (err) {
    return {
      output: `联网搜索异常：${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
  }
}

export async function executeWebFetch(
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ output: string; isError?: boolean }> {
  const rawUrl = String(args.url ?? "").trim();
  if (!rawUrl) {
    return { output: "缺少目标网址 url。", isError: true };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { output: `无效的 URL 地址：${rawUrl}`, isError: true };
  }
  if (isBlockedPrivateUrl(parsed)) {
    return { output: "仅允许抓取公网 http:// 或 https:// 页面。", isError: true };
  }

  const maxChars = Math.min(48000, Math.max(1000, Number(args.maxChars ?? 18000) || 18000));
  const timerCtrl = new AbortController();
  const onAbort = () => timerCtrl.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(() => timerCtrl.abort(), 15000);

  try {
    let currentUrl = parsed;
    let res: Response | null = null;
    for (let hop = 0; hop <= WEB_FETCH_MAX_REDIRECTS; hop++) {
      res = await fetch(currentUrl.toString(), {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0 Safari/537.36",
          Accept: "text/html,application/json,text/plain,*/*",
        },
        redirect: "manual",
        signal: timerCtrl.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) break;
        if (hop === WEB_FETCH_MAX_REDIRECTS) {
          return { output: `重定向次数过多（>${WEB_FETCH_MAX_REDIRECTS}）：${currentUrl.toString()}`, isError: true };
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(loc, currentUrl);
        } catch {
          return { output: `无效的重定向目标：${loc}`, isError: true };
        }
        if (isBlockedPrivateUrl(nextUrl)) {
          return { output: `已拦截重定向至内网或受限地址：${nextUrl.toString()}`, isError: true };
        }
        currentUrl = nextUrl;
        continue;
      }
      break;
    }
    if (!res || !res.ok) {
      return { output: `抓取页面失败（HTTP ${res?.status ?? "unknown"}）：${currentUrl.toString()}`, isError: true };
    }
    const contentLenHeader = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLenHeader) && contentLenHeader > WEB_FETCH_MAX_BYTES) {
      return { output: `页面体积超过 2 MB 上限（${contentLenHeader} 字节），已拒绝抓取。`, isError: true };
    }
    const reader = res.body?.getReader();
    let raw = "";
    if (reader) {
      const chunks: Buffer[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > WEB_FETCH_MAX_BYTES) {
            await reader.cancel();
            return { output: "页面响应流超过 2 MB 上限，已中止读取。", isError: true };
          }
          chunks.push(Buffer.from(value));
        }
      }
      raw = Buffer.concat(chunks).toString("utf8");
    } else {
      raw = await res.text();
    }
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const text = ct.includes("html") ? htmlToPlainText(raw) : raw.trim();
    const truncated = text.length > maxChars ? `${text.slice(0, maxChars)}\n\n...(正文已截断，总长 ${text.length} 字符)` : text;
    return {
      output: truncated || "（页面正文为空）",
    };
  } catch (err) {
    return {
      output: `抓取页面异常：${err instanceof Error ? err.message : String(err)}`,
      isError: true,
    };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
  }
}
