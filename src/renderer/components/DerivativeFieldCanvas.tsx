import React, { useEffect, useRef } from "react";
import katex from "katex";
import { isColumnDragActive } from "../lib/column-drag";

// 高中导数压轴超越复合函数：f(x) = 2 ln x + e^x − 7x + 4, x ∈ [0.05, 2.66]
const X_MIN = 0.05;
const X_MAX = 2.66;
const Y_TOP = 2.45;
const Y_SPAN = 4.60;
const DERIV_SCALE = 0.32;

const MAIN_EQ_HTML = katex.renderToString("f(x) = 2\\ln x + \\mathrm{e}^{x} - 7x + 4", {
  displayMode: false,
  throwOnError: false,
  strict: false,
});

const DERIV_EQ_HTML = katex.renderToString("f'(x) = \\dfrac{2}{x} + \\mathrm{e}^{x} - 7", {
  displayMode: false,
  throwOnError: false,
  strict: false,
});

const PARAM_PREFIX_HTML = katex.renderToString("k =", {
  displayMode: false,
  throwOnError: false,
  strict: false,
});

export const STARTER_DERIVATIVE_PROMPT =
  "设 $f(x) = 2\\ln x + \\mathrm{e}^{x} - 7x + 4$，其中 $x \\in (0, 2.8]$。请利用导数 $f'(x) = \\frac{2}{x} + \\mathrm{e}^{x} - 7$ 分析函数的单调性与极值点，并讨论方程 $f(x) = k$ 的不同实根个数。";

export const fn = (x: number): number => 2 * Math.log(x) + Math.exp(x) - 7 * x + 4;
const dfn = (x: number): number => 2 / x + Math.exp(x) - 7;
const ddfn = (x: number): number => -2 / (x * x) + Math.exp(x);

function bisect(f: (x: number) => number, leftInit: number, rightInit: number): number {
  let left = leftInit;
  let right = rightInit;
  const signLeft = Math.sign(f(left));
  for (let i = 0; i < 52; i++) {
    const mid = (left + right) * 0.5;
    if (Math.sign(f(mid)) === signLeft) left = mid;
    else right = mid;
  }
  return (left + right) * 0.5;
}

const INFLECTION_X = bisect(ddfn, 0.2, 2.0);
const EXTREMA_X = [bisect(dfn, X_MIN, INFLECTION_X), bisect(dfn, INFLECTION_X, X_MAX)];
const BRANCHES = [X_MIN, EXTREMA_X[0], EXTREMA_X[1], X_MAX];

function intersections(level: number): number[] {
  const roots: number[] = [];
  const pushUnique = (x: number) => {
    if (!roots.some((r) => Math.abs(r - x) < 1e-6)) roots.push(x);
  };
  for (let i = 1; i < BRANCHES.length; i++) {
    const left = BRANCHES[i - 1];
    const right = BRANCHES[i];
    const a = fn(left) - level;
    const b = fn(right) - level;
    if (Math.abs(a) < 1e-7) pushUnique(left);
    if (Math.abs(b) < 1e-7) pushUnique(right);
    if (a * b < 0) {
      pushUnique(bisect((x) => fn(x) - level, left, right));
    }
  }
  return roots.sort((a, b) => a - b);
}

type PixelKind = "curve" | "deriv" | "grid";

interface MatrixPixel {
  x: number;
  y: number;
  size: number;
  opacity: number;
  kind: PixelKind;
}

interface DerivativeFieldCanvasProps {
  sliderRef: React.RefObject<HTMLInputElement | null>;
}

