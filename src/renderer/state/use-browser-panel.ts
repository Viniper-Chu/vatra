import { useCallback, useEffect, useRef, useState } from "react";
import { htmlSnippetUrl, isWebUrl } from "../../shared/browser-url";

/** seq 变化代表一次新的打开请求；仅 url 变化表示面板内自行跳转。 */
export interface BrowserRequest {
  url: string;
  seq: number;
}

const DRAFT_BROWSER_KEY = "__draft__";

/**
 * 内置浏览器面板的按会话隔离状态与入口（P-18）：
 * 对话和工作台里的网页链接、HTML 代码块点击后在当前会话的面板打开，
 * 按住 ⌘ / Ctrl 点击则交给系统浏览器。
 */
export function useBrowserPanel(sessionId: string | null, onShow: () => void) {
  const key = sessionId ?? DRAFT_BROWSER_KEY;
  const keyRef = useRef(key);
  keyRef.current = key;
  const [bySession, setBySession] = useState<Record<string, BrowserRequest>>({});
  const seqRef = useRef(0);

  const openInBrowser = useCallback(
    (url: string) => {
      const targetKey = keyRef.current;
      const seq = ++seqRef.current;
      setBySession((prev) => ({ ...prev, [targetKey]: { url, seq } }));
      onShow();
    },
    [onShow],
  );

  const trackUrl = useCallback((url: string) => {
    const targetKey = keyRef.current;
    setBySession((prev) => {
      const cur = prev[targetKey];
      if (!cur || cur.url === url) return prev;
      return { ...prev, [targetKey]: { ...cur, url } };
    });
  }, []);

  const closeBrowserPage = useCallback(() => {
    const targetKey = keyRef.current;
    setBySession((prev) => {
      if (!(targetKey in prev)) return prev;
      const next = { ...prev };
      delete next[targetKey];
      return next;
    });
  }, []);

  const clearSessionBrowser = useCallback((targetSessionId: string) => {
    setBySession((prev) => {
      if (!(targetSessionId in prev)) return prev;
      const next = { ...prev };
      delete next[targetSessionId];
      return next;
    });
  }, []);

  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.defaultPrevented || !(e.target instanceof Element)) return;
      if (!e.target.closest(".v-messages-area, .v-workbench")) return;
      const runBtn = e.target.closest('[data-code-action="run"]');
      if (runBtn) {
        const snippet = runBtn.closest(".v-code-wrap")?.querySelector("pre code")?.textContent ?? "";
        if (snippet) {
          e.preventDefault();
          openInBrowser(htmlSnippetUrl(snippet));
        }
        return;
      }
      const href = e.target.closest("a[href]")?.getAttribute("href") ?? "";
      if (e.metaKey || e.ctrlKey || !isWebUrl(href)) return;
      e.preventDefault();
      openInBrowser(href);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [openInBrowser]);

  return {
    browserRequest: bySession[key] ?? null,
    openInBrowser,
    trackBrowserUrl: trackUrl,
    closeBrowserPage,
    clearSessionBrowser,
  };
}
