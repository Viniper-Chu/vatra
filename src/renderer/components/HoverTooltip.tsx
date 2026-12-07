import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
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
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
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
      setCoords(null);
    };

    const extractPayload = (target: HTMLElement): TooltipPayload | null => {
      const hadExplicitTip = target.hasAttribute("data-tip");
      // 将原生 title 统一升级接管为 data-tip，避免原生慢速黄框叠加
      if (target.hasAttribute("title") && !hadExplicitTip) {
        const rawTitle = target.getAttribute("title")?.trim() ?? "";
        target.removeAttribute("title");
        if (rawTitle) {
          const lines = rawTitle.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
          target.setAttribute("data-tip", lines[0] ?? rawTitle);
          target.setAttribute("data-tip-auto", "1");
          if (lines.length > 1 && !target.hasAttribute("data-tip-sub")) {
            target.setAttribute("data-tip-sub", lines.slice(1).join("\n"));
          }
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
      if (
        (!hadExplicitTip || target.getAttribute("data-tip-auto") === "1") &&
        target.offsetWidth > 260 &&
        target.scrollWidth <= target.clientWidth + 1 &&
        !kbd &&
        !sub
      ) {
        return null;
      }
      const explicitPos = target.getAttribute("data-tip-pos")?.trim();
      const preferredPlace =
        explicitPos === "right" ||
        (!explicitPos && Boolean(target.closest(".v-sidebar-nav, .v-sidebar-list, .v-sidebar-footer")))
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
        setCoords(null);
        setTooltip({ ...payload, anchorRect: candidate.getBoundingClientRect() });
      } else {
        openTimerRef.current = window.setTimeout(() => {
          openTimerRef.current = null;
          if (!candidate.isConnected) return;
          const refreshed = extractPayload(candidate);
          if (refreshed) {
            setCoords(null);
            setTooltip(refreshed);
          }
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
    window.addEventListener("wheel", hide, { passive: true, capture: true });
    window.addEventListener("resize", hide);
    window.addEventListener("blur", hide);
    window.addEventListener("keydown", onKeyDown);

    return () => {
      clearPending();
      document.removeEventListener("mouseover", onMouseOver, true);
      document.removeEventListener("mouseout", onMouseOut, true);
      window.removeEventListener("mousedown", hide, true);
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("wheel", hide, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("blur", hide);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const resolvedPlace: "right" | "above" | "below" = !tooltip
    ? "above"
    : tooltip.preferredPlace === "right" && tooltip.anchorRect.right + 120 < window.innerWidth
      ? "right"
      : tooltip.preferredPlace === "above"
        ? "above"
        : tooltip.preferredPlace === "below"
          ? "below"
          : tooltip.anchorRect.top < 76
            ? "below"
            : "above";

  useLayoutEffect(() => {
    if (!tooltip || !tooltipRef.current) return;
    const el = tooltipRef.current;
    const tipW = el.offsetWidth || 120;
    const tipH = el.offsetHeight || 30;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const pad = 8;
    const { anchorRect } = tooltip;

    let rawLeft: number;
    let rawTop: number;
    if (resolvedPlace === "right") {
      rawLeft = anchorRect.right + 8;
      rawTop = anchorRect.top + anchorRect.height * 0.5 - tipH * 0.5;
    } else if (resolvedPlace === "below") {
      rawLeft = anchorRect.left + anchorRect.width * 0.5 - tipW * 0.5;
      rawTop = anchorRect.bottom + 8;
    } else {
      rawLeft = anchorRect.left + anchorRect.width * 0.5 - tipW * 0.5;
      rawTop = anchorRect.top - tipH - 8;
      if (rawTop < pad) {
        rawTop = anchorRect.bottom + 8;
      }
    }

    const left = Math.round(Math.min(Math.max(pad, rawLeft), Math.max(pad, vw - tipW - pad)));
    const top = Math.round(Math.min(Math.max(pad, rawTop), Math.max(pad, vh - tipH - pad)));
    setCoords({ left, top });
  }, [tooltip, resolvedPlace]);

  if (!tooltip) return null;

  const { text, kbd, sub, anchorRect } = tooltip;

  return createPortal(
    <div
      ref={tooltipRef}
      className="v-hover-tooltip"
      role="tooltip"
      data-place={resolvedPlace}
      style={{
        left: coords ? coords.left : Math.max(8, Math.round(anchorRect.right + 8)),
        top: coords ? coords.top : Math.max(8, Math.round(anchorRect.top)),
        visibility: coords ? "visible" : "hidden",
        pointerEvents: "none",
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
