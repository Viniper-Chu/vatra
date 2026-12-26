import { useCallback, useEffect, useState } from "react";
import { htmlSnippetUrl, isWebUrl } from "../../shared/browser-url";

/** seq 变化代表一次新的打开请求；仅 url 变化表示面板内自行跳转。 */
export interface BrowserRequest {
  url: string;
  seq: number;
}

/**
 * 内置浏览器面板的状态与入口：对话和工作台里的网页链接、HTML 代码块点击后在面板打开，
 * 按住 ⌘ / Ctrl 点击则交给系统浏览器。
 */
export function useBrowserPanel(onShow: () => void) {
  const [request, setRequest] = useState<BrowserRequest | null>(null);

  const openInBrowser = useCallback(
    (url: string) => {
      setRequest((prev) => ({ url, seq: (prev?.seq ?? 0) + 1 }));
      onShow();
    },
    [onShow],
  );

  const trackUrl = useCallback((url: string) => {
    setRequest((prev) => (prev && prev.url !== url ? { ...prev, url } : prev));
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

  return { browserRequest: request, openInBrowser, trackBrowserUrl: trackUrl };
}
