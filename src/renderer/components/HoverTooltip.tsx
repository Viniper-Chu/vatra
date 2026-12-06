import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

interface TooltipPayload {
  text: string;
  kbd?: string;
  sub?: string;
  preferredPlace?: "above" | "below" | "right";
  anchorRect: DOMRect;
}

/**
 * Codex 风格全局鼠标悬停气泡层（Portal 挂至 body，防止被圆角画布裁剪）。
 * 支持控件声明 data-tip / data-kbd / data-tip-sub，并自动接管原生 title 以消除延迟双弹窗。
 */
export const GlobalTooltipLayer: React.FC = () => {
  const [tooltip, setTooltip] = useState<TooltipPayload | null>(null);
  const openTimerRef = useRef<number | null>(null);
  const warmUntilRef = useRef<number>(0);
  const activeElRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const clearPending = () => {
      if (openTimerRef.current !== null) {
        window.clearTimeout(openTimerRef.current);
        openTimerRef.current = null;
      }
    };

    const hide = () => {
      clearPending();
      if (activeElRef.current) {
        warmUntilRef.current = Date.now() + 360;
        activeElRef.current = null;
      }
      setTooltip(null);
    };

    const extractPayload = (target: HTMLElement): TooltipPayload | null => {
      // 将原生 title 统一升级接管为 data-tip，避免原生慢速黄框叠加
      if (target.hasAttribute("title") && !target.hasAttribute("data-tip")) {
        const rawTitle = target.getAttribute("title")?.trim() ?? "";
        target.removeAttribute("title");
        if (rawTitle) {
          target.setAttribute("data-tip", rawTitle);
        }
      }
      if (
        target.getAttribute("aria-expanded") === "true" ||
        target.getAttribute("data-open") === "true" ||
        (target instanceof HTMLButtonElement && target.disabled)
      ) {
        return null;
      }
      const text = target.getAttribute("data-tip")?.trim() ?? "";
      if (!text) return null;
      const kbd = target.getAttribute("data-kbd")?.trim() || undefined;
      const sub = target.getAttribute("data-tip-sub")?.trim() || undefined;
      const explicitPos = target.getAttribute("data-tip-pos")?.trim();
      const preferredPlace =
        explicitPos === "right" || (!explicitPos && Boolean(target.closest(".v-sidebar-nav, .v-sidebar-list")))
          ? "right"
          : explicitPos === "above" || explicitPos === "below"
            ? explicitPos
            : undefined;
      return {
        text,
        kbd,
        sub,
        preferredPlace,
        anchorRect: target.getBoundingClientRect(),
      };
    };

    const onMouseOver = (e: MouseEvent) => {
      const raw = e.target as HTMLElement | null;
      if (!raw || raw.closest(".v-hover-tooltip")) return;
      const candidate = raw.closest<HTMLElement>("[data-tip], [title]");
      if (!candidate) {
        hide();
        return;
      }
      if (candidate === activeElRef.current) return;

      clearPending();
      const payload = extractPayload(candidate);
      if (!payload) {
        hide();
        return;
      }

      activeElRef.current = candidate;
      const delayMs = Date.now() < warmUntilRef.current ? 0 : 150;
      if (delayMs === 0) {
        setTooltip({ ...payload, anchorRect: candidate.getBoundingClientRect() });
      } else {
        openTimerRef.current = window.setTimeout(() => {
          openTimerRef.current = null;
          if (!candidate.isConnected) return;
          const refreshed = extractPayload(candidate);
          if (refreshed) setTooltip(refreshed);
        }, delayMs);
      }
    };

    const onMouseOut = (e: MouseEvent) => {
      const active = activeElRef.current;
      if (!active) return;
      const related = e.relatedTarget as Node | null;
      if (related && active.contains(related)) return;
      if (related instanceof HTMLElement && related.closest("[data-tip], [title]") === active) return;
      hide();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };

    document.addEventListener("mouseover", onMouseOver, true);
    document.addEventListener("mouseout", onMouseOut, true);
    window.addEventListener("mousedown", hide, true);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("blur", hide);
    window.addEventListener("keydown", onKeyDown);

    return () => {
      clearPending();
      document.removeEventListener("mouseover", onMouseOver, true);
      document.removeEventListener("mouseout", onMouseOut, true);
      window.removeEventListener("mousedown", hide, true);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  if (!tooltip) return null;

  const { anchorRect, text, kbd, sub, preferredPlace } = tooltip;
  const resolvedPlace: "right" | "above" | "below" =
    preferredPlace === "right" && anchorRect.right + 120 < window.innerWidth
      ? "right"
      : preferredPlace === "above"
        ? "above"
        : preferredPlace === "below"
          ? "below"
          : anchorRect.top < 76
            ? "below"
            : "above";

  const centerX = anchorRect.left + anchorRect.width * 0.5;
  const left =
    resolvedPlace === "right"
      ? Math.min(window.innerWidth - 296, anchorRect.right + 8)
      : Math.max(24, Math.min(window.innerWidth - 24, centerX));
  const top =
    resolvedPlace === "right"
      ? Math.max(20, Math.min(window.innerHeight - 24, anchorRect.top + anchorRect.height * 0.5))
      : resolvedPlace === "below"
        ? Math.min(window.innerHeight - 40, anchorRect.bottom + 8)
        : Math.max(12, anchorRect.top - 8);

  return createPortal(
    <div
      className="v-hover-tooltip"
      role="tooltip"
      data-place={resolvedPlace}
      style={{
        left,
        top,
      }}
    >
      <div className="v-hover-tooltip-row">
        <span className="v-hover-tooltip-text">{text}</span>
        {kbd ? <kbd className="v-hover-tooltip-kbd v-tabular">{kbd}</kbd> : null}
      </div>
      {sub ? <div className="v-hover-tooltip-sub">{sub}</div> : null}
    </div>,
    document.body,
  );
};
