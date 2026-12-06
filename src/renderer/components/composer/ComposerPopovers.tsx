import React from "react";
import type { ReasoningEffort } from "../../../shared/model-presets";
import type {
  ChatAttachment,
  CustomSlashCommandItem,
  QueuedMessage,
  WorkflowMode,
  WorkspaceFileItem,
} from "../../../shared/protocol";
import {
  AsymmetricInfinityMark,
  CheckIcon,
  CloseIcon,
  CompassPlanIcon,
  FileTextIcon,
  FolderIcon,
  GrillChatIcon,
  QuoteAskIcon,
  SteerIcon,
  TargetGoalIcon,
  UndoIcon,
} from "../Icons";

export const SLASH_WORKFLOWS: Array<{
  command: string;
  mode: Exclude<WorkflowMode, "default">;
  title: string;
  description: string;
}> = [
  {
    command: "/plan",
    mode: "plan",
    title: "规划模式 (/plan)",
    description: "只读调研后生成分步方案卡片，经你确认后再开始执行",
  },
  {
    command: "/goal",
    mode: "goal",
    title: "目标模式 (/goal)",
    description: "拆解验收标准并自动多轮核验，直到全部达成目标",
  },
  {
    command: "/grill-me",
    mode: "grill",
    title: "问询模式 (/grill-me)",
    description: "用极简问询卡逐项对齐约束条件与方案取舍",
  },
];

export type SlashCommandItem =
  | {
      command: string;
      kind: "mode";
      mode: Exclude<WorkflowMode, "default">;
      title: string;
      description: string;
    }
  | {
      command: string;
      kind: "action";
      action: "compact" | "memory";
      title: string;
      description: string;
    }
  | {
      command: string;
      kind: "custom";
      customCommand: CustomSlashCommandItem;
      title: string;
      description: string;
    };

export const SLASH_COMMANDS: SlashCommandItem[] = [
  ...SLASH_WORKFLOWS.map((wf) => ({ ...wf, kind: "mode" as const })),
  {
    command: "/compact",
    kind: "action",
    action: "compact",
    title: "压缩上下文 (/compact)",
    description: "把较早对话折叠归纳为精炼摘要，释放窗口容量",
  },
  {
    command: "/memory",
    kind: "action",
    action: "memory",
    title: "分层记忆 (/memory)",
    description: "查看与管理全局/项目长期记忆与 AGENT.md 规则",
  },
];

export const WORKFLOW_BANNER_META: Record<Exclude<WorkflowMode, "default">, { label: string; hint: string }> = {
  plan: { label: "规划模式", hint: "只读探索后于右侧工作台确认再执行" },
  goal: { label: "目标模式", hint: "设定标准并自动复核直至全部达标" },
  grill: { label: "问询模式", hint: "先通过结构化提问澄清边界与偏好" },
};

export const EFFORT_HINTS: Record<ReasoningEffort, string> = {
  off: "直接回答",
  minimal: "极简推演",
  low: "轻量思考",
  medium: "均衡推理",
  high: "深度推演",
  xhigh: "严密推导",
  max: "最大算力",
};


