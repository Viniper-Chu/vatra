import React, { useEffect, useMemo, useState } from "react";
import { safeJsonParseObj } from "../../shared/path-utils";
import type {
  ArtifactKind,
  BackgroundJobItem,
  ChatMessage,
  CheckpointDetail,
  GitWorkspaceStatus,
  OcrRepairTargetWriteback,
  PlanHandoffRecord,
  SandboxStatusDetail,
  SessionGoalState,
  TaskStepItem,
  WorkbenchArtifact,
  WorkbenchArtifactMeta,
  WorkbenchTab,
  WorkspaceCheckpoint,
} from "../../shared/protocol";
import { renderMarkdownHtml, sanitizeSvgHtml } from "../lib/markdown";
import {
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
  MathCurveIcon,
  RefreshIcon,
  TerminalIcon,
  TrashDeleteIcon,
  UndoIcon,
} from "./Icons";
import { openContextMenu, type ContextMenuItem } from "./ContextMenu";
import { HoverScrollLabel } from "./HoverScrollLabel";
import { WorkbenchCanvasPane } from "./workbench/WorkbenchCanvasPane";
import { WorkbenchDiffPane, WorkbenchJobsPane } from "./workbench/WorkbenchDiffAndJobsPanes";
import { WorkbenchProgressPane } from "./workbench/WorkbenchProgressPane";
import { errorMessage } from "../../shared/errors";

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
  progressOpen?: boolean;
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
  taskSteps?: TaskStepItem[];
  messages?: ChatMessage[];
  goalState?: SessionGoalState | null;
  workspaceDir?: string | null;
  backgroundJobs?: BackgroundJobItem[];
  currentSessionId?: string | null;
  onResizeWidth: (nextWidth: number) => void;
  onChangeTab: (tab: WorkbenchTab) => void;
  onSelectArtifact: (id: string | null) => void;
  onClose: () => void;
  onCloseProgress?: () => void;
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
  onFileAction?: (filePath: string, action: "preview" | "open" | "reveal") => Promise<void>;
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

