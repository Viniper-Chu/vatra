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

function isBlockedPrivateUrl(parsed: URL): boolean {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return true;
  const host = parsed.hostname.toLowerCase();
  if (host === "169.254.169.254" || host === "metadata.google.internal") return true;
  return false;
}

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
    const res = await fetch(parsed.toString(), {
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0 Safari/537.36",
        Accept: "text/html,application/json,text/plain,*/*",
      },
      signal: timerCtrl.signal,
    });
    if (!res.ok) {
      return { output: `抓取页面失败（HTTP ${res.status}）：${parsed.toString()}`, isError: true };
    }
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const raw = await res.text();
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
