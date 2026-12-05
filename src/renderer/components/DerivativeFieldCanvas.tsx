import katex from "katex";
import React, { useEffect, useMemo, useRef } from "react";

interface MathCurveSpec {
  id: string;
  fn: (x: number) => number;
  dfn: (x: number) => number;
  dotAlpha: number;
  lineAlpha: number;
  useGold?: boolean;
  extremaX?: number[];
}

// 三组经典高中导数压轴函数族（同构放缩、对数偏移与三角零点交织）
const CURVES: MathCurveSpec[] = [
  {
    id: "exp-iso",
    fn: (x) => 0.62 * (x * Math.exp(0.38 * x) - x - 0.55),
    dfn: (x) => 0.62 * ((1 + 0.38 * x) * Math.exp(0.38 * x) - 1),
    dotAlpha: 0.42,
    lineAlpha: 0.19,
    extremaX: [0],
  },
  {
    id: "log-offset",
    fn: (x) => 0.85 * Math.log(x * x + 1) - 0.34 * x - 0.25,
    dfn: (x) => (1.7 * x) / (x * x + 1) - 0.34,
    dotAlpha: 0.28,
    lineAlpha: 0.13,
    extremaX: [0.2087, 4.7913],
  },
  {
    id: "trig-mix",
    fn: (x) => 0.44 * x * Math.sin(0.9 * x) - 0.11 * x * x + 0.45,
    dfn: (x) => 0.44 * Math.sin(0.9 * x) + 0.396 * x * Math.cos(0.9 * x) - 0.22 * x,
    dotAlpha: 0.25,
    lineAlpha: 0.11,
    useGold: true,
  },
];

const CORNER_FORMULAS: Array<{ pos: "tl" | "tr" | "bl" | "br"; tex: string }> = [
  { pos: "tl", tex: "e^{x} \\ge x + 1" },
  { pos: "tr", tex: "\\ln x \\le x - 1" },
  { pos: "bl", tex: "\\frac{f(x_1)-f(x_2)}{x_1-x_2} > f'\\!\\left(\\frac{x_1+x_2}{2}\\right)" },
  { pos: "br", tex: "y - f(x_0) = f'(x_0)(x - x_0)" },
];

