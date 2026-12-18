import { isBlockedPrivateUrl } from "./net-policy";
import type { ToolSchemaDef } from "./providers/types";
import { errorMessage } from "../shared/errors";
import { clampIntArg, type IntArgSpec } from "./tools/int-arg";

const SEARCH_RESULTS_ARG = { def: 6, min: 1, max: 12 } satisfies IntArgSpec;
const FETCH_CHARS_ARG = { def: 18000, min: 1000, max: 48000 } satisfies IntArgSpec;

export const WEB_SEARCH_TOOL_DEF: ToolSchemaDef = {
  name: "web_search",
  description:
    "实时联网搜索公开网页资料、文档、新闻与技术方案，返回标题、链接与摘要（无需 API 密钥）。",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "检索关键词" },
      maxResults: { type: "integer", description: `返回条数上限（默认 ${SEARCH_RESULTS_ARG.def}，最多 ${SEARCH_RESULTS_ARG.max}）` },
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
      maxChars: { type: "integer", description: `返回最大字符数（默认 ${FETCH_CHARS_ARG.def}，上限 ${FETCH_CHARS_ARG.max}）` },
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

const WEB_FETCH_MAX_BYTES = 2 * 1024 * 1024;
const WEB_FETCH_MAX_REDIRECTS = 4;


interface SearchHit { title: string; url: string; snippet: string }

function attribute(tag: string, name: string): string {
  const match = new RegExp("\\s" + name + "\\s*=\\s*([\"'])(.*?)\\1", "iu").exec(tag);
  return decodeHtmlEntities(match?.[2] ?? "").trim();
}

export function parseSearchHits(html: string, limit: number): SearchHit[] {
  const hits = new Map<string, SearchHit>();
  const text = (input: string) => htmlToPlainText(input).replace(/\s+/gu, " ").trim();
  // Bind each snippet to its own result even if a neighbouring item has no snippet.
  const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/giu)]
    .filter((m) => /\b(?:result__a|result-link)\b/u.test(attribute(" " + m[1], "class")) ||
      (attribute(" " + m[1], "data-mdurl") && /<h3\b[^>]*\bres-title\b[^>]*>\s*$/iu.test(html.slice(Math.max(0, m.index! - 320), m.index))));
  for (let i = 0; i < anchors.length && hits.size < limit; i++) {
    const a = anchors[i]!;
    const attrs = " " + a[1];
    const raw = attribute(attrs, "data-mdurl") || attribute(attrs, "href");
    if (!raw || !/^(?:https?:\/\/|\/\/|\/l\/)/iu.test(raw)) continue;
    let url: URL;
    try {
      url = new URL(raw, "https://duckduckgo.com");
      if (/(^|\.)duckduckgo\.com$/u.test(url.hostname) && url.pathname === "/l/") {
        url = new URL(url.searchParams.get("uddg") ?? "");
      }
    } catch { continue; }
    if (isBlockedPrivateUrl(url) || url.username || url.password || url.href.length > 2048) continue;
    const title = text(a[2]!).slice(0, 220);
    const tail = html.slice(a.index!, Math.min(anchors[i + 1]?.index ?? html.length, a.index! + 6500));
    const rawSnippet = /<(a|span|div|td|p)\b[^>]*(?:result__snippet|result-snippet|data-result-summary|res-desc)[^>]*>([\s\S]*?)<\/\1>/iu.exec(tail)?.[2];
    if (title && !hits.has(url.href)) {
      hits.set(url.href, { title, url: url.href, snippet: text(rawSnippet ?? "").slice(0, 400) });
    }
  }
  return [...hits.values()];
}

async function readBoundedResponse(res: Response): Promise<string> {
  if (Number(res.headers.get("content-length")) > WEB_FETCH_MAX_BYTES) {
    await res.body?.cancel();
    throw new Error("页面体积超过 2 MB 上限");
  }
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > WEB_FETCH_MAX_BYTES) {
      await reader.cancel();
      throw new Error("页面响应流超过 2 MB 上限");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isChallengePage(html: string): boolean {
  return /anomaly-modal|id=["']challenge-form|<title>[^<]*(?:验证码|安全验证|验证您的身份|Just a moment|Access denied|Robot Check)/iu.test(html);
}

export async function executeWebSearch(
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ output: string; isError?: boolean }> {
  const query = String(args.query ?? "").trim().replace(/\s+/gu, " ");
  if (!query) return { output: "搜索关键词 query 不能为空。", isError: true };
  const limit = clampIntArg(args.maxResults, SEARCH_RESULTS_ARG);
  const reasons: string[] = [];
  const deadline = AbortSignal.timeout(16000);
  const attempts = [
    ["DuckDuckGo", "https://html.duckduckgo.com/html/?q="],
    ["360 搜索", "https://www.so.com/s?q="],
  ] as const;
  for (const [engine, base] of attempts) {
    if (signal.aborted || deadline.aborted) break;
    try {
      const res = await fetch(base + encodeURIComponent(query), {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml",
        },
        redirect: "error",
        signal: AbortSignal.any([signal, deadline, AbortSignal.timeout(7800)]),
      });
      if (res.status !== 200) {
        await res.body?.cancel();
        reasons.push(engine + (res.status === 202 ? " 要求验证" : " HTTP " + res.status));
        continue;
      }
      const html = await readBoundedResponse(res);
      const hits = parseSearchHits(html, limit);
      if (hits.length) {
        return { output: hits.map((h, i) => (i + 1) + ". **" + h.title + "**\n   链接：" + h.url +
          (h.snippet ? "\n   摘要：" + h.snippet : "")).join("\n\n") + "\n\n检索渠道：" + engine };
      }
      const empty = /no-results__message|No results found for|没有找到相关|未找到相关/iu.test(html);
      reasons.push(engine + (isChallengePage(html) ? " 要求验证" : empty ? " 无匹配结果" : " 页面未能解析"));
    } catch (error) {
      reasons.push(engine + (error instanceof Error && error.name === "TimeoutError" ? " 超时" : " 连接失败"));
    }
  }
  return {
    isError: true,
    output: signal.aborted ? "搜索已取消。" :
      "搜索未取得可用来源（" + reasons.join("，") + "）。请改用少量核心关键词或读取已知来源，不能据此判定资料不存在。",
  };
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

  const maxChars = clampIntArg(args.maxChars, FETCH_CHARS_ARG);
  const timerCtrl = new AbortController();
  if (signal.aborted) timerCtrl.abort();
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
    const raw = await readBoundedResponse(res);
    if (res.status === 202 || isChallengePage(raw)) {
      return { output: "网站要求验证或尚未返回正文，请改用其他公开来源。", isError: true };
    }
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    const text = ct.includes("html") ? htmlToPlainText(raw) : raw.trim();
    if (!text) return { output: "页面正文为空。", isError: true };
    const truncated = text.length > maxChars ? `${text.slice(0, maxChars)}\n\n...(正文已截断，总长 ${text.length} 字符)` : text;
    return {
      output: truncated || "（页面正文为空）",
    };
  } catch (err) {
    return {
      output: `抓取页面异常：${errorMessage(err)}`,
      isError: true,
    };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
  }
}
