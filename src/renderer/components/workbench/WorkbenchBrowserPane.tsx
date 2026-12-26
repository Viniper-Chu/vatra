import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  BROWSER_PARTITION,
  browserAddressLabel,
  isWebUrl,
  resolveBrowserInput,
} from "../../../shared/browser-url";
import type { ChatMessage } from "../../../shared/protocol";
import type { BrowserRequest } from "../../state/use-browser-panel";
import {
  ArrowRightMiniIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  ExternalOpenIcon,
  QuoteAskIcon,
  RefreshIcon,
  ToolWebGlobeIcon,
} from "../Icons";

/** Electron <webview> 中本面板用到的方法。 */
interface WebviewElement extends HTMLElement {
  loadURL(url: string): Promise<void>;
  reload(): void;
  stop(): void;
  goBack(): void;
  goForward(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  getURL(): string;
  getTitle(): string;
}

const SUGGESTION_LIMIT = 8;
/** 用户主动中止或被新导航取代，不算加载失败。 */
const ERR_ABORTED = -3;

function collectConversationLinks(messages: ChatMessage[]): string[] {
  const found = new Set<string>();
  for (const m of [...messages].reverse()) {
    for (const hit of m.content.matchAll(/https?:\/\/[^\s<>"'`)\]，。；、（）]+/gu)) {
      if (isWebUrl(hit[0])) found.add(hit[0]);
      if (found.size >= SUGGESTION_LIMIT) return [...found];
    }
  }
  return [...found];
}

export const WorkbenchBrowserPane: React.FC<{
  active: boolean;
  sessionKey: string;
  request: BrowserRequest | null;
  messages: ChatMessage[];
  onOpen: (url: string) => void;
  onUrlChange: (url: string) => void;
  onClosePage: () => void;
  onQuotePage: (text: string) => void;
}> = ({ active, sessionKey, request, messages, onOpen, onUrlChange, onClosePage, onQuotePage }) => {
  const viewRef = useRef<WebviewElement | null>(null);
  const readyRef = useRef(false);
  const [firstUrl, setFirstUrl] = useState(request?.url ?? "");
  const [address, setAddress] = useState(browserAddressLabel(request?.url ?? ""));
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [nav, setNav] = useState({ back: false, forward: false });
  const [title, setTitle] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const links = useMemo(() => (request ? [] : collectConversationLinks(messages)), [request, messages]);
  const currentUrl = request?.url ?? "";

  // 切换会话或关闭页面时重置 webview 状态，确保按会话隔离（P-18）
  const prevSessionKeyRef = useRef(sessionKey);
  const loadedSeqRef = useRef(request?.seq ?? 0);
  useEffect(() => {
    const switchedSession = prevSessionKeyRef.current !== sessionKey;
    prevSessionKeyRef.current = sessionKey;
    if (switchedSession || !request) {
      readyRef.current = false;
      loadedSeqRef.current = request?.seq ?? 0;
      setFirstUrl(request?.url ?? "");
      setAddress(browserAddressLabel(request?.url ?? ""));
      setEditing(false);
      setLoading(false);
      setNav({ back: false, forward: false });
      setTitle("");
      setNotice(null);
      return;
    }
    if (request.seq === loadedSeqRef.current) return;
    loadedSeqRef.current = request.seq;
    setNotice(null);
    setAddress(browserAddressLabel(request.url));
    if (viewRef.current && readyRef.current) void viewRef.current.loadURL(request.url).catch(() => undefined);
    else setFirstUrl(request.url);
  }, [sessionKey, request]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !firstUrl) return;
    const sync = () => {
      if (!readyRef.current) return;
      const url = view.getURL();
      setNav({ back: view.canGoBack(), forward: view.canGoForward() });
      setTitle(view.getTitle());
      if (url) {
        setAddress(browserAddressLabel(url));
        onUrlChange(url);
      }
    };
    const handlers: Record<string, (e: Event) => void> = {
      "dom-ready": () => {
        readyRef.current = true;
        sync();
      },
      "did-start-loading": () => {
        setLoading(true);
        setNotice(null);
      },
      "did-stop-loading": () => {
        setLoading(false);
        sync();
      },
      "did-navigate": sync,
      "did-navigate-in-page": sync,
      "page-title-updated": sync,
      "did-fail-load": (e) => {
        const detail = e as Event & { errorCode?: number; errorDescription?: string; isMainFrame?: boolean };
        if (detail.isMainFrame === false || detail.errorCode === ERR_ABORTED) return;
        setNotice(`页面未能打开（${detail.errorDescription || detail.errorCode || "未知原因"}）`);
      },
      "render-process-gone": () => {
        setLoading(false);
        setNotice("页面进程已退出，可重新加载。");
      },
    };
    for (const [name, fn] of Object.entries(handlers)) view.addEventListener(name, fn);
    return () => {
      for (const [name, fn] of Object.entries(handlers)) view.removeEventListener(name, fn);
    };
  }, [Boolean(firstUrl), onUrlChange]);

  const submit = (raw: string) => {
    const url = resolveBrowserInput(raw);
    if (url) onOpen(url);
    else setNotice("该地址无法在内置浏览器中打开，请输入网页地址或搜索词。");
  };
  const withView = (fn: (view: WebviewElement) => void) => {
    if (viewRef.current && readyRef.current) fn(viewRef.current);
  };

  return (
    <div className="v-browser" data-hidden={active ? "false" : "true"} aria-hidden={!active}>
      <div className="v-browser-bar">
        <button type="button" className="v-ghost-btn v-icon-btn v-browser-btn" disabled={!nav.back} title="后退" aria-label="后退" onClick={() => withView((v) => v.goBack())}>
          <ChevronLeftIcon size={14} />
        </button>
        <button type="button" className="v-ghost-btn v-icon-btn v-browser-btn" disabled={!nav.forward} title="前进" aria-label="前进" onClick={() => withView((v) => v.goForward())}>
          <ChevronRightIcon size={14} />
        </button>
        <button type="button" className="v-ghost-btn v-icon-btn v-browser-btn" disabled={!currentUrl} title={loading ? "停止加载" : "重新加载"} aria-label={loading ? "停止加载" : "重新加载"} onClick={() => withView((v) => (loading ? v.stop() : v.reload()))}>
          {loading ? <CloseIcon size={13} /> : <RefreshIcon size={13} />}
        </button>
        <form
          className="v-browser-address"
          onSubmit={(e) => {
            e.preventDefault();
            setEditing(false);
            submit(address);
          }}
        >
          <ToolWebGlobeIcon size={13} />
          <input
            value={address}
            placeholder="输入网址或搜索"
            aria-label="网址"
            spellCheck={false}
            onFocus={(e) => {
              setEditing(true);
              e.currentTarget.select();
            }}
            onBlur={() => {
              setEditing(false);
              setAddress(browserAddressLabel(currentUrl));
            }}
            onChange={(e) => setAddress(e.target.value)}
          />
          {editing ? (
            <button type="submit" className="v-ghost-btn v-icon-btn v-browser-go" title="前往" aria-label="前往" onMouseDown={(e) => e.preventDefault()}>
              <ArrowRightMiniIcon size={12} />
            </button>
          ) : null}
        </form>
        <button type="button" className="v-ghost-btn v-icon-btn v-browser-btn" disabled={!isWebUrl(currentUrl)} title="把当前页面引用到对话" aria-label="把当前页面引用到对话" onClick={() => onQuotePage(`${title || currentUrl}\n${currentUrl}`)}>
          <QuoteAskIcon size={13} />
        </button>
        <button type="button" className="v-ghost-btn v-icon-btn v-browser-btn" disabled={!isWebUrl(currentUrl)} title="在系统浏览器打开" aria-label="在系统浏览器打开" onClick={() => window.open(currentUrl)}>
          <ExternalOpenIcon size={13} />
        </button>
        <button type="button" className="v-ghost-btn v-icon-btn v-browser-btn" disabled={!currentUrl} title="关闭当前页" aria-label="关闭当前页" onClick={onClosePage}>
          <CloseIcon size={13} />
        </button>
      </div>

      <div className="v-browser-stage">
        {loading ? <span className="v-browser-progress" aria-hidden="true" /> : null}
        {notice ? <div className="v-browser-notice" role="status">{notice}</div> : null}
        {firstUrl ? (
          <webview
            key={sessionKey}
            ref={(el: HTMLElement | null) => {
              viewRef.current = el as WebviewElement | null;
            }}
            className="v-browser-view"
            src={firstUrl}
            partition={BROWSER_PARTITION}
            {...({ allowpopups: "true" } as object)}
          />
        ) : (
          <div className="v-codex-empty">
            <ToolWebGlobeIcon size={20} />
            <div className="v-codex-empty-title">内置浏览器</div>
            <div className="v-codex-empty-sub">
              点击对话中的链接、HTML 文件或 HTML 代码块的运行按钮，即可在这里打开并操作。按住 ⌘ 点击链接则用系统浏览器打开。
            </div>
            {links.length > 0 ? (
              <div className="v-browser-links">
                <span className="v-browser-links-title">本对话中的链接</span>
                {links.map((url) => (
                  <button key={url} type="button" className="v-ghost-btn v-browser-link" title={url} onClick={() => onOpen(url)}>
                    <ToolWebGlobeIcon size={12} />
                    <span>{url.replace(/^https?:\/\//u, "")}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
};
