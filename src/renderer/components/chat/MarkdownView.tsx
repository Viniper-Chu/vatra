import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { morphInnerHtml } from "../../lib/dom-morph";
import { renderMarkdownHtml } from "../../lib/markdown";

/** 对话正文的唯一渲染入口：首帧直接输出，其后就地增量更新，流式期间图片与公式不重建。 */
export const MarkdownView: React.FC<{
  source: string;
  workspaceDir?: string | null;
  streaming?: boolean;
  className: string;
  afterProcess?: boolean;
  rootRef?: React.RefObject<HTMLDivElement | null>;
}> = React.memo(({ source, workspaceDir, streaming = false, className, afterProcess, rootRef }) => {
  const ownRef = useRef<HTMLDivElement>(null);
  const ref = rootRef ?? ownRef;
  const html = useMemo(
    () => renderMarkdownHtml(source, { workspaceDir, streaming }),
    [source, workspaceDir, streaming],
  );
  // 传给 React 的 HTML 恒为首帧，React 因此不会重写子树；后续变化由下方 effect 就地更新
  const [firstHtml] = useState(html);
  const appliedRef = useRef(html);
  useLayoutEffect(() => {
    if (!ref.current || appliedRef.current === html) return;
    appliedRef.current = html;
    morphInnerHtml(ref.current, html);
  }, [html, ref]);

  return (
    <div
      ref={ref}
      className={className}
      data-after-process={afterProcess === undefined ? undefined : afterProcess ? "true" : "false"}
      dangerouslySetInnerHTML={{ __html: firstHtml }}
    />
  );
});