export const DerivativeFieldCanvas: React.FC = () => {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const cornerHtml = useMemo(
    () =>
      CORNER_FORMULAS.map((item) => ({
        pos: item.pos,
        html: katex.renderToString(item.tex, { displayMode: false, throwOnError: false, strict: false }),
      })),
    [],
  );

  useEffect(() => {
    const stageEl = stageRef.current;
    const canvas = canvasRef.current;
    if (!stageEl || !canvas) return;
    const parent = stageEl.parentElement;
    if (!parent) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    let rafId = 0;
    let width = 0;
    let height = 0;
    let dpr = window.devicePixelRatio || 1;
    let hovering = false;
    let targetMathX = 1.05;
    let currentMathX = 1.05;
    let startTime = performance.now();

    const xMin = -3.4;
    const xMax = 3.4;
    const yMin = -2.1;
    const yMax = 2.1;

    const toPxX = (mx: number) => ((mx - xMin) / (xMax - xMin)) * width;
    const toPxY = (my: number) => height * (1 - (my - yMin) / (yMax - yMin));
    const toMathX = (px: number) => xMin + (px / Math.max(1, width)) * (xMax - xMin);

    // 淡出中央标题区掩模（越靠近画布中心透明度越柔，保持文字主体绝对清晰）
    const centerCalmFactor = (px: number, py: number): number => {
      const dx = (px - width * 0.5) / Math.max(120, width * 0.25);
      const dy = (py - height * 0.48) / Math.max(85, height * 0.22);
      const d2 = dx * dx + dy * dy;
      return Math.min(1, 0.22 + 0.78 * (1 - Math.exp(-d2 * 1.45)));
    };

    const readThemePalette = () => {
      const isDark = document.documentElement.getAttribute("data-resolved-theme") === "dark";
      return isDark
        ? {
            accentRgb: "99, 149, 245",
            goldRgb: "224, 172, 75",
            gridRgb: "148, 163, 184",
            textRgb: "226, 232, 240",
          }
        : {
            accentRgb: "37, 75, 133",
            goldRgb: "183, 131, 39",
            gridRgb: "82, 96, 117",
            textRgb: "15, 23, 42",
          };
    };

    const drawFrame = (now: number) => {
      if (width <= 0 || height <= 0) return;

      if (!hovering && !reducedMotion) {
        const t = (now - startTime) * 0.00055;
        targetMathX = 1.05 + Math.sin(t) * 0.95;
      }
      currentMathX += (targetMathX - currentMathX) * (reducedMotion ? 1 : 0.14);

      const palette = readThemePalette();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      // 1. 低对比度坐标基准线与微点阵斜率场
      ctx.save();
      const axisY = toPxY(0);
      const axisX = toPxX(0);
      ctx.strokeStyle = `rgba(${palette.gridRgb}, 0.09)`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(24, axisY);
      ctx.lineTo(width - 24, axisY);
      ctx.moveTo(axisX, 42);
      ctx.lineTo(axisX, height - 24);
      ctx.stroke();

      const step = 28;
      for (let py = 36; py < height - 24; py += step) {
        for (let px = 28; px < width - 28; px += step) {
          const calm = centerCalmFactor(px, py);
          const mx = toMathX(px);
          const slope = CURVES[0].dfn(mx);
          const angle = Math.atan(slope * 0.72);
          const len = 4.2;
          const dx = Math.cos(angle) * len;
          const dy = -Math.sin(angle) * len;

          ctx.fillStyle = `rgba(${palette.gridRgb}, ${(0.18 * calm).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(px, py, 1.05, 0, Math.PI * 2);
          ctx.fill();

          ctx.strokeStyle = `rgba(${palette.accentRgb}, ${(0.12 * calm).toFixed(3)})`;
          ctx.lineWidth = 0.85;
          ctx.beginPath();
          ctx.moveTo(px - dx, py - dy);
          ctx.lineTo(px + dx, py + dy);
          ctx.stroke();
        }
      }
      ctx.restore();

      // 2. 高阶导数经典函数曲线（导引细线 + 离散高亮点阵 + 极值环）
      for (const curve of CURVES) {
        const rgb = curve.useGold ? palette.goldRgb : palette.accentRgb;

        ctx.save();
        ctx.strokeStyle = `rgba(${rgb}, ${curve.lineAlpha})`;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        let started = false;
        const samples = 136;
        for (let i = 0; i <= samples; i++) {
          const mx = xMin + (i / samples) * (xMax - xMin);
          const my = curve.fn(mx);
          if (!Number.isFinite(my) || my < yMin - 1.2 || my > yMax + 1.2) {
            started = false;
            continue;
          }
          const px = toPxX(mx);
          const py = toPxY(my);
          if (!started) {
            ctx.moveTo(px, py);
            started = true;
          } else {
            ctx.lineTo(px, py);
          }
        }
        ctx.stroke();

        // 沿函数轨迹采样发光点阵
        const dotCount = 54;
        for (let i = 0; i <= dotCount; i++) {
          const mx = xMin + (i / dotCount) * (xMax - xMin);
          const my = curve.fn(mx);
          if (!Number.isFinite(my) || my < yMin - 0.5 || my > yMax + 0.5) continue;
          const px = toPxX(mx);
          const py = toPxY(my);
          const calm = centerCalmFactor(px, py);
          ctx.fillStyle = `rgba(${rgb}, ${(curve.dotAlpha * calm).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(px, py, i % 3 === 0 ? 1.85 : 1.25, 0, Math.PI * 2);
          ctx.fill();
        }

        // 驻点/极值微圆环
        for (const ex of curve.extremaX ?? []) {
          if (ex < xMin || ex > xMax) continue;
          const ey = curve.fn(ex);
          const px = toPxX(ex);
          const py = toPxY(ey);
          ctx.strokeStyle = `rgba(${rgb}, 0.45)`;
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(px, py, 3.6, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.restore();
      }

      // 3. 鼠标/锚点动态切线与斜率微标 k = f'(x0)
      const primary = CURVES[0];
      const clampedX = Math.max(xMin + 0.35, Math.min(xMax - 0.35, currentMathX));
      const y0 = primary.fn(clampedX);
      const slope = primary.dfn(clampedX);
      if (Number.isFinite(y0) && Number.isFinite(slope)) {
        const px0 = toPxX(clampedX);
        const py0 = toPxY(y0);
        const spanX = 1.35;
        const x1 = clampedX - spanX;
        const x2 = clampedX + spanX;
        const y1 = y0 + slope * (x1 - clampedX);
        const y2 = y0 + slope * (x2 - clampedX);

        ctx.save();
        // 切线延长细线
        ctx.strokeStyle = `rgba(${palette.goldRgb}, 0.52)`;
        ctx.lineWidth = 1.35;
        ctx.beginPath();
        ctx.moveTo(toPxX(x1), toPxY(y1));
        ctx.lineTo(toPxX(x2), toPxY(y2));
        ctx.stroke();

        // 投影虚线至横轴
        ctx.setLineDash([3, 4]);
        ctx.strokeStyle = `rgba(${palette.goldRgb}, 0.26)`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(px0, py0);
        ctx.lineTo(px0, axisY);
        ctx.stroke();
        ctx.setLineDash([]);

        // 切点外圈与实心内核
        ctx.fillStyle = `rgba(${palette.goldRgb}, 0.92)`;
        ctx.beginPath();
        ctx.arc(px0, py0, 3.4, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = `rgba(${palette.goldRgb}, 0.32)`;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(px0, py0, 7.5, 0, Math.PI * 2);
        ctx.stroke();

        // 等宽极简斜率标记（位于切点右侧且避开边缘）
        const label = `x₀ = ${clampedX.toFixed(2)}  k = ${slope.toFixed(2)}`;
        ctx.font = '11px ui-monospace, "SF Mono", Menlo, monospace';
        const textWidth = ctx.measureText(label).width;
        const labelX = Math.min(width - textWidth - 16, Math.max(16, px0 + 12));
        const labelY = py0 > height * 0.72 ? py0 - 14 : py0 + 18;
        ctx.fillStyle = `rgba(${palette.textRgb}, 0.42)`;
        ctx.fillText(label, labelX, labelY);
        ctx.restore();
      }
    };

    const resize = () => {
      const rect = stageEl.getBoundingClientRect();
      dpr = window.devicePixelRatio || 1;
      width = rect.width;
      height = rect.height;
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      drawFrame(performance.now());
    };

    const onPointerMove = (e: PointerEvent) => {
      const rect = stageEl.getBoundingClientRect();
      if (rect.width <= 0) return;
      hovering = true;
      const relX = e.clientX - rect.left;
      targetMathX = xMin + Math.max(0, Math.min(1, relX / rect.width)) * (xMax - xMin);
      if (reducedMotion) {
        drawFrame(performance.now());
      }
    };

    const onPointerLeave = () => {
      hovering = false;
    };

    const observer = new ResizeObserver(resize);
    observer.observe(stageEl);
    resize();

    const themeObserver = new MutationObserver(() => {
      drawFrame(performance.now());
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-resolved-theme"],
    });

    parent.addEventListener("pointermove", onPointerMove);
    parent.addEventListener("pointerleave", onPointerLeave);

    if (!reducedMotion) {
      const loop = (now: number) => {
        drawFrame(now);
        rafId = window.requestAnimationFrame(loop);
      };
      rafId = window.requestAnimationFrame(loop);
    }

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      observer.disconnect();
      themeObserver.disconnect();
      parent.removeEventListener("pointermove", onPointerMove);
      parent.removeEventListener("pointerleave", onPointerLeave);
    };
  }, []);

  return (
    <div ref={stageRef} className="v-derivative-backdrop" aria-hidden="true">
      <canvas ref={canvasRef} className="v-derivative-canvas" />
      <div className="v-empty-formulas">
        {cornerHtml.map((item) => (
          <div
            key={item.pos}
            className={`v-formula-corner v-formula-${item.pos}`}
            dangerouslySetInnerHTML={{ __html: item.html }}
          />
        ))}
      </div>
    </div>
  );
};
