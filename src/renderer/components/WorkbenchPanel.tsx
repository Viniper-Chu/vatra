import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  ArtifactKind,
  BackgroundJobItem,
  CheckpointDetail,
  GitWorkspaceStatus,
  OcrRepairTargetWriteback,
  PlanHandoffRecord,
  SandboxStatusDetail,
  WorkbenchArtifact,
  WorkbenchArtifactMeta,
  WorkspaceCheckpoint,
} from "../../shared/protocol";
import { renderMarkdownHtml, sanitizeSvgHtml } from "../lib/markdown";
import {
  compileMathExpression,
  findLevelCrossings,
  numericDerivative,
} from "../lib/math-expr";
import {
  AsymmetricInfinityMark,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CompassPlanIcon,
  CopyIcon,
  DiffSplitIcon,
  ExternalOpenIcon,
  FileTextIcon,
  FolderOpenIcon,
  GitCommitIcon,
  HistoryUndoIcon,
  MathCurveIcon,
  QuoteAskIcon,
  RefreshIcon,
  TerminalIcon,
  TrashDeleteIcon,
  UndoIcon,
} from "./Icons";
import { openContextMenu, type ContextMenuItem } from "./ContextMenu";

export type WorkbenchTab = "preview" | "canvas" | "diff" | "plan" | "jobs";

const TYPOGRAPHY_RULE_LABELS: Record<string, string> = {
  upright_log_operator: "直立对数算子",
  glued_factor_log: "粘连对数修正",
  complex_isin_fix: "复数符号归一",
  upright_math_func: "正体函数名",
  parallel_double_slash: "平行双斜杠",
  stacked_fraction: "上下分式",
  blank_underline_unified: "填空下划线",
  choice_parens_aligned: "选括对齐题尾",
  choice_parens_moved_off_ref: "选括移回题干",
  choice_parens_unified: "选括统一全角",
  orphan_display_punct_fixed: "行间标点修正",
  section_parens_fullwidth: "大题全角括号",
  score_prefix_unified: "分值统一格式",
  subquestion_parens_unified: "小题序号括弧",
  prose_solid_period: "题号实心句点",
};

interface WorkbenchPanelProps {
  open: boolean;
  width: number;
  activeTab: WorkbenchTab;
  hasSession: boolean;
  isRunning: boolean;
  artifacts: WorkbenchArtifact[];
  selectedArtifactId: string | null;
  checkpoints: WorkspaceCheckpoint[];
  diffDetail: CheckpointDetail | null;
  sandboxInfo: SandboxStatusDetail | null;
  planHandoffs: PlanHandoffRecord[];
  backgroundJobs?: BackgroundJobItem[];
  currentSessionId?: string | null;
  onResizeWidth: (nextWidth: number) => void;
  onChangeTab: (tab: WorkbenchTab) => void;
  onSelectArtifact: (id: string | null) => void;
  onClose: () => void;
  onSaveArtifact: (input: {
    id?: string;
    kind: ArtifactKind;
    title: string;
    content: string;
    meta?: WorkbenchArtifactMeta;
  }) => Promise<void>;
  onDeleteArtifact: (artifactId: string) => Promise<void>;
  onPreviewCheckpoint: (checkpointId: string) => Promise<void>;
  onRestoreCheckpoint: (checkpointId: string) => Promise<void>;
  onApprovePlan: (artifactId: string, note?: string) => Promise<void>;
  onRefreshJobs?: () => Promise<void>;
  onKillJob?: (jobId: string) => Promise<void>;
  onFileAction?: (filePath: string, action: "open" | "reveal") => Promise<void>;
  onNormalizeOcr?: (
    text: string,
    mode?: "text" | "formula" | "table",
  ) => Promise<{
    text: string;
    changed: boolean;
    counts: Record<string, number>;
    warnings: string[];
    source: "shuyanqiao" | "builtin";
  }>;
  onApplyOcrRepair?: (input: {
    artifactId: string;
    repairedText: string;
    targetWriteback?: OcrRepairTargetWriteback;
  }) => Promise<{ ok: boolean; writtenTarget?: string }>;
  gitStatus?: GitWorkspaceStatus | null;
  gitDiffText?: string;
  gitSelectedPath?: string | null;
  onRefreshGitStatus?: () => Promise<void>;
  onSelectGitFileDiff?: (relativePath: string) => Promise<void>;
  onCommitGitChanges?: (
    message: string,
    paths?: string[],
  ) => Promise<{ ok: boolean; commitHash: string; summary: string }>;
  onQuotePlanToComposer: (text: string) => void;
}

const PLAN_APPROVAL_LABELS: Record<string, string> = {
  draft: "草稿方案",
  awaiting_approval: "待确认执行",
  approved: "正在执行",
  completed: "已落地完成",
};