export const WorkbenchPanel: React.FC<WorkbenchPanelProps> = ({
  open,
  progressOpen = false,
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
  taskSteps = [],
  messages = [],
  goalState = null,
  workspaceDir = null,
  backgroundJobs = [],
  currentSessionId = null,
  onResizeWidth,
  onChangeTab,
  onSelectArtifact,
  onClose,
  onCloseProgress,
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
  // 阶段 5：师生双版讲义预览翻页 & 数研桥 OCR 对照修复编辑状态
  const [bundleEditionId, setBundleEditionId] = useState<"student" | "teacher" | "single">("student");
  const [bundlePageIdx, setBundlePageIdx] = useState(0);
  const [repairDraft, setRepairDraft] = useState("");
  const [repairBusy, setRepairBusy] = useState(false);
  const [repairNotice, setRepairNotice] = useState<{ text: string; isError?: boolean } | null>(null);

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

  const checkpointFileCount = useMemo(() => {
    const paths = new Set(checkpoints.flatMap((c) => c.files.map((f) => f.relativePath)));
    for (const m of messages) {
      for (const tc of m.toolCalls ?? []) {
        if (tc.status !== "completed") continue;
        if (tc.name !== "write_file" && tc.name !== "edit_file") continue;
        const args = safeJsonParseObj(tc.argsJson);
        const fp = (tc.filePath || (typeof args.path === "string" ? args.path : "")).trim();
        if (fp) paths.add(fp);
      }
    }
    return paths.size;
  }, [checkpoints, messages]);
  const hasPendingPlan = planArtifacts.some(
    (a) => a.meta?.approvalStatus === "awaiting_approval" || a.meta?.approvalStatus === "draft",
  );
  const hasPlanSection =
    hasPendingPlan || (activeTab === "plan" && (planArtifacts.length > 0 || planHandoffs.length > 0));
  const effectiveTab: WorkbenchTab =
    activeTab === "plan" && !hasPlanSection ? "diff" : activeTab;

  useEffect(() => {
    if (open && activeTab === "plan" && !hasPlanSection) {
      onChangeTab("diff");
    }
  }, [open, activeTab, hasPlanSection, onChangeTab]);

  if (!open && !progressOpen) return null;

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

  const isFloatingProgress = Boolean(progressOpen && !open);
  const diffBadgeCount = gitStatus?.isGitRepo ? gitStatus.files.length : checkpointFileCount;
  const runningJobsCount = backgroundJobs.filter((j) => j.status === "running").length;

  const progressPaneEl = (
    <WorkbenchProgressPane
      floatingProgress={isFloatingProgress}
      isRunning={isRunning}
      messages={messages}
      checkpoints={checkpoints}
      artifacts={artifacts}
      goalState={goalState}
      planArtifacts={planArtifacts}
      activePlan={activePlan}
      planHandoffs={planHandoffs}
      taskSteps={taskSteps}
      workspaceDir={workspaceDir}
      onCloseFloating={onCloseProgress}
      onJumpTab={onChangeTab}
      onRevealWorkspace={
        workspaceDir && onFileAction ? () => void onFileAction(workspaceDir, "reveal") : undefined
      }
      onPreviewFile={onFileAction ? (fp) => void onFileAction(fp, "preview") : undefined}
      onSelectArtifact={onSelectArtifact}
      onApprovePlan={onApprovePlan}
      onQuotePlanToComposer={onQuotePlanToComposer}
    />
  );

  return (
    <aside
      className={isFloatingProgress ? "v-workbench" : "v-workbench v-codex-wb"}
      data-floating-progress={isFloatingProgress ? "true" : "false"}
      style={isFloatingProgress ? undefined : { width }}
      aria-label={isFloatingProgress ? "进度" : "辅助工作台"}
    >
      {!isFloatingProgress ? (
        <>
          <div className="v-workbench-resizer" onMouseDown={startResize} aria-hidden="true" />

          <div className="v-workbench-head v-codex-wb-head">
            <div className="v-codex-wb-tabs" role="tablist" aria-label="工作台视图">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === "diff"}
                className="v-codex-wb-tab"
                data-active={effectiveTab === "diff" ? "true" : "false"}
                onClick={() => onChangeTab("diff")}
              >
                <DiffSplitIcon size={13} />
                <span>改动</span>
                {diffBadgeCount > 0 ? (
                  <span className="v-codex-tab-badge v-tabular">{diffBadgeCount}</span>
                ) : null}
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === "preview"}
                className="v-codex-wb-tab"
                data-active={effectiveTab === "preview" ? "true" : "false"}
                onClick={() => onChangeTab("preview")}
              >
                <FileTextIcon size={13} />
                <span>预览</span>
                {previewArtifacts.length > 0 ? (
                  <span className="v-codex-tab-badge v-tabular">{previewArtifacts.length}</span>
                ) : null}
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === "canvas"}
                className="v-codex-wb-tab"
                data-active={effectiveTab === "canvas" ? "true" : "false"}
                onClick={() => onChangeTab("canvas")}
              >
                <MathCurveIcon size={13} />
                <span>画板</span>
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === "jobs"}
                className="v-codex-wb-tab"
                data-active={effectiveTab === "jobs" ? "true" : "false"}
                onClick={() => onChangeTab("jobs")}
              >
                <TerminalIcon size={13} />
                <span>进程</span>
                {runningJobsCount > 0 ? (
                  <>
                    <span className="v-codex-live-dot" aria-hidden="true" />
                    <span className="v-codex-tab-badge v-tabular">{runningJobsCount}</span>
                  </>
                ) : null}
              </button>

              {hasPlanSection ? (
                <button
                  type="button"
                  role="tab"
                  aria-selected={effectiveTab === "plan"}
                  className="v-codex-wb-tab"
                  data-active={effectiveTab === "plan" ? "true" : "false"}
                  onClick={() => onChangeTab("plan")}
                >
                  <CompassPlanIcon size={13} />
                  <span>方案</span>
                </button>
              ) : null}
            </div>

            <button
              type="button"
              className="v-ghost-btn v-icon-btn v-codex-icon-sm"
              data-tip="收起辅助工作台"
              data-kbd="⌘B"
              aria-label="关闭工作台"
              onClick={onClose}
            >
              <CloseIcon size={13} />
            </button>
          </div>
        </>
      ) : null}

      <div className="v-workbench-body v-scroll">
        {isFloatingProgress ? (
          progressPaneEl
        ) : effectiveTab === "preview" ? (
          previewArtifacts.length === 0 ? (
            <div className="v-codex-empty">
              <FileTextIcon size={20} />
              <div className="v-codex-empty-title">暂无预览产物</div>
              <div className="v-codex-empty-sub">
                助手输出 LaTeX、Markdown、SVG、讲义或代码块后，可点击预览并在此保留渲染视图。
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
                <div className="v-codex-art-strip v-scroll">
                  {previewArtifacts.map((art) => (
                    <button
                      key={art.id}
                      type="button"
                      className="v-codex-art-tab"
                      title={art.title}
                      data-active={activePreview?.id === art.id ? "true" : "false"}
                      onClick={() => onSelectArtifact(art.id)}
                      onContextMenu={(e) => openArtifactContextMenu(e, art)}
                    >
                      <HoverScrollLabel text={art.title} />
                    </button>
                  ))}
                </div>
              ) : null}

              {activePreview ? (
                <>
                  <div className="v-codex-pane-bar">
                    <div className="v-codex-pane-title" title={activePreview.title}>
                      <HoverScrollLabel className="v-workbench-art-title-text" text={activePreview.title} />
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
                                ) : curEd?.label ? (
                                  <span
                                    className="v-doc-footer-map"
                                    style={{ color: "var(--text-muted)", fontWeight: 450 }}
                                  >
                                    {curEd.label}
                                  </span>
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
                                        text: errorMessage(err, "规整失败"),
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
                                        text: errorMessage(err, "写回失败"),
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
        ) : effectiveTab === "canvas" ? (
          <WorkbenchCanvasPane
            open={open}
            active={effectiveTab === "canvas"}
            hasSession={hasSession}
            isRunning={isRunning}
            canvasArtifacts={canvasArtifacts}
            activeCanvasArtifact={activeCanvasArtifact}
            onSelectArtifact={onSelectArtifact}
            onSaveArtifact={onSaveArtifact}
          />
        ) : effectiveTab === "diff" ? (
          <WorkbenchDiffPane
            isRunning={isRunning}
            messages={messages}
            checkpoints={checkpoints}
            diffDetail={diffDetail}
            sandboxInfo={sandboxInfo}
            workspaceDir={workspaceDir}
            gitStatus={gitStatus}
            gitDiffText={gitDiffText}
            gitSelectedPath={gitSelectedPath}
            onRefreshGitStatus={onRefreshGitStatus}
            onSelectGitFileDiff={onSelectGitFileDiff}
            onCommitGitChanges={onCommitGitChanges}
            onPreviewCheckpoint={onPreviewCheckpoint}
            onRestoreCheckpoint={onRestoreCheckpoint}
            onFileAction={onFileAction}
          />
        ) : effectiveTab === "plan" ? (
          progressPaneEl
        ) : (
          <WorkbenchJobsPane
            backgroundJobs={backgroundJobs}
            currentSessionId={currentSessionId}
            onRefreshJobs={onRefreshJobs}
            onKillJob={onKillJob}
          />
        )}
      </div>
    </aside>
  );
};