export const DerivativeFieldCanvas: React.FC<DerivativeFieldCanvasProps> = ({ sliderRef }) => {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const readoutRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const stageEl = stageRef.current;
    const canvas = canvasRef.current;
    if (!stageEl || !canvas) return;
    const pageEl = stageEl.parentElement;
    if (!pageEl) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    let width = 0;
    let height = 0;
    let plotHeight = 0;
    let pixels: MatrixPixel[] = [];
    let gap = 9;
    let frameId = 0;
    let lastTime = 0;
    let lastReadoutText = "";

    let level = sliderRef.current ? Number(sliderRef.current.value) : -0.25;
    let targetLevel = level;

    const lens = {
      x: 0,
      y: 0,
      strength: 0,
      targetX: 0,
      targetY: 0,
      targetStrength: 0,
    };

    let colors = {
      curve: "#254B85",
      deriv: "#526075",
      grid: "#526075",
      level: "#B78327",
    };

    const readPalette = () => {
      const style = getComputedStyle(document.documentElement);
      const isDark = document.documentElement.getAttribute("data-resolved-theme") === "dark";
      colors = {
        curve: style.getPropertyValue("--accent").trim() || (isDark ? "#6395F5" : "#254B85"),
        deriv: isDark ? "#7FA8C9" : "#4E6A8E",
        grid: style.getPropertyValue("--text-secondary").trim() || (isDark ? "#94A3B8" : "#526075"),
        level: style.getPropertyValue("--gold").trim() || (isDark ? "#E0AC4B" : "#B78327"),
      };
    };

    const screenX = (x: number) => width * (0.065 + ((x - X_MIN) / (X_MAX - X_MIN)) * 0.87);
    const screenY = (y: number) => height * 0.065 + ((Y_TOP - y) / Y_SPAN) * plotHeight;

    const magnify = (x: number, y: number) => {
      const dx = x - lens.x;
      const dy = y - lens.y;
      const radius = Math.min(152, Math.max(96, width * 0.22));
      const d = Math.hypot(dx, dy) / radius;
      if (d >= 1 || lens.strength <= 0.001) {
        return { x, y, weight: 0 };
      }
      const weight = (1 - d * d) ** 2 * lens.strength;
      return {
        x: x + dx * 0.25 * weight,
        y: y + dy * 0.25 * weight,
        weight,
      };
    };

    const drawSquare = (x: number, y: number, size: number, opacity: number, color: string) => {
      const pt = magnify(x, y);
      const side = size * (1 + 2.35 * pt.weight);
      ctx.globalAlpha = Math.min(1, opacity * (1 + 1.95 * pt.weight));
      ctx.fillStyle = color;
      ctx.fillRect(pt.x - side * 0.5, pt.y - side * 0.5, side, side);
    };

    const render = () => {
      if (!width || !height) return;
      ctx.clearRect(0, 0, width, height);

      // 1. 全画布离散方点像素矩阵（无任何连续矢量线）
      for (let i = 0; i < pixels.length; i++) {
        const p = pixels[i];
        const color =
          p.kind === "curve" ? colors.curve : p.kind === "deriv" ? colors.deriv : colors.grid;
        drawSquare(p.x, p.y, p.size, p.opacity, color);
      }

      // 2. 极值与驻点竖向像素对应虚线（x_i 上下连接 f(x_i) 与 f'(x_i)=0 零点）
      const zeroY = screenY(0);
      for (const ex of EXTREMA_X) {
        const exPx = screenX(ex);
        const peakY = screenY(fn(ex));
        const yMinEx = Math.min(zeroY, peakY);
        const yMaxEx = Math.max(zeroY, peakY);
        for (let py = yMinEx + gap; py < yMaxEx - gap * 0.5; py += gap * 1.4) {
          drawSquare(exPx, py, 1.5, 0.24, colors.deriv);
        }
        // f'(x_i) = 0 零点锚点与极值锚点
        drawSquare(exPx, zeroY, 3.2, 0.52, colors.deriv);
        drawSquare(exPx, peakY, 4.2, 0.78, colors.curve);
      }

      // 3. 水平参数线 y = k 与二分法精确求根十字准星
      const yy = screenY(level);
      for (let px = gap * 0.5; px < width; px += gap) {
        drawSquare(px, yy, 1.35, 0.36, colors.level);
      }

      const roots = intersections(level);
      for (const rx of roots) {
        const xx = screenX(rx);
        drawSquare(xx, yy, 5.2, 0.94, colors.level);
        for (const offset of [-gap, gap]) {
          drawSquare(xx + offset, yy, 2.1, 0.46, colors.level);
          drawSquare(xx, yy + offset, 2.1, 0.46, colors.level);
        }
      }

      ctx.globalAlpha = 1;

      if (readoutRef.current) {
        const formattedVal = level.toFixed(2).replace("-", "−");
        const text = `${formattedVal} (${roots.length} 实根)`;
        if (text !== lastReadoutText) {
          lastReadoutText = text;
          readoutRef.current.textContent = text;
        }
      }
    };

    const rebuild = () => {
      const rect = canvas.getBoundingClientRect();
      width = rect.width;
      height = rect.height;
      if (!width || !height) {
        if (frameId) {
          window.cancelAnimationFrame(frameId);
          frameId = 0;
        }
        return;
      }

      plotHeight = Math.min(390, Math.max(176, height * 0.47));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      readPalette();

      pixels = [];
      gap = width < 640 ? 8 : 9;
      const scaleX = width * 0.87 / (X_MAX - X_MIN);
      const scaleY = plotHeight / Y_SPAN;
      const zeroY = screenY(0);
      const xLeftPx = screenX(X_MIN);
      const xRightPx = screenX(X_MAX);

      for (let px = gap * 0.5; px < width; px += gap) {
        const x = X_MIN + ((px / width - 0.065) / 0.87) * (X_MAX - X_MIN);
        const inDomain = x >= X_MIN && x <= X_MAX;
        const domainEdge = inDomain
          ? Math.max(0, Math.min(1, (px - xLeftPx + 12) / 62, (xRightPx - px + 12) / 68))
          : 0;
        const yMain = inDomain ? screenY(fn(x)) : -10000;
        const sMain = inDomain ? (-dfn(x) * scaleY) / scaleX : 0;

        const showDeriv = x >= 0.14 && x <= X_MAX;
        const derivFade = showDeriv ? Math.max(0, Math.min(1, (x - 0.14) / 0.18)) * domainEdge : 0;
        const yDeriv = showDeriv ? screenY(DERIV_SCALE * dfn(x)) : -10000;
        const sDeriv = showDeriv ? (-DERIV_SCALE * ddfn(x) * scaleY) / scaleX : 0;

        for (let py = gap * 0.5; py < height; py += gap) {
          const dMain = inDomain ? Math.abs(py - yMain) / Math.sqrt(1 + sMain * sMain) : 9999;
          const coreMain = inDomain ? Math.exp(-(dMain * dMain) / 18.5) * domainEdge : 0;
          const ribbonMain = inDomain ? Math.exp(-(dMain * dMain) / 620) * domainEdge : 0;

          const dDeriv = showDeriv
            ? Math.abs(py - yDeriv) / Math.sqrt(1 + sDeriv * sDeriv)
            : 9999;
          const coreDeriv = showDeriv ? Math.exp(-(dDeriv * dDeriv) / 15) * derivFade : 0;
          const ribbonDeriv = showDeriv ? Math.exp(-(dDeriv * dDeriv) / 280) * derivFade : 0;

          const dAxis = inDomain ? Math.abs(py - zeroY) : 9999;
          const axisGlow = inDomain && dAxis < 5 ? 0.055 * (1 - dAxis / 5) * domainEdge : 0;

          const fade = Math.max(0, Math.min(1, (height * 0.86 - py) / (height * 0.25)));
          const canvasEdge = Math.min(1, px / 64, (width - px) / 64);
          const variation = 0.76 + 0.24 * Math.sin(px * 0.14 + py * 0.08) ** 2;

          const opacity =
            (0.055 * canvasEdge +
              0.48 * coreMain +
              0.16 * ribbonMain +
              0.24 * coreDeriv +
              0.07 * ribbonDeriv +
              axisGlow) *
            fade *
            variation;

          if (opacity > 0.004) {
            let kind: PixelKind = "grid";
            if (ribbonMain > 0.032 || coreMain > 0.05) {
              kind = "curve";
            } else if (coreDeriv > 0.06 || ribbonDeriv > 0.14) {
              kind = "deriv";
            }
            const size =
              1.0 +
              1.4 * coreMain +
              0.55 * ribbonMain +
              0.85 * coreDeriv +
              0.25 * ribbonDeriv;
            pixels.push({ x: px, y: py, size, opacity, kind });
          }
        }
      }

      render();
    };

    const animate = (now: number) => {
      frameId = 0;
      if (document.hidden || !width) return;

      const dt = Math.min(48, Math.max(0, now - lastTime));
      lastTime = now;
      const motionMode = document.documentElement.dataset.reduceMotion;
      const prefersReduce = motionMode === "off" || (motionMode !== "on" && reducedQuery.matches);
      const amount = prefersReduce ? 1 : 1 - Math.exp(-dt / 55);
      const approach = (v: number, t: number, tol: number) =>
        Math.abs(t - v) < tol ? t : v + (t - v) * amount;

      level = approach(level, targetLevel, 0.002);
      lens.x = approach(lens.x, lens.targetX, 0.25);
      lens.y = approach(lens.y, lens.targetY, 0.25);
      lens.strength = approach(lens.strength, lens.targetStrength, 0.002);

      render();

      if (
        level !== targetLevel ||
        lens.x !== lens.targetX ||
        lens.y !== lens.targetY ||
        lens.strength !== lens.targetStrength
      ) {
        frameId = window.requestAnimationFrame(animate);
      }
    };

    const requestDraw = () => {
      if (!frameId && !document.hidden && width) {
        lastTime = performance.now();
        frameId = window.requestAnimationFrame(animate);
      }
    };

    const selectLevel = (rawValue: number) => {
      targetLevel = Math.max(-1.9, Math.min(1.9, Math.round(rawValue * 20) / 20));
      if (sliderRef.current) {
        sliderRef.current.value = String(targetLevel);
      }
      requestDraw();
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!width || e.pointerType === "touch" || isColumnDragActive() || e.buttons !== 0) {
        return;
      }
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest("button, input, a, .v-composer-shell")) {
        lens.targetStrength = 0;
        requestDraw();
        return;
      }
      const rect = canvas.getBoundingClientRect();
      lens.targetX = e.clientX - rect.left;
      lens.targetY = e.clientY - rect.top;
      lens.targetStrength = 1;
      if (!lens.strength) {
        lens.x = lens.targetX;
        lens.y = lens.targetY;
      }
      // 在画布横向滑动指针时平滑贯穿 1 实根 -> 3 实根 -> 1 实根临界区
      selectLevel(-1.6 + (lens.targetX / width) * 2.8);
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType !== "touch" || !width || isColumnDragActive()) return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest("button, input, a, .v-composer-shell")) return;
      const rect = canvas.getBoundingClientRect();
      lens.targetX = e.clientX - rect.left;
      lens.targetY = e.clientY - rect.top;
      lens.targetStrength = 1;
      selectLevel(-1.6 + (lens.targetX / width) * 2.8);
    };

    const onPointerLeave = () => {
      lens.targetStrength = 0;
      requestDraw();
    };

    const sliderEl = sliderRef.current;
    const onSliderInput = () => {
      if (!sliderEl) return;
      lens.targetStrength = 0;
      selectLevel(Number(sliderEl.value));
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        if (frameId) {
          window.cancelAnimationFrame(frameId);
          frameId = 0;
        }
      } else {
        requestDraw();
      }
    };

    const resizeObserver = new ResizeObserver(rebuild);
    resizeObserver.observe(canvas);

    const themeObserver = new MutationObserver(rebuild);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-resolved-theme"],
    });

    pageEl.addEventListener("pointermove", onPointerMove, { passive: true });
    pageEl.addEventListener("pointerdown", onPointerDown, { passive: true });
    pageEl.addEventListener("pointerleave", onPointerLeave);
    sliderEl?.addEventListener("input", onSliderInput);
    reducedQuery.addEventListener("change", requestDraw);
    document.addEventListener("visibilitychange", onVisibilityChange);

    rebuild();

    return () => {
      if (frameId) window.cancelAnimationFrame(frameId);
      resizeObserver.disconnect();
      themeObserver.disconnect();
      pageEl.removeEventListener("pointermove", onPointerMove);
      pageEl.removeEventListener("pointerdown", onPointerDown);
      pageEl.removeEventListener("pointerleave", onPointerLeave);
      sliderEl?.removeEventListener("input", onSliderInput);
      reducedQuery.removeEventListener("change", requestDraw);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [sliderRef]);

  return (
    <div ref={stageRef} className="v-derivative-backdrop" aria-hidden="true">
      <canvas ref={canvasRef} className="v-derivative-canvas" />
      <div className="v-field-caption">
        <span className="v-field-eq" dangerouslySetInnerHTML={{ __html: MAIN_EQ_HTML }} />
        <span
          className="v-field-eq v-field-eq-sub"
          dangerouslySetInnerHTML={{ __html: DERIV_EQ_HTML }}
        />
        <span className="v-field-param v-tabular">
          <span dangerouslySetInnerHTML={{ __html: PARAM_PREFIX_HTML }} />
          <span ref={readoutRef}>−0.25 (3 实根)</span>
        </span>
      </div>
    </div>
  );
};