export const WorkbenchPanel: React.FC<WorkbenchPanelProps> = ({
  open,
  width,
  activeTab,
  hasSession,
  isRunning,
  artifacts,
  selectedArtifactId,
  checkpoints,
  diffDetail,
  sandboxInfo,
  planHandoffs,
  backgroundJobs = [],
  currentSessionId = null,
  onResizeWidth,
  onChangeTab,
  onSelectArtifact,
  onClose,
  onSaveArtifact,
  onDeleteArtifact,
  onPreviewCheckpoint,
  onRestoreCheckpoint,
  onApprovePlan,
  onRefreshJobs,
  onKillJob,
  onFileAction,
  onNormalizeOcr,
  onApplyOcrRepair,
  gitStatus,
  gitDiffText,
  gitSelectedPath,
  onRefreshGitStatus,
  onSelectGitFileDiff,
  onCommitGitChanges,
  onQuotePlanToComposer,
}) => {
  const [sourceMode, setSourceMode] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmRestoreCpId, setConfirmRestoreCpId] = useState<string | null>(null);
  const [planNote, setPlanNote] = useState("");
  const [approvingPlan, setApprovingPlan] = useState(false);

  // 阶段 5：师生双版讲义预览翻页 & 数研桥 OCR 对照修复编辑状态
  const [bundleEditionId, setBundleEditionId] = useState<"student" | "teacher" | "single">("student");
  const [bundlePageIdx, setBundlePageIdx] = useState(0);
  const [repairDraft, setRepairDraft] = useState("");
  const [repairBusy, setRepairBusy] = useState(false);
  const [repairNotice, setRepairNotice] = useState<{ text: string; isError?: boolean } | null>(null);

  const [gitSelectedPaths, setGitSelectedPaths] = useState<string[]>([]);
  const [gitCommitMsg, setGitCommitMsg] = useState("");
  const [gitCommitBusy, setGitCommitBusy] = useState(false);
  const [gitNotice, setGitNotice] = useState<{ text: string; isError?: boolean } | null>(null);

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

  const previewArtifacts = useMemo(
    () => artifacts.filter((a) => a.kind !== "plan"),
    [artifacts],
  );
  const planArtifacts = useMemo(
    () => artifacts.filter((a) => a.kind === "plan"),
    [artifacts],
  );
  const canvasArtifacts = useMemo(
    () => artifacts.filter((a) => a.kind === "math-canvas"),
    [artifacts],
  );

  const activePreview =
    previewArtifacts.find((a) => a.id === selectedArtifactId) ?? previewArtifacts[0] ?? null;
  const activePlan =
    planArtifacts.find((a) => a.id === selectedArtifactId) ?? planArtifacts[0] ?? null;
  const activeCanvasArtifact =
    canvasArtifacts.find((a) => a.id === selectedArtifactId) ?? canvasArtifacts[0] ?? null;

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

  // 渲染预览 HTML
  const previewRenderedHtml = useMemo(() => {
    if (!activePreview) return "";
    if (activePreview.kind === "image") {
      return "";
    }
    if (activePreview.kind === "doc-bundle") {
      const md = activePreview.meta?.docBundle?.tableMarkdown;
      return md ? renderMarkdownHtml(md) : "";
    }
    if (activePreview.kind === "ocr-repair") {
      return renderMarkdownHtml(repairDraft || activePreview.content);
    }
    if (activePreview.kind === "svg") {
      return sanitizeSvgHtml(activePreview.content);
    }
    if (activePreview.kind === "latex") {
      const trimmed = activePreview.content.trim();
      const wrapped =
        trimmed.startsWith("$$") || trimmed.startsWith("\\[")
          ? trimmed
          : `$$\n${trimmed}\n$$`;
      return renderMarkdownHtml(wrapped);
    }
    if (activePreview.kind === "math-canvas") {
      const expr = activePreview.meta?.mathSpec?.expressions?.[0]?.expr;
      const summary = [
        activePreview.content,
        expr ? `\n\`\`\`\nf(x) = ${expr}\n\`\`\`` : "",
      ]
        .filter(Boolean)
        .join("\n");
      return renderMarkdownHtml(summary || activePreview.title);
    }
    return renderMarkdownHtml(activePreview.content);
  }, [activePreview, repairDraft]);

  useEffect(() => {
    if (!activePreview) return;
    if (activePreview.kind === "doc-bundle") {
      const eds = activePreview.meta?.docBundle?.editions ?? [];
      if (eds.length > 0 && !eds.some((e) => e.id === bundleEditionId)) {
        setBundleEditionId(eds[0]!.id);
      }
      setBundlePageIdx(0);
    } else if (activePreview.kind === "ocr-repair") {
      setRepairDraft(activePreview.meta?.ocrRepair?.repairedText ?? activePreview.content);
      setRepairNotice(null);
    }
  }, [activePreview?.id]);

  const activePlanHtml = useMemo(
    () => (activePlan ? renderMarkdownHtml(activePlan.content) : ""),
    [activePlan],
  );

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
    if (!open || activeTab !== "canvas") return;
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
  }, [open, activeTab, compiled, parsedDomain, effectiveLevelY, paramValue, paramName, showDerivCurve, showTangent, hoverMetrics, levelRoots]);

  const startResize = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;
    document.body.setAttribute("data-col-resizing", "true");
    const onMove = (ev: MouseEvent) => {
      const next = Math.min(620, Math.max(340, startWidth + (startX - ev.clientX)));
      onResizeWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.removeAttribute("data-col-resizing");
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  if (!open) return null;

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

  const openArtifactContextMenu = (e: React.MouseEvent, art: WorkbenchArtifact) => {
    e.preventDefault();
    e.stopPropagation();
    const fp = art.meta?.filePath;
    const items: ContextMenuItem[] = [
      {
        id: "wb-copy",
        label: "复制产物内容",
        icon: <CopyIcon size={13} />,
        onSelect: () => navigator.clipboard.writeText(art.content),
      },
      {
        id: "wb-toggle-src",
        label: sourceMode ? "切换至渲染视图" : "切换至源码视图",
        icon: <FileTextIcon size={13} />,
        onSelect: () => {
          onSelectArtifact(art.id);
          setSourceMode((v) => !v);
        },
      },
      ...(fp && onFileAction
        ? [
            { id: "wb-sep-1", separator: true },
            {
              id: "wb-open",
              label: "用系统默认应用打开",
              icon: <ExternalOpenIcon size={13} />,
              onSelect: () => onFileAction(fp, "open"),
            },
            {
              id: "wb-reveal",
              label: "在访达中显示",
              icon: <FolderOpenIcon size={13} />,
              onSelect: () => onFileAction(fp, "reveal"),
            },
            {
              id: "wb-copy-path",
              label: "复制文件路径",
              icon: <CopyIcon size={13} />,
              onSelect: () => navigator.clipboard.writeText(fp),
            },
          ]
        : []),
      { id: "wb-sep-2", separator: true },
      {
        id: "wb-delete",
        label: "从工作台移除此产物",
        icon: <TrashDeleteIcon size={13} />,
        danger: true,
        onSelect: () => onDeleteArtifact(art.id),
      },
    ];
    openContextMenu(e.clientX, e.clientY, items);
  };

  return (
    <aside className="v-workbench" style={{ width }} aria-label="辅助工作台">
      <div className="v-workbench-resizer" onMouseDown={startResize} aria-hidden="true" />

      <div className="v-workbench-head">
        <div className="v-segmented v-workbench-tabs" role="tablist" aria-label="工作台视图">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "preview"}
            className="v-segmented-item"
            data-active={activeTab === "preview" ? "true" : "false"}
            onClick={() => onChangeTab("preview")}
          >
            预览
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "canvas"}
            className="v-segmented-item"
            data-active={activeTab === "canvas" ? "true" : "false"}
            onClick={() => onChangeTab("canvas")}
          >
            画板
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "diff"}
            className="v-segmented-item"
            data-active={activeTab === "diff" ? "true" : "false"}
            onClick={() => onChangeTab("diff")}
          >
            改动
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "plan"}
            className="v-segmented-item"
            data-active={activeTab === "plan" ? "true" : "false"}
            onClick={() => onChangeTab("plan")}
          >
            计划
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "jobs"}
            className="v-segmented-item"
            data-active={activeTab === "jobs" ? "true" : "false"}
            onClick={() => onChangeTab("jobs")}
          >
            进程
            {backgroundJobs.some((j) => j.status === "running")
              ? ` (${backgroundJobs.filter((j) => j.status === "running").length})`
              : ""}
          </button>
        </div>

        <button
          type="button"
          className="v-ghost-btn v-icon-btn"
          style={{ width: 28, height: 28 }}
          title="收起辅助工作台 (⌘B)"
          aria-label="关闭工作台"
          onClick={onClose}
        >
          <CloseIcon size={14} />
        </button>
      </div>

      <div className="v-workbench-body v-scroll">
        {activeTab === "preview" ? (
          previewArtifacts.length === 0 ? (
            <div className="v-workbench-empty">
              <FileTextIcon size={20} />
              <div className="v-workbench-empty-title">暂无预览产物</div>
              <div className="v-workbench-empty-sub">
                助手输出 LaTeX、Markdown、SVG 或代码块后，可一键发送到工作台并保留渲染视图。
              </div>
            </div>
          ) : (
            <div
              className="v-workbench-sec"
              onContextMenu={(e) => {
                if (activePreview) openArtifactContextMenu(e, activePreview);
              }}
            >
              {previewArtifacts.length > 1 ? (
                <div className="v-workbench-chip-row v-scroll">
                  {previewArtifacts.map((art) => (
                    <button
                      key={art.id}
                      type="button"
                      className="v-ghost-btn v-workbench-chip"
                      title={art.title}
                      data-active={activePreview?.id === art.id ? "true" : "false"}
                      onClick={() => onSelectArtifact(art.id)}
                      onContextMenu={(e) => openArtifactContextMenu(e, art)}
                    >
                      {art.title}
                    </button>
                  ))}
                </div>
              ) : null}

              {activePreview ? (
                <>
                  <div className="v-workbench-toolbar">
                    <div className="v-workbench-art-title" title={activePreview.title}>
                      <span className="v-workbench-art-title-text">{activePreview.title}</span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                      <div className="v-segmented" style={{ padding: 2 }}>
                        <button
                          type="button"
                          className="v-segmented-item"
                          style={{ padding: "2px 8px", fontSize: 11.5 }}
                          data-active={!sourceMode ? "true" : "false"}
                          onClick={() => setSourceMode(false)}
                        >
                          渲染
                        </button>
                        <button
                          type="button"
                          className="v-segmented-item"
                          style={{ padding: "2px 8px", fontSize: 11.5 }}
                          data-active={sourceMode ? "true" : "false"}
                          onClick={() => setSourceMode(true)}
                        >
                          源码
                        </button>
                      </div>

                      {activePreview.meta?.filePath && onFileAction ? (
                        <>
                          <button
                            type="button"
                            className="v-ghost-btn v-icon-btn"
                            style={{ width: 26, height: 26 }}
                            title="用系统默认应用打开"
                            aria-label="默认应用打开"
                            onClick={() => void onFileAction(activePreview.meta.filePath!, "open")}
                          >
                            <ExternalOpenIcon size={13} />
                          </button>
                          <button
                            type="button"
                            className="v-ghost-btn v-icon-btn"
                            style={{ width: 26, height: 26 }}
                            title="在访达中显示"
                            aria-label="在访达中显示"
                            onClick={() => void onFileAction(activePreview.meta.filePath!, "reveal")}
                          >
                            <FolderOpenIcon size={13} />
                          </button>
                        </>
                      ) : null}

                      <button
                        type="button"
                        className="v-ghost-btn v-icon-btn"
                        style={{ width: 26, height: 26 }}
                        title="复制内容"
                        aria-label="复制产物"
                        onClick={async () => {
                          await navigator.clipboard.writeText(activePreview.content);
                          setCopiedId(activePreview.id);
                          window.setTimeout(() => setCopiedId(null), 1300);
                        }}
                      >
                        {copiedId === activePreview.id ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                      </button>

                      <button
                        type="button"
                        className="v-ghost-btn v-icon-btn"
                        style={{
                          width: confirmDeleteId === activePreview.id ? "auto" : 26,
                          height: 26,
                          padding: confirmDeleteId === activePreview.id ? "0 8px" : undefined,
                          fontSize: 11.5,
                          color: confirmDeleteId === activePreview.id ? "var(--danger)" : undefined,
                        }}
                        title={confirmDeleteId === activePreview.id ? "再次点击确认删除" : "从工作台移除"}
                        onClick={async () => {
                          if (confirmDeleteId !== activePreview.id) {
                            setConfirmDeleteId(activePreview.id);
                            return;
                          }
                          setConfirmDeleteId(null);
                          await onDeleteArtifact(activePreview.id);
                        }}
                      >
                        {confirmDeleteId === activePreview.id ? "确认删" : <CloseIcon size={12} />}
                      </button>
                    </div>
                  </div>

                  {sourceMode ? (
                    <pre className="v-workbench-source v-scroll">
                      {activePreview.kind === "image"
                        ? activePreview.meta?.filePath || activePreview.title
                        : activePreview.content}
                    </pre>
                  ) : activePreview.kind === "image" ? (
                    <div className="v-workbench-image-frame">
                      <img
                        src={activePreview.meta?.previewDataUrl || activePreview.content}
                        alt={activePreview.title}
                        className="v-workbench-img"
                      />
                    </div>
                  ) : activePreview.kind === "doc-bundle" ? (
                    (() => {
                      const bundle = activePreview.meta?.docBundle;
                      const editions = bundle?.editions ?? [];
                      const curEd =
                        editions.find((e) => e.id === bundleEditionId) ?? editions[0] ?? null;
                      const previews = curEd?.pagePreviews ?? [];
                      const safeIdx = Math.min(Math.max(0, bundlePageIdx), Math.max(0, previews.length - 1));
                      const curPage = previews[safeIdx] ?? null;
                      const ruleHits = Object.entries(bundle?.ruleCounts ?? {}).filter(([, v]) => v > 0);
                      return (
                        <div className="v-doc-bundle">
                          <div className="v-doc-bundle-bar">
                            {editions.length > 1 ? (
                              <div className="v-segmented" role="group" aria-label="切换讲义版本">
                                {editions.map((ed) => (
                                  <button
                                    key={ed.id}
                                    type="button"
                                    className="v-segmented-item"
                                    style={{ padding: "3px 10px", fontSize: 11.5 }}
                                    data-active={curEd?.id === ed.id ? "true" : "false"}
                                    onClick={() => {
                                      setBundleEditionId(ed.id);
                                      setBundlePageIdx(0);
                                    }}
                                  >
                                    {ed.label} ({ed.pageCount})
                                  </button>
                                ))}
                              </div>
                            ) : curEd ? (
                              <span className="v-doc-edition-pill">{curEd.label}</span>
                            ) : null}

                            {bundle?.studentLeakFree ? (
                              <span className="v-doc-safe-badge">学生版零答案泄露</span>
                            ) : null}
                          </div>

                          {curEd && onFileAction ? (
                            <div className="v-doc-actions-row">
                              {curEd.pdfPath ? (
                                <button
                                  type="button"
                                  className="v-ghost-btn v-doc-open-btn"
                                  onClick={() => void onFileAction(curEd.pdfPath!, "open")}
                                >
                                  <ExternalOpenIcon size={12} />
                                  <span>打开 PDF</span>
                                </button>
                              ) : null}
                              {curEd.docxPath ? (
                                <button
                                  type="button"
                                  className="v-ghost-btn v-doc-open-btn"
                                  onClick={() => void onFileAction(curEd.docxPath!, "open")}
                                >
                                  <FileTextIcon size={12} />
                                  <span>打开 DOCX</span>
                                </button>
                              ) : null}
                              {curEd.xlsxPath ? (
                                <button
                                  type="button"
                                  className="v-ghost-btn v-doc-open-btn"
                                  onClick={() => void onFileAction(curEd.xlsxPath!, "open")}
                                >
                                  <ExternalOpenIcon size={12} />
                                  <span>打开表格</span>
                                </button>
                              ) : null}
                              {(curEd.pdfPath || curEd.docxPath || curEd.xlsxPath) ? (
                                <button
                                  type="button"
                                  className="v-ghost-btn v-doc-open-btn"
                                  onClick={() =>
                                    void onFileAction(
                                      (curEd.pdfPath || curEd.docxPath || curEd.xlsxPath)!,
                                      "reveal",
                                    )
                                  }
                                >
                                  <FolderOpenIcon size={12} />
                                  <span>访达定位</span>
                                </button>
                              ) : null}
                            </div>
                          ) : null}

                          {previews.length > 0 && curPage ? (
                            <>
                              <div className="v-doc-pager v-tabular">
                                <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                                  <button
                                    type="button"
                                    className="v-ghost-btn v-icon-btn"
                                    style={{ width: 24, height: 24 }}
                                    disabled={safeIdx <= 0}
                                    onClick={() => setBundlePageIdx((p) => Math.max(0, p - 1))}
                                  >
                                    <ChevronLeftIcon size={12} />
                                  </button>
                                  <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                                    第 {curPage.page} / {curEd?.pageCount ?? previews.length} 页
                                  </span>
                                  <button
                                    type="button"
                                    className="v-ghost-btn v-icon-btn"
                                    style={{ width: 24, height: 24 }}
                                    disabled={safeIdx >= previews.length - 1}
                                    onClick={() => setBundlePageIdx((p) => Math.min(previews.length - 1, p + 1))}
                                  >
                                    <ChevronRightIcon size={12} />
                                  </button>
                                </div>
                                {curPage.footerNote ? (
                                  <span className="v-doc-footer-map">{curPage.footerNote}</span>
                                ) : null}
                              </div>
                              <div className="v-doc-page-frame">
                                <img
                                  src={curPage.dataUrl}
                                  alt={`${curEd?.label ?? ""} 第 ${curPage.page} 页`}
                                  className="v-doc-page-img"
                                />
                              </div>
                            </>
                          ) : bundle?.tableMarkdown ? (
                            <div
                              className="v-prose v-workbench-prose"
                              dangerouslySetInnerHTML={{ __html: previewRenderedHtml }}
                            />
                          ) : (
                            <div
                              className="v-prose v-workbench-prose"
                              dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(activePreview.content) }}
                            />
                          )}

                          {ruleHits.length > 0 || (bundle?.warnings?.length ?? 0) > 0 ? (
                            <div className="v-doc-rules-summary">
                              {ruleHits.length > 0 ? (
                                <div className="v-doc-rule-chips">
                                  {ruleHits.map(([k, v]) => (
                                    <span key={k} className="v-mcp-tool-pill">
                                      {TYPOGRAPHY_RULE_LABELS[k] || k}: {v}
                                    </span>
                                  ))}
                                </div>
                              ) : null}
                              {bundle?.warnings?.map((w, i) => (
                                <div key={i} className="v-doc-warn-line">
                                  {w}
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      );
                    })()
                  ) : activePreview.kind === "ocr-repair" ? (
                    (() => {
                      const ocr = activePreview.meta?.ocrRepair;
                      const ruleEntries = Object.entries(ocr?.ruleCounts ?? {}).filter(([, v]) => v > 0);
                      return (
                        <div className="v-ocr-studio">
                          <div className="v-ocr-status-row">
                            <span className="v-doc-safe-badge" data-online={ocr?.serviceOnline ? "true" : "false"}>
                              {ocr?.serviceOnline
                                ? `18765 在线 (${ocr.serviceModel || "PaddleOCR-VL"})`
                                : "离线规则引擎"}
                            </span>
                            <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                              {onNormalizeOcr ? (
                                <button
                                  type="button"
                                  className="v-ghost-btn v-doc-open-btn"
                                  disabled={repairBusy}
                                  onClick={async () => {
                                    setRepairBusy(true);
                                    setRepairNotice(null);
                                    try {
                                      const res = await onNormalizeOcr(repairDraft, "text");
                                      setRepairDraft(res.text);
                                      setRepairNotice({
                                        text: `已按 ${res.source === "shuyanqiao" ? "18765 服务" : "内置规则"}规整完成`,
                                      });
                                    } catch (err) {
                                      setRepairNotice({
                                        text: err instanceof Error ? err.message : "规整失败",
                                        isError: true,
                                      });
                                    } finally {
                                      setRepairBusy(false);
                                    }
                                  }}
                                >
                                  <RefreshIcon size={12} />
                                  <span>规范排版</span>
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="v-ghost-btn v-doc-open-btn"
                                disabled={repairBusy || !ocr?.rawText}
                                onClick={() => {
                                  if (ocr?.rawText) {
                                    setRepairDraft(ocr.rawText);
                                    setRepairNotice({ text: "已还原至 OCR 原始文本" });
                                  }
                                }}
                              >
                                <UndoIcon size={12} />
                                <span>还原原稿</span>
                              </button>
                              {onApplyOcrRepair ? (
                                <button
                                  type="button"
                                  className="v-primary-btn"
                                  style={{ padding: "3px 10px", fontSize: 11.5 }}
                                  disabled={repairBusy || !repairDraft.trim()}
                                  onClick={async () => {
                                    setRepairBusy(true);
                                    setRepairNotice(null);
                                    try {
                                      const res = await onApplyOcrRepair({
                                        artifactId: activePreview.id,
                                        repairedText: repairDraft,
                                        targetWriteback: ocr?.targetWriteback,
                                      });
                                      setRepairNotice({
                                        text: res.writtenTarget
                                          ? `已写回 ${res.writtenTarget}`
                                          : "已保存修复定稿到工作台",
                                      });
                                    } catch (err) {
                                      setRepairNotice({
                                        text: err instanceof Error ? err.message : "写回失败",
                                        isError: true,
                                      });
                                    } finally {
                                      setRepairBusy(false);
                                    }
                                  }}
                                >
                                  {repairBusy ? "保存中…" : ocr?.targetWriteback ? "确认写回" : "保存定稿"}
                                </button>
                              ) : null}
                            </div>
                          </div>

                          {repairNotice ? (
                            <div
                              className="v-doc-warn-line"
                              style={{ color: repairNotice.isError ? "var(--danger)" : "var(--accent)" }}
                            >
                              {repairNotice.text}
                            </div>
                          ) : null}

                          {ocr?.cropImageDataUrl ? (
                            <div className="v-ocr-crop-box">
                              <div className="v-ocr-block-label">原页裁图对照</div>
                              <img src={ocr.cropImageDataUrl} alt="OCR 原页裁图" className="v-ocr-crop-img" />
                            </div>
                          ) : null}

                          {ocr?.rawText ? (
                            <div className="v-ocr-block">
                              <div className="v-ocr-block-label">原始识别文本</div>
                              <pre className="v-ocr-raw v-scroll">{ocr.rawText}</pre>
                            </div>
                          ) : null}

                          <div className="v-ocr-block">
                            <div className="v-ocr-block-label">
                              <span>修复后公式文本（可手动微调）</span>
                              {ruleEntries.length > 0 ? (
                                <span style={{ color: "var(--accent)", fontWeight: 500 }}>
                                  命中 {ruleEntries.length} 项规范
                                </span>
                              ) : null}
                            </div>
                            <textarea
                              className="v-textarea v-ocr-editor"
                              value={repairDraft}
                              onChange={(e) => setRepairDraft(e.target.value)}
                            />
                          </div>

                          <div className="v-ocr-block">
                            <div className="v-ocr-block-label">KaTeX 实时效果</div>
                            <div
                              className="v-prose v-workbench-prose v-ocr-preview"
                              dangerouslySetInnerHTML={{ __html: previewRenderedHtml }}
                            />
                          </div>
                        </div>
                      );
                    })()
                  ) : activePreview.kind === "svg" ? (
                    <div
                      className="v-workbench-svg-frame"
                      dangerouslySetInnerHTML={{ __html: previewRenderedHtml }}
                    />
                  ) : (
                    <div
                      className="v-prose v-workbench-prose"
                      dangerouslySetInnerHTML={{ __html: previewRenderedHtml }}
                    />
                  )}
                </>
              ) : null}
            </div>
          )
        ) : activeTab === "canvas" ? (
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
        ) : activeTab === "diff" ? (
          <div className="v-workbench-sec">
            {onRefreshGitStatus ? (
              <div className="v-grouped-panel" style={{ padding: "10px 11px", marginBottom: 10 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600 }}>
                    <GitCommitIcon size={13} />
                    <span>Git 工作区改动</span>
                    {gitStatus?.isGitRepo && gitStatus.branch ? (
                      <span className="v-usage-conn-tag">{gitStatus.branch}</span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="v-ghost-btn v-icon-btn"
                    style={{ width: 24, height: 24 }}
                    title="刷新 Git 状态"
                    aria-label="刷新 Git 状态"
                    onClick={() => void onRefreshGitStatus()}
                  >
                    <RefreshIcon size={12} />
                  </button>
                </div>

                {!gitStatus || !gitStatus.isGitRepo ? (
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    当前绑定目录尚未初始化 Git 仓库。
                  </div>
                ) : gitStatus.files.length === 0 ? (
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    工作区干净，暂无未提交的文件改动。
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                    <div className="v-git-file-list v-scroll">
                      {gitStatus.files.map((f) => {
                        const checked = gitSelectedPaths.includes(f.relativePath);
                        const badgeText =
                          f.status === "added"
                            ? "A"
                            : f.status === "deleted"
                              ? "D"
                              : f.status === "renamed"
                                ? "R"
                                : f.status === "untracked"
                                  ? "?"
                                  : "M";
                        return (
                          <div
                            key={f.relativePath}
                            className="v-git-file-row"
                            data-selected={gitSelectedPath === f.relativePath ? "true" : undefined}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              aria-label={`选择提交 ${f.relativePath}`}
                              onChange={(e) => {
                                setGitSelectedPaths((prev) =>
                                  e.target.checked
                                    ? [...prev, f.relativePath]
                                    : prev.filter((p) => p !== f.relativePath),
                                );
                              }}
                            />
                            <span className="v-git-badge" data-status={f.status}>
                              {badgeText}
                            </span>
                            <button
                              type="button"
                              className="v-git-path-btn"
                              title={f.relativePath}
                              onClick={() => void onSelectGitFileDiff?.(f.relativePath)}
                            >
                              {f.relativePath}
                            </button>
                          </div>
                        );
                      })}
                    </div>

                    {gitSelectedPath ? (
                      <div className="v-diff-file">
                        <div className="v-diff-file-head">
                          <span>{gitSelectedPath}</span>
                        </div>
                        <pre className="v-diff-code v-scroll">
                          {gitDiffText?.trim() ? gitDiffText : "（该文件当前无文本行差异，可能是新建未跟踪或二进制文件）"}
                        </pre>
                      </div>
                    ) : null}

                    {onCommitGitChanges ? (
                      <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
                        <input
                          type="text"
                          className="v-input"
                          style={{ flex: 1, fontSize: 12, padding: "5px 8px" }}
                          value={gitCommitMsg}
                          placeholder="输入本地 Git Commit 摘要…"
                          onChange={(e) => setGitCommitMsg(e.target.value)}
                        />
                        <button
                          type="button"
                          className="v-primary-btn"
                          style={{ padding: "5px 10px", fontSize: 12, whiteSpace: "nowrap" }}
                          disabled={gitCommitBusy || !gitCommitMsg.trim()}
                          onClick={async () => {
                            if (!gitCommitMsg.trim()) return;
                            setGitCommitBusy(true);
                            setGitNotice(null);
                            try {
                              const chosen = gitSelectedPaths.length > 0 ? gitSelectedPaths : undefined;
                              const res = await onCommitGitChanges(gitCommitMsg.trim(), chosen);
                              setGitCommitMsg("");
                              setGitSelectedPaths([]);
                              setGitNotice({ text: `已提交 ${res.commitHash.slice(0, 7)}: ${res.summary}` });
                            } catch (err) {
                              setGitNotice({
                                text: err instanceof Error ? err.message : String(err),
                                isError: true,
                              });
                            } finally {
                              setGitCommitBusy(false);
                            }
                          }}
                        >
                          {gitCommitBusy
                            ? "提交中…"
                            : gitSelectedPaths.length > 0
                              ? `提交 (${gitSelectedPaths.length})`
                              : "提交全部"}
                        </button>
                      </div>
                    ) : null}

                    {gitNotice ? (
                      <div
                        style={{
                          fontSize: 11.5,
                          color: gitNotice.isError ? "var(--danger)" : "var(--success)",
                        }}
                      >
                        {gitNotice.text}
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            ) : null}

            {sandboxInfo?.active ? (
              <div className="v-grouped-panel" style={{ padding: "8px 10px", marginBottom: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, fontWeight: 500, marginBottom: 6 }}>
                  <span>安全副本沙盒改动</span>
                  <span className="v-tabular" style={{ color: "var(--text-muted)" }}>
                    {sandboxInfo.changedFiles.length} 项
                  </span>
                </div>
                {sandboxInfo.changedFiles.length === 0 ? (
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>副本中尚无文件修改</div>
                ) : (
                  sandboxInfo.changedFiles.map((f) => (
                    <div key={f.relativePath} className="v-sandbox-file-row">
                      <span className="v-diff-action" data-action={f.status === "added" ? "created" : f.status}>
                        {f.status === "added" ? "新增" : f.status === "deleted" ? "删除" : "修改"}
                      </span>
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {f.relativePath}
                      </span>
                    </div>
                  ))
                )}
              </div>
            ) : null}

            {checkpoints.length === 0 ? (
              <div className="v-workbench-empty">
                <DiffSplitIcon size={20} />
                <div className="v-workbench-empty-title">暂无文件检查点</div>
                <div className="v-workbench-empty-sub">
                  智能体在绑定目录内创建或编辑文件时，会自动记录可审阅与撤回的改动快照。
                </div>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {checkpoints.map((cp) => {
                  const totalAdd = cp.files.reduce((s, f) => s + f.addedLines, 0);
                  const totalDel = cp.files.reduce((s, f) => s + f.removedLines, 0);
                  const isActiveDiff = diffDetail?.checkpoint.id === cp.id;
                  return (
                    <div key={cp.id} className="v-grouped-panel" style={{ padding: "8px 10px" }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <button
                          type="button"
                          className="v-ghost-btn"
                          style={{ padding: "2px 6px", fontSize: 12.5, fontWeight: 500, flex: 1, justifyContent: "flex-start" }}
                          onClick={() => void onPreviewCheckpoint(cp.id)}
                        >
                          <HistoryUndoIcon size={12} />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {cp.label}
                          </span>
                        </button>
                        <span className="v-tabular" style={{ fontSize: 11.5 }}>
                          <span style={{ color: "var(--success)" }}>+{totalAdd}</span>{" "}
                          <span style={{ color: "var(--danger)" }}>-{totalDel}</span>
                        </span>
                        {cp.reverted ? (
                          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>已撤回</span>
                        ) : (
                          <button
                            type="button"
                            className="v-ghost-btn"
                            style={{
                              padding: "2px 7px",
                              fontSize: 11.5,
                              color: confirmRestoreCpId === cp.id ? "var(--danger)" : "var(--accent)",
                            }}
                            disabled={isRunning}
                            onClick={async () => {
                              if (confirmRestoreCpId !== cp.id) {
                                setConfirmRestoreCpId(cp.id);
                                return;
                              }
                              setConfirmRestoreCpId(null);
                              await onRestoreCheckpoint(cp.id);
                            }}
                          >
                            {confirmRestoreCpId === cp.id ? "确认恢复" : "撤回"}
                          </button>
                        )}
                      </div>

                      {isActiveDiff && diffDetail ? (
                        <div className="v-workbench-diff-list">
                          {diffDetail.diffs.map((d) => (
                            <div key={d.relativePath} className="v-diff-file" style={{ marginTop: 8 }}>
                              <div className="v-diff-file-head">
                                <span>{d.relativePath}</span>
                                <span className="v-tabular">
                                  <span style={{ color: "var(--success)" }}>+{d.addedLines}</span>{" "}
                                  <span style={{ color: "var(--danger)" }}>-{d.removedLines}</span>
                                </span>
                              </div>
                              <pre className="v-diff-code v-scroll">
                                {d.afterText ? d.afterText.slice(0, 2000) : d.beforeText.slice(0, 2000)}
                              </pre>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : activeTab === "plan" ? (
          <div className="v-workbench-sec">
            {planArtifacts.length === 0 && planHandoffs.length === 0 ? (
              <div className="v-workbench-empty">
                <CompassPlanIcon size={20} />
                <div className="v-workbench-empty-title">暂无执行计划单</div>
                <div className="v-workbench-empty-sub">
                  开启「规划模式」（左下角 + 菜单或 /plan）后，方案将固定在此处供你审阅并一键批准执行。
                </div>
              </div>
            ) : (
              <>
                {planArtifacts.length > 1 ? (
                  <div className="v-workbench-chip-row v-scroll">
                    {planArtifacts.map((art) => (
                      <button
                        key={art.id}
                        type="button"
                        className="v-ghost-btn v-workbench-chip"
                        data-active={activePlan?.id === art.id ? "true" : "false"}
                        onClick={() => onSelectArtifact(art.id)}
                      >
                        {art.title}
                      </button>
                    ))}
                  </div>
                ) : null}

                {activePlan ? (
                  <div className="v-workbench-plan-card">
                    <div className="v-workbench-toolbar">
                      <div className="v-workbench-art-title">{activePlan.title}</div>
                      <span
                        className="v-plan-status-badge"
                        data-status={activePlan.meta?.approvalStatus ?? "draft"}
                      >
                        {PLAN_APPROVAL_LABELS[activePlan.meta?.approvalStatus ?? "draft"] ?? "规划方案"}
                      </span>
                    </div>

                    <div
                      className="v-prose v-workbench-prose"
                      dangerouslySetInnerHTML={{ __html: activePlanHtml }}
                    />

                    {(activePlan.meta?.approvalStatus === "awaiting_approval" ||
                      activePlan.meta?.approvalStatus === "draft") ? (
                      <div className="v-plan-approve-bar">
                        <input
                          type="text"
                          className="v-question-custom-input"
                          value={planNote}
                          placeholder="附带调整意见或直接批准执行（可选）"
                          onChange={(e) => setPlanNote(e.target.value)}
                        />
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8 }}>
                          <button
                            type="button"
                            className="v-ghost-btn"
                            style={{ padding: "5px 10px", fontSize: 12 }}
                            onClick={() => onQuotePlanToComposer(`针对方案「${activePlan.title}」修改：`)}
                          >
                            <QuoteAskIcon size={12} />
                            <span>引用调整</span>
                          </button>
                          <button
                            type="button"
                            className="v-primary-btn"
                            style={{ padding: "5px 14px", fontSize: 12.5 }}
                            disabled={isRunning || approvingPlan}
                            onClick={async () => {
                              setApprovingPlan(true);
                              try {
                                await onApprovePlan(activePlan.id, planNote);
                                setPlanNote("");
                              } finally {
                                setApprovingPlan(false);
                              }
                            }}
                          >
                            {approvingPlan ? "正在移交执行…" : "批准并开始执行"}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {planHandoffs.length > 0 ? (
                  <div style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ fontSize: 11.5, color: "var(--text-muted)", fontWeight: 500 }}>
                      双模协同交接历史（{planHandoffs.length}）
                    </div>
                    {planHandoffs.map((h) => (
                      <div key={h.index} className="v-grouped-panel" style={{ padding: "8px 10px", fontSize: 12 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 500 }}>
                          <span>
                            {h.plannerModelLabel} → {h.executorModelLabel}
                          </span>
                          <span style={{ color: "var(--text-muted)" }}>
                            {h.status === "completed" ? "已完成" : h.status === "handed_off" ? "已移交" : "规划中"}
                          </span>
                        </div>
                        {h.plan ? (
                          <div style={{ color: "var(--text-secondary)", marginTop: 4, whiteSpace: "pre-wrap" }}>
                            {h.plan}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : (
          <div className="v-workbench-sec">
            <div className="v-workbench-toolbar">
              <div className="v-workbench-art-title">
                <TerminalIcon size={14} />
                <span className="v-workbench-art-title-text">后台托管进程</span>
              </div>
              {onRefreshJobs ? (
                <button
                  type="button"
                  className="v-ghost-btn"
                  style={{ padding: "4px 9px", fontSize: 12 }}
                  onClick={() => void onRefreshJobs()}
                >
                  <RefreshIcon size={12} />
                  <span>刷新</span>
                </button>
              ) : null}
            </div>

            {backgroundJobs.length === 0 ? (
              <div className="v-workbench-empty">
                <TerminalIcon size={24} />
                <div>暂无后台运行中的托管进程</div>
                <div style={{ fontSize: 11.5 }}>
                  当 Agent 通过 `job_start` 启动开发服务器或长时脚本时，此处可实时查看日志尾部与终止进程组
                </div>
              </div>
            ) : (
              <div className="v-jobs-list">
                {[...backgroundJobs]
                  .sort((a, b) => {
                    const aCur = currentSessionId && a.sessionId === currentSessionId ? 0 : 1;
                    const bCur = currentSessionId && b.sessionId === currentSessionId ? 0 : 1;
                    if (aCur !== bCur) return aCur - bCur;
                    return b.startedAt - a.startedAt;
                  })
                  .map((job) => (
                    <div key={job.id} className="v-job-card" data-status={job.status}>
                      <div className="v-job-head">
                        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                          {job.status === "running" ? <AsymmetricInfinityMark size={13} active /> : null}
                          <span className="v-job-cmd" title={job.command}>
                            {job.command}
                          </span>
                        </div>
                        <span className="v-job-status-pill" data-status={job.status}>
                          {job.status === "running"
                            ? "运行中"
                            : job.status === "killed"
                              ? "已终止"
                              : job.status === "failed"
                                ? "异常退出"
                                : "已退出"}
                        </span>
                      </div>
                      <div className="v-job-meta v-tabular">
                        <span>{job.id}</span>
                        {job.pid ? <span>PID {job.pid}</span> : null}
                        <span>
                          {job.totalBytes < 1024
                            ? `${job.totalBytes} B`
                            : `${(job.totalBytes / 1024).toFixed(1)} KB`}
                        </span>
                      </div>
                      <pre className="v-job-output v-scroll">{job.outputTail || "（尚无标准输出）"}</pre>
                      {job.status === "running" && onKillJob ? (
                        <div style={{ display: "flex", justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            className="v-ghost-btn"
                            style={{ padding: "4px 10px", fontSize: 12, color: "var(--danger)" }}
                            onClick={() => void onKillJob(job.id)}
                          >
                            终止进程组
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
};
