import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ArtifactKind, WorkbenchArtifact, WorkbenchArtifactMeta } from "../../../shared/protocol";
import { compileMathExpression, findLevelCrossings, numericDerivative } from "../../lib/math-expr";
import { MathCurveIcon } from "../Icons";

export interface WorkbenchCanvasPaneProps {
  open: boolean;
  active: boolean;
  hasSession: boolean;
  isRunning: boolean;
  canvasArtifacts: WorkbenchArtifact[];
  activeCanvasArtifact: WorkbenchArtifact | null;
  onSelectArtifact: (id: string | null) => void;
  onSaveArtifact: (input: {
    id?: string;
    kind: ArtifactKind;
    title: string;
    content: string;
    meta?: WorkbenchArtifactMeta;
  }) => Promise<void>;
}

export const WorkbenchCanvasPane: React.FC<WorkbenchCanvasPaneProps> = ({
  open,
  active,
  hasSession,
  isRunning,
  canvasArtifacts,
  activeCanvasArtifact,
  onSelectArtifact,
  onSaveArtifact,
}) => {
  // 导数画板交互状态
  const [exprInput, setExprInput] = useState("2*ln(x) + exp(x) - 7*x + 4");
  const [xMinInput, setXMinInput] = useState("0.08");
  const [xMaxInput, setXMaxInput] = useState("2.66");
  const [paramValue, setParamValue] = useState(-0.25);
  const [paramName, setParamName] = useState("k");
  const [showDerivCurve, setShowDerivCurve] = useState(true);
  const [showTangent, setShowTangent] = useState(true);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const [savingCanvas, setSavingCanvas] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement>(null);


  // 切换 math-canvas 产物时同步画板规格
  useEffect(() => {
    const spec = activeCanvasArtifact?.meta?.mathSpec;
    if (!spec) return;
    if (spec.expressions?.[0]?.expr) {
      setExprInput(spec.expressions[0].expr);
    }
    if (Array.isArray(spec.domain) && spec.domain.length === 2) {
      setXMinInput(String(spec.domain[0]));
      setXMaxInput(String(spec.domain[1]));
    }
    if (spec.parameter) {
      setParamName(spec.parameter.name || "k");
      setParamValue(spec.parameter.initial ?? -0.25);
    }
    if (spec.showDerivative !== undefined) {
      setShowDerivCurve(Boolean(spec.showDerivative));
    }
  }, [activeCanvasArtifact?.id]);

  // 编译数学表达式并计算实根/悬停导数
  const parsedDomain = useMemo(() => {
    const a = Number(xMinInput);
    const b = Number(xMaxInput);
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) {
      return { xMin: 0.08, xMax: 2.66 };
    }
    return { xMin: a, xMax: b };
  }, [xMinInput, xMaxInput]);

  const compiled = useMemo(() => compileMathExpression(exprInput), [exprInput]);

  const exprUsesParam = useMemo(() => {
    const stripped = exprInput.replace(
      /sqrt|exp|asin|acos|atan|floor|ceil|cos|sin|tan|log|ln|lg|abs|pi/giu,
      " ",
    );
    return stripped.toLowerCase().includes(paramName.toLowerCase());
  }, [exprInput, paramName]);

  const effectiveLevelY = exprUsesParam ? 0 : paramValue;

  const levelRoots = useMemo(() => {
    if (!compiled.fn) return [];
    return findLevelCrossings(
      compiled.fn,
      parsedDomain.xMin,
      parsedDomain.xMax,
      effectiveLevelY,
      paramValue,
      paramName,
    );
  }, [compiled.fn, parsedDomain, effectiveLevelY, paramValue, paramName]);

  const hoverMetrics = useMemo(() => {
    if (!compiled.fn || hoverX === null) return null;
    const fx = compiled.fn(hoverX, paramValue, paramName);
    const dfx = numericDerivative(compiled.fn, hoverX, paramValue, paramName);
    if (!Number.isFinite(fx)) return null;
    return { x: hoverX, fx, dfx };
  }, [compiled.fn, hoverX, paramValue, paramName]);

  // 绘制 HiDPI 函数与导数图像
  useEffect(() => {
    if (!open || !active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const rect = canvas.getBoundingClientRect();
    const w = Math.max(260, rect.width || 360);
    const h = Math.max(200, rect.height || 260);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const style = getComputedStyle(document.documentElement);
    const accent = style.getPropertyValue("--accent").trim() || "#254B85";
    const gold = style.getPropertyValue("--gold").trim() || "#B78327";
    const muted = style.getPropertyValue("--text-muted").trim() || "#64748B";
    const hairline = style.getPropertyValue("--border-hairline").trim() || "rgba(15,23,42,0.12)";
    const textSecondary = style.getPropertyValue("--text-secondary").trim() || "#475569";

    ctx.clearRect(0, 0, w, h);

    const { xMin, xMax } = parsedDomain;
    const sampleCount = 260;
    const xs: number[] = [];
    const ys: number[] = [];
    const dys: number[] = [];

    if (compiled.fn) {
      for (let i = 0; i <= sampleCount; i++) {
        const x = xMin + ((xMax - xMin) * i) / sampleCount;
        const y = compiled.fn(x, paramValue, paramName);
        const dy = showDerivCurve ? numericDerivative(compiled.fn, x, paramValue, paramName) : Number.NaN;
        xs.push(x);
        ys.push(Number.isFinite(y) && Math.abs(y) < 1e4 ? y : Number.NaN);
        dys.push(Number.isFinite(dy) && Math.abs(dy) < 1e4 ? dy : Number.NaN);
      }
    }

    const validY = [
      ...ys.filter((v) => Number.isFinite(v)),
      ...(showDerivCurve ? dys.filter((v) => Number.isFinite(v)) : []),
      effectiveLevelY,
      0,
    ];
    let yMin = validY.length ? Math.min(...validY) : -4;
    let yMax = validY.length ? Math.max(...validY) : 4;
    if (yMax - yMin < 1e-3) {
      yMin -= 2;
      yMax += 2;
    }
    const yPad = (yMax - yMin) * 0.14;
    yMin -= yPad;
    yMax += yPad;

    const padL = 34;
    const padR = 14;
    const padT = 16;
    const padB = 24;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const toPx = (x: number) => padL + ((x - xMin) / (xMax - xMin)) * plotW;
    const toPy = (y: number) => padT + ((yMax - y) / (yMax - yMin)) * plotH;

    // 坐标网格与 x/y 轴
    ctx.strokeStyle = hairline;
    ctx.lineWidth = 1;
    if (yMin <= 0 && yMax >= 0) {
      const y0 = toPy(0);
      ctx.beginPath();
      ctx.moveTo(padL, y0);
      ctx.lineTo(w - padR, y0);
      ctx.stroke();
    }
    if (xMin <= 0 && xMax >= 0) {
      const x0 = toPx(0);
      ctx.beginPath();
      ctx.moveTo(x0, padT);
      ctx.lineTo(x0, h - padB);
      ctx.stroke();
    }

    // 水平参考线 y = effectiveLevelY（含参表达式自动归零求零点）
    const yLevel = toPy(effectiveLevelY);
    if (yLevel >= padT && yLevel <= h - padB) {
      ctx.save();
      ctx.strokeStyle = gold;
      ctx.globalAlpha = 0.85;
      ctx.lineWidth = 1.25;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(padL, yLevel);
      ctx.lineTo(w - padR, yLevel);
      ctx.stroke();
      ctx.restore();
    }

    const strokeSeries = (values: number[], color: string, lw: number, dashed = false) => {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      if (dashed) ctx.setLineDash([5, 4]);
      let started = false;
      ctx.beginPath();
      for (let i = 0; i < xs.length; i++) {
        const yv = values[i];
        if (!Number.isFinite(yv) || (i > 0 && Number.isFinite(values[i - 1]) && Math.abs(yv - values[i - 1]) > (yMax - yMin) * 1.4)) {
          started = false;
          continue;
        }
        const px = toPx(xs[i]);
        const py = toPy(yv);
        if (!started) {
          ctx.moveTo(px, py);
          started = true;
        } else {
          ctx.lineTo(px, py);
        }
      }
      ctx.stroke();
      ctx.restore();
    };

    if (showDerivCurve) {
      strokeSeries(dys, textSecondary, 1.6, true);
    }
    strokeSeries(ys, accent, 2.2, false);

    // 交点标点
    for (const rx of levelRoots) {
      const px = toPx(rx);
      ctx.fillStyle = gold;
      ctx.beginPath();
      ctx.arc(px, yLevel, 4, 0, Math.PI * 2);
      ctx.fill();
    }

    // 鼠标悬停切线与锚点
    if (showTangent && hoverMetrics && Number.isFinite(hoverMetrics.dfx)) {
      const hx = toPx(hoverMetrics.x);
      const hy = toPy(hoverMetrics.fx);
      const spanX = (xMax - xMin) * 0.22;
      const x1 = hoverMetrics.x - spanX;
      const y1 = hoverMetrics.fx - hoverMetrics.dfx * spanX;
      const x2 = hoverMetrics.x + spanX;
      const y2 = hoverMetrics.fx + hoverMetrics.dfx * spanX;

      ctx.save();
      ctx.strokeStyle = textSecondary;
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.moveTo(toPx(x1), toPy(y1));
      ctx.lineTo(toPx(x2), toPy(y2));
      ctx.stroke();
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(hx, hy, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 极简角标刻度
    ctx.fillStyle = textSecondary;
    ctx.font = '11px -apple-system, BlinkMacSystemFont, "SF Mono", monospace';
    ctx.textAlign = "left";
    ctx.fillText(xMin.toFixed(2), padL, h - 7);
    ctx.textAlign = "right";
    ctx.fillText(xMax.toFixed(2), w - padR, h - 7);
    ctx.textAlign = "left";
    ctx.fillText(yMax.toFixed(1), 4, padT + 9);
    ctx.fillText(yMin.toFixed(1), 4, h - padB);
  }, [open, active, compiled, parsedDomain, effectiveLevelY, paramValue, paramName, showDerivCurve, showTangent, hoverMetrics, levelRoots]);

  const handleSaveCanvas = async () => {
    if (!hasSession || savingCanvas || !exprInput.trim()) return;
    setSavingCanvas(true);
    try {
      await onSaveArtifact({
        id: activeCanvasArtifact?.id,
        kind: "math-canvas",
        title: activeCanvasArtifact?.title || `函数画板：${exprInput.slice(0, 18)}`,
        content: `f(x) = ${exprInput}`,
        meta: {
          mathSpec: {
            expressions: [{ expr: exprInput, label: "f(x)" }],
            domain: [parsedDomain.xMin, parsedDomain.xMax],
            parameter: { name: paramName, min: -4, max: 4, step: 0.05, initial: paramValue },
            showDerivative: showDerivCurve,
          },
        },
      });
    } finally {
      setSavingCanvas(false);
    }
  };

  return (
<div className="v-workbench-sec">
  {canvasArtifacts.length > 1 ? (
    <div className="v-workbench-chip-row v-scroll">
      {canvasArtifacts.map((art) => (
        <button
          key={art.id}
          type="button"
          className="v-ghost-btn v-workbench-chip"
          data-active={activeCanvasArtifact?.id === art.id ? "true" : "false"}
          onClick={() => onSelectArtifact(art.id)}
        >
          {art.title}
        </button>
      ))}
    </div>
  ) : null}

  <div className="v-workbench-toolbar">
    <div className="v-workbench-art-title">
      <MathCurveIcon size={14} />
      <span>函数与导数交互画板</span>
    </div>
    <button
      type="button"
      className="v-ghost-btn"
      style={{ padding: "4px 10px", fontSize: 12, color: "var(--accent)" }}
      disabled={!hasSession || savingCanvas || Boolean(compiled.error)}
      title={hasSession ? "将当前函数画板保存到工作台" : "发送首条消息或创建对话后可保存"}
      onClick={() => void handleSaveCanvas()}
    >
      {savingCanvas ? "保存中…" : "保存至工作台"}
    </button>
  </div>

  <div className="v-grouped-panel" style={{ padding: "8px 10px", display: "flex", flexDirection: "column", gap: 8 }}>
    <label className="v-canvas-field">
      <span>f(x) =</span>
      <input
        type="text"
        className="v-canvas-input"
        value={exprInput}
        onChange={(e) => setExprInput(e.target.value)}
        placeholder="例如：2*ln(x) + exp(x) - 7*x + 4"
      />
    </label>

    <div className="v-canvas-row">
      <label className="v-canvas-domain">
        <span>区间</span>
        <input
          type="text"
          className="v-canvas-input is-num v-tabular"
          value={xMinInput}
          onChange={(e) => setXMinInput(e.target.value)}
        />
        <span>到</span>
        <input
          type="text"
          className="v-canvas-input is-num v-tabular"
          value={xMaxInput}
          onChange={(e) => setXMaxInput(e.target.value)}
        />
      </label>

      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <button
          type="button"
          className="v-ghost-btn v-workbench-chip"
          data-active={showDerivCurve ? "true" : "false"}
          onClick={() => setShowDerivCurve((s) => !s)}
        >
          f′(x)
        </button>
        <button
          type="button"
          className="v-ghost-btn v-workbench-chip"
          data-active={showTangent ? "true" : "false"}
          onClick={() => setShowTangent((s) => !s)}
        >
          切线
        </button>
      </div>
    </div>

    <div className="v-canvas-slider-row v-tabular">
      <span>
        {paramName} = {paramValue.toFixed(2)}
      </span>
      <input
        type="range"
        min="-4"
        max="4"
        step="0.05"
        value={paramValue}
        className="v-level-slider"
        style={{ flex: 1, width: "auto" }}
        onChange={(e) => setParamValue(Number(e.target.value))}
      />
      <span style={{ color: "var(--gold)" }}>{levelRoots.length} 个实根</span>
    </div>
  </div>

  {compiled.error ? (
    <div className="v-msg-error" style={{ marginTop: 8 }}>{compiled.error}</div>
  ) : null}

  <div className="v-canvas-stage">
    <canvas
      ref={canvasRef}
      className="v-math-canvas-el"
      onMouseMove={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        const padL = 34;
        const padR = 14;
        const plotW = Math.max(10, rect.width - padL - padR);
        const ratio = (e.clientX - rect.left - padL) / plotW;
        if (ratio < 0 || ratio > 1) {
          setHoverX(null);
          return;
        }
        setHoverX(parsedDomain.xMin + ratio * (parsedDomain.xMax - parsedDomain.xMin));
      }}
      onMouseLeave={() => setHoverX(null)}
    />
  </div>

  <div className="v-canvas-readout v-tabular">
    {hoverMetrics ? (
      <span>
        x = {hoverMetrics.x.toFixed(3)} / f(x) = {hoverMetrics.fx.toFixed(3)} / f′(x) ={" "}
        {Number.isFinite(hoverMetrics.dfx) ? hoverMetrics.dfx.toFixed(3) : "未定义"}
      </span>
    ) : (
      <span>移动指针至曲线上方查看瞬时导数与切线斜率</span>
    )}
  </div>
</div>
  );
};
