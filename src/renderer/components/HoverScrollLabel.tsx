import React, { useCallback, useLayoutEffect, useRef, useState } from "react";

/**
 * Codex 式文件名展示组件：超宽时不显示 "..." 省略号，改为右端柔和渐隐裁剪，
 * 鼠标悬浮当前标签或所属文件行/卡片时平滑横向滚动显示完整名称。
 */
export const HoverScrollLabel: React.FC<{
  text: string;
  className?: string;
  title?: string;
}> = ({ text, className, title }) => {
  const rootRef = useRef<HTMLSpanElement>(null);
  const trackRef = useRef<HTMLSpanElement>(null);
  const [overflowPx, setOverflowPx] = useState(0);

  const measure = useCallback(() => {
    const root = rootRef.current;
    const track = trackRef.current;
    if (!root || !track) return;
    const delta = Math.max(0, Math.ceil(track.scrollWidth - root.clientWidth));
    setOverflowPx((prev) => (prev === delta ? prev : delta));
  }, []);

  useLayoutEffect(() => {
    measure();
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(root);
    return () => ro.disconnect();
  }, [measure, text]);

  const dur = Math.min(4.8, Math.max(0.95, overflowPx / 48)).toFixed(2);
  const cls = className ? `v-hover-scroll ${className}` : "v-hover-scroll";

  return (
    <span
      ref={rootRef}
      className={cls}
      title={title ?? text}
      data-overflow={overflowPx > 1 ? "true" : "false"}
      onMouseEnter={measure}
      style={
        overflowPx > 1
          ? ({
              "--v-scroll-dist": `-${overflowPx + 8}px`,
              "--v-scroll-dur": `${dur}s`,
            } as React.CSSProperties)
          : undefined
      }
    >
      <span ref={trackRef} className="v-hover-scroll-track">
        {text}
      </span>
    </span>
  );
};
