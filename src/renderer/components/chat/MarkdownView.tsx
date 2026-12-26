import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { morphInnerHtml } from "../../lib/dom-morph";
import { renderMarkdownHtml } from "../../lib/markdown";

function escapePlainHtml(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

/** 对话与各面板 Markdown 正文的唯一渲染入口：首帧直接输出，其后就地增量更新，内置代码块复制。 */
export const MarkdownView: React.FC<{
  source: string;
  workspaceDir?: string | null;
  streaming?: boolean;
  className?: string;
  afterProcess?: boolean;
  rootRef?: React.RefObject<HTMLDivElement | null>;
  fallbackText?: string;
}> = React.memo(({ source, workspaceDir, streaming = false, className, afterProcess, rootRef, fallbackText }) => {
  const ownRef = useRef<HTMLDivElement>(null);
  const ref = rootRef ?? ownRef;
  const html = useMemo(() => {
    const rendered = renderMarkdownHtml(source, { workspaceDir, streaming });
    if (!rendered.trim() && fallbackText) return escapePlainHtml(fallbackText);
    return rendered;
  }, [source, workspaceDir, streaming, fallbackText]);
  // 传给 React 的 HTML 恒为首帧，React 因此不会重写子树；后续变化由下方 effect 就地更新
  const [firstHtml] = useState(html);
  const appliedRef = useRef(html);
  useLayoutEffect(() => {
    if (!ref.current || appliedRef.current === html) return;
    appliedRef.current = html;
    morphInnerHtml(ref.current, html);
  }, [html, ref]);

  const copyTimersRef = useRef(new WeakMap<HTMLButtonElement, number>());

  const handleCopyClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement | null;
    const copyBtn = el?.closest<HTMLButtonElement>('[data-code-action="copy"]');
    if (!copyBtn) return;
    const code = copyBtn.closest(".v-code-wrap")?.querySelector("pre code")?.textContent ?? "";
    void navigator.clipboard
      .writeText(code)
      .then(() => {
        if (!copyBtn.isConnected) return;
        const prevTimer = copyTimersRef.current.get(copyBtn);
        if (prevTimer !== undefined) window.clearTimeout(prevTimer);
        copyBtn.setAttribute("data-copied", "true");
        const timer = window.setTimeout(() => {
          copyTimersRef.current.delete(copyBtn);
          if (copyBtn.isConnected) copyBtn.removeAttribute("data-copied");
        }, 1500);
        copyTimersRef.current.set(copyBtn, timer);
      })
      .catch(() => undefined);
  };

  return (
    <div
      ref={ref}
      className={className}
      data-after-process={afterProcess === undefined ? undefined : afterProcess ? "true" : "false"}
      onClick={handleCopyClick}
      dangerouslySetInnerHTML={{ __html: firstHtml }}
    />
  );
});
