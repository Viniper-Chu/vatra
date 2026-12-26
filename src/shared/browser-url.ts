/** 内置浏览器面板的地址规则：主进程据此放行，渲染层据此解析地址栏输入。 */
export const BROWSER_PARTITION = "persist:vatra-browser";

const HTML_DATA_PREFIX = "data:text/html;charset=utf-8;base64,";

export function isWebUrl(raw: string): boolean {
  try {
    return /^https?:$/u.test(new URL(raw).protocol);
  } catch {
    return false;
  }
}

/** 面板可加载：网页、本机 HTML 文件、对话中的 HTML 片段。其余协议与文件类型一律拒绝。 */
export function isAllowedBrowserUrl(raw: string): boolean {
  if (raw === "about:blank" || isWebUrl(raw) || raw.startsWith(HTML_DATA_PREFIX)) return true;
  try {
    const url = new URL(raw);
    return url.protocol === "file:" && url.host === "" && /\.html?$/iu.test(url.pathname);
  } catch {
    return false;
  }
}

export function htmlSnippetUrl(html: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(html)) binary += String.fromCharCode(byte);
  return HTML_DATA_PREFIX + btoa(binary);
}

/** 地址栏输入 → 可加载地址；不像网址的内容按搜索词处理。 */
export function resolveBrowserInput(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  if (!text.startsWith(HTML_DATA_PREFIX) && isAllowedBrowserUrl(text)) return text;
  if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/iu.test(text)) {
    const candidate = `http://${text}`;
    return isWebUrl(candidate) ? candidate : null;
  }
  if (/^[^\s/?#@]+\.[a-z\u4e00-\u9fff]{2,}(?::\d+)?(?:[/?#]|$)/iu.test(text) && isWebUrl(`https://${text}`)) {
    return `https://${text}`;
  }
  if (/^[a-z][a-z0-9+.-]*:/iu.test(text) && !/\s/u.test(text)) return null;
  return `https://www.bing.com/search?q=${encodeURIComponent(text)}`;
}

export function browserAddressLabel(url: string): string {
  if (!url || url === "about:blank") return "";
  if (url.startsWith(HTML_DATA_PREFIX)) return "HTML 片段预览";
  if (!url.startsWith("file:")) return url;
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return url;
  }
}