export const SlashCommandPopover: React.FC<{
  filteredSlashCommands: SlashCommandItem[];
  slashIndex: number;
  workflowMode: WorkflowMode;
  applySlashCommand: (cmd: SlashCommandItem) => void;
}> = ({ filteredSlashCommands, slashIndex, workflowMode, applySlashCommand }) => (
<div className="v-popover v-slash-popover" data-origin="bottom-left">
  {filteredSlashCommands.map((cmd, idx) => {
    const isSelected = cmd.kind === "mode" && workflowMode === cmd.mode;
    return (
      <button
        key={cmd.command}
        type="button"
        className="v-popover-item"
        data-active={idx === slashIndex ? "true" : undefined}
        style={{ alignItems: "flex-start", padding: "8px 12px" }}
        onMouseDown={(e) => {
          e.preventDefault();
          applySlashCommand(cmd);
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span style={{ fontWeight: isSelected ? 600 : 500 }}>{cmd.title}</span>
          <span style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
            {cmd.description}
          </span>
        </div>
        {isSelected ? (
          <span style={{ color: "var(--accent)", marginTop: 2 }}>
            <CheckIcon size={14} />
          </span>
        ) : null}
      </button>
    );
  })}
</div>
);

export const WorkspaceMentionPopover: React.FC<{
  mentionHasRoot: boolean;
  mentionFiles: WorkspaceFileItem[];
  mentionIndex: number;
  onCloseMention: () => void;
  onBindDirectoryQuick: () => Promise<void>;
  applyMentionSelection: (relativePath: string) => void;
}> = ({
  mentionHasRoot,
  mentionFiles,
  mentionIndex,
  onCloseMention,
  onBindDirectoryQuick,
  applyMentionSelection,
}) => (
<div className="v-popover v-mention-popover v-scroll" data-origin="bottom-left">
  {!mentionHasRoot ? (
    <button
      type="button"
      className="v-popover-item"
      style={{ color: "var(--accent)" }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        onCloseMention();
        void onBindDirectoryQuick();
      }}
    >
      <span>绑定本地工作目录后可使用 @ 引用文件</span>
      <FolderIcon size={13} />
    </button>
  ) : mentionFiles.length === 0 ? (
    <div style={{ padding: "8px 10px", fontSize: 12, color: "var(--text-muted)" }}>
      工作区内没有匹配的文件
    </div>
  ) : (
    mentionFiles.map((file, idx) => (
      <button
        key={file.relativePath}
        type="button"
        className="v-popover-item v-mention-item"
        data-active={idx === mentionIndex ? "true" : "false"}
        onMouseDown={(e) => {
          e.preventDefault();
          applyMentionSelection(file.relativePath);
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
          <FileTextIcon size={13} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {file.relativePath}
          </span>
        </span>
      </button>
    ))
  )}
</div>
);

export const ComposerAttachmentsStrip: React.FC<{
  attachments: ChatAttachment[];
  attachmentBusy: boolean;
  onRemoveAttachment: (id: string) => void;
}> = ({ attachments, attachmentBusy, onRemoveAttachment }) => (
<div className="v-attach-strip">
  {attachments.map((att) => (
    <div key={att.id} className="v-attach-chip" title={att.name}>
      {att.kind === "image" && att.previewDataUrl ? (
        <img src={att.previewDataUrl} alt={att.name} className="v-attach-thumb" />
      ) : (
        <span className="v-attach-badge v-tabular">
          {att.kind === "pdf" ? "PDF" : att.kind === "docx" ? "DOCX" : "TEXT"}
        </span>
      )}
      <div className="v-attach-meta">
        <span className="v-attach-name">{att.name}</span>
        <span className="v-attach-sub v-tabular">
          {att.pageCount
            ? `${att.pageCount} 页`
            : att.formulaCount
              ? `含 ${att.formulaCount} 式`
              : `${Math.max(1, Math.round(att.sizeBytes / 1024))} KB`}
        </span>
      </div>
      <button
        type="button"
        className="v-ghost-btn v-icon-btn"
        style={{ width: 20, height: 20 }}
        title="移除附件"
        aria-label="移除附件"
        onClick={() => onRemoveAttachment(att.id)}
      >
        <CloseIcon size={11} />
      </button>
    </div>
  ))}
  {attachmentBusy ? (
    <div className="v-attach-chip is-loading">
      <AsymmetricInfinityMark size={13} active />
      <span style={{ fontSize: 12, color: "var(--text-muted)" }}>正在解析附件…</span>
    </div>
  ) : null}
</div>
);

export const ComposerWorkflowBanner: React.FC<{
  workflowMode: Exclude<WorkflowMode, "default">;
  onChangeWorkflowMode: (mode: WorkflowMode) => void;
}> = ({ workflowMode, onChangeWorkflowMode }) => (
<div className="v-workflow-banner" data-mode={workflowMode}>
  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 500, color: "var(--accent)" }}>
    {workflowMode === "plan" ? (
      <CompassPlanIcon size={13} />
    ) : workflowMode === "goal" ? (
      <TargetGoalIcon size={13} />
    ) : (
      <GrillChatIcon size={13} />
    )}
    <span>{WORKFLOW_BANNER_META[workflowMode].label}</span>
  </span>
  <span className="v-workflow-banner-hint">{WORKFLOW_BANNER_META[workflowMode].hint}</span>
  <button
    type="button"
    className="v-ghost-btn v-icon-btn"
    style={{ width: 20, height: 20, marginLeft: "auto" }}
    title="退出当前工作流模式"
    aria-label="退出模式"
    onClick={() => onChangeWorkflowMode("default")}
  >
    <CloseIcon size={11} />
  </button>
</div>
);

export const ComposerQuotedBanner: React.FC<{
  quotedText: string;
  onClearQuotedText: () => void;
}> = ({ quotedText, onClearQuotedText }) => (
<div className="v-quote-banner">
  <span className="v-quote-icon">
    <QuoteAskIcon size={12} />
  </span>
  <span className="v-quote-preview" title={quotedText}>
    {quotedText.replace(/\s+/gu, " ")}
  </span>
  <button
    type="button"
    className="v-ghost-btn v-icon-btn"
    style={{ width: 22, height: 22 }}
    title="取消局部引用"
    aria-label="取消引用"
    onClick={onClearQuotedText}
  >
    <CloseIcon size={12} />
  </button>
</div>
);

export const ComposerQueueStrip: React.FC<{
  queuedMessages: QueuedMessage[];
  onClearQueue: () => Promise<void>;
  onSteer: (overrideText?: string, queueItemId?: string) => Promise<void>;
  onRemoveQueued: (queueItemId: string, restoreToInput: boolean) => Promise<void>;
}> = ({ queuedMessages, onClearQueue, onSteer, onRemoveQueued }) => (
<div className="v-queue-strip">
  <div className="v-queue-head">
    <span className="v-tabular">待发送队列 ({queuedMessages.length})</span>
    <button
      type="button"
      className="v-ghost-btn"
      style={{ padding: "1px 6px", fontSize: 11.5 }}
      onClick={() => void onClearQueue()}
    >
      清空
    </button>
  </div>
  <div className="v-queue-list v-scroll">
    {queuedMessages.map((q, idx) => (
      <div key={q.id} className="v-queue-item">
        <span className="v-queue-idx v-tabular">#{idx + 1}</span>
        <span className="v-queue-text" title={q.content}>
          {q.content}
        </span>
        <div className="v-queue-actions">
          <button
            type="button"
            className="v-ghost-btn v-queue-act-btn"
            title="立即中断当前回答并引导执行 (⌘↵)"
            aria-label="立即引导"
            onClick={() => void onSteer(undefined, q.id)}
          >
            <SteerIcon size={12} />
          </button>
          <button
            type="button"
            className="v-ghost-btn v-queue-act-btn"
            title="撤回至输入框继续编辑"
            aria-label="撤回编辑"
            onClick={() => void onRemoveQueued(q.id, true)}
          >
            <UndoIcon size={12} />
          </button>
          <button
            type="button"
            className="v-ghost-btn v-queue-act-btn"
            title="移除"
            aria-label="移除排队消息"
            onClick={() => void onRemoveQueued(q.id, false)}
          >
            <CloseIcon size={12} />
          </button>
        </div>
      </div>
    ))}
  </div>
</div>
);
