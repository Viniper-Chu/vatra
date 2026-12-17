import {
  baseFileName,
  HIDDEN_ORCHESTRATION_TOOLS,
  RAW_ACTION_TARGETS,
  safeJsonParseObj,
  shortenDisplayPath,
} from "./path-utils";
import type { AgentStepRecord, ChatMessage, ToolCallRecord } from "./protocol";

const FILE_MUTATE_TOOLS = new Set(["write_file", "edit_file"]);
const SHELL_ROLLUP_TOOLS = new Set(["run_command", "job_start", "job_list", "job_output", "job_kill"]);
const SESSION_ROLLUP_TOOLS = new Set([
  "list_sessions",
  "read_session",
  "configure_session",
  "create_session",
  "send_session_message",
]);

export interface StreamSplitResult {
  interleavedSteps: Array<{
    stepIndex: number;
    narration?: string;
    planAt?: number;
    toolCalls: ToolCallRecord[];
  }>;
  trailingToolCalls: ToolCallRecord[];
  concludingMarkdown: string;
  hasProcessContent: boolean;
}

function mapToolRecordFromStep(
  stc: AgentStepRecord["toolCalls"][number],
  toolById: Map<string, ToolCallRecord>,
  message: ChatMessage,
  coveredToolIds: Set<string>,
): ToolCallRecord {
  const full = toolById.get(stc.id);
  if (full) {
    coveredToolIds.add(full.id);
    return full;
  }
  coveredToolIds.add(stc.id);
  const parsedArgs = safeJsonParseObj(stc.argsJson);
  const target = String(parsedArgs.path ?? parsedArgs.command ?? parsedArgs.query ?? "");
  return {
    id: stc.id,
    name: stc.name as ToolCallRecord["name"],
    argsJson: stc.argsJson,
    title: stc.name,
    target,
    ...(typeof parsedArgs.path === "string" ? { filePath: parsedArgs.path } : {}),
    riskLevel:
      stc.name === "run_command" ? "command" : FILE_MUTATE_TOOLS.has(stc.name) ? "write" : "read",
    status: stc.isError ? "error" : "completed",
    output: stc.output,
    isError: stc.isError,
    startedAt: message.createdAt,
    endedAt: message.updatedAt,
  };
}

/**
 * 剥离代码块围栏之外的流式 XML 工具调用标记，防止模型原生工具调用碎片段闪烁或泄漏进聊天画布。
 */
export function stripStreamingToolCallMarkup(text: string): string {
  if (!text || (!text.includes("<tool_call") && !text.includes("<function="))) {
    return text;
  }
  const fenceParts = text.split(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$))/gu);
  let changed = false;
  const cleanedParts = fenceParts.map((part, idx) => {
    if (idx % 2 === 1) return part;
    const next = part
      .replace(/<tool_call\b[^>]*>[\s\S]*?(?:<\/tool_call>|$)/giu, "")
      .replace(/<\/tool_call>/giu, "")
      .replace(/<function=[A-Za-z0-9_.-]+>[\s\S]*?(?:<\/function>|$)/giu, "");
    if (next !== part) changed = true;
    return next;
  });
  if (!changed) return text;
  return cleanedParts.join("").replace(/\n{3,}/gu, "\n\n").trim();
}

/**
 * 格式化任务结束的相对时间：compact 用于左侧会话栏，footer 用于对话最下方。
 */
export function formatRelativeCompletedAgo(
  completedAt: number,
  nowTs = Date.now(),
  style: "compact" | "footer" = "compact",
  status: "completed" | "stopped" = "completed",
): string {
  const diffMs = Math.max(0, nowTs - completedAt);
  const mins = Math.floor(diffMs / 60_000);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (style === "compact") {
    if (mins < 1) return "刚刚";
    if (mins < 60) return `${mins}分钟前`;
    if (hours < 24) return `${hours}小时前`;
    if (days < 30) return `${days}天前`;
    return `${Math.floor(days / 30)}个月前`;
  }
  const verb = status === "stopped" ? "停止" : "完成";
  if (mins < 1) return `刚刚${verb}`;
  if (mins < 60) return `${mins} 分钟前${verb}`;
  if (hours < 24) return `${hours} 小时前${verb}`;
  if (days < 30) return `${days} 天前${verb}`;
  return `${Math.floor(days / 30)} 个月前${verb}`;
}

function advanceNarrationCursor(content: string, consumed: number, snippet: string): number | null {
  const needle = stripStreamingToolCallMarkup(snippet).trim();
  if (!needle) return null;
  const idx = content.indexOf(needle, consumed);
  if (idx !== -1 && idx - consumed <= 2400) {
    return idx + needle.length;
  }
  if (needle.length >= 24) {
    const head = needle.slice(0, 24);
    const tail = needle.slice(-16);
    const hIdx = content.indexOf(head, consumed);
    if (hIdx !== -1 && hIdx - consumed <= 2400) {
      const tIdx = content.indexOf(tail, hIdx);
      if (tIdx !== -1 && tIdx - hIdx <= needle.length + 120) {
        return tIdx + tail.length;
      }
      return hIdx + Math.min(needle.length, content.length - hIdx);
    }
  }
  const compactTail = needle.replace(/\s+/gu, " ").trim().slice(-20).trim();
  if (compactTail.replace(/\s+/gu, "").length >= 4) {
    const escaped = compactTail
      .split("")
      .map((ch) => {
        if (ch === " ") return "\\s*";
        const lit = ch.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
        return /[，。；：！？、,.:;!?]/u.test(ch) ? `${lit}\\s*` : lit;
      })
      .join("");
    const windowEnd = Math.min(content.length, consumed + Math.max(2400, needle.length + 400));
    const windowSlice = content.slice(consumed, windowEnd);
    const m = new RegExp(escaped, "u").exec(windowSlice);
    if (m) {
      return consumed + m.index + m[0].length;
    }
  }
  return null;
}

/**
 * 将助手消息精确拆分为「过程步骤/工具调用」与「最终输出结果」两部分，确保超长链路不串味。
 */
export function splitMessageForInterleaving(message: ChatMessage): StreamSplitResult {
  const toolCalls = message.toolCalls ?? [];
  const toolById = new Map(toolCalls.map((t) => [t.id, t]));
  const rawSteps: AgentStepRecord[] = message.agentSteps ?? [];
  const visibleToolCalls = toolCalls.filter((tc) => !tc.subagentId && !HIDDEN_ORCHESTRATION_TOOLS.has(tc.name));
  const hasThinking =
    message.thinkingSegments.length > 0 ||
    Boolean(message.reasoningRaw?.trim()) ||
    rawSteps.some((s) => Boolean(s.reasoning?.trim()));
  const hasAuxiliaryBlocks =
    (message.taskSteps?.length ?? 0) > 0 ||
    (message.planHandoffs?.length ?? 0) > 0 ||
    (message.subagentRuns?.length ?? 0) > 0;

  if (rawSteps.length === 0) {
    if (message.status === "streaming" && visibleToolCalls.length > 0) {
      const liveNar = stripStreamingToolCallMarkup(message.content.trim());
      return {
        interleavedSteps: [
          {
            stepIndex: 0,
            ...(liveNar ? { narration: liveNar } : {}),
            toolCalls: visibleToolCalls,
          },
        ],
        trailingToolCalls: [],
        concludingMarkdown: "",
        hasProcessContent: true,
      };
    }
    return {
      interleavedSteps: [],
      trailingToolCalls: visibleToolCalls,
      concludingMarkdown: stripStreamingToolCallMarkup(message.content),
      hasProcessContent: hasThinking || visibleToolCalls.length > 0 || hasAuxiliaryBlocks,
    };
  }

  let lastToolStepIdx = -1;
  for (let i = 0; i < rawSteps.length; i++) {
    if (rawSteps[i]!.toolCalls.length > 0) {
      lastToolStepIdx = i;
    }
  }

  if (lastToolStepIdx < 0) {
    return {
      interleavedSteps: [],
      trailingToolCalls: visibleToolCalls,
      concludingMarkdown: stripStreamingToolCallMarkup(message.content),
      hasProcessContent: hasThinking || visibleToolCalls.length > 0 || hasAuxiliaryBlocks,
    };
  }

  const intermediateSteps = rawSteps.slice(0, lastToolStepIdx + 1);
  let consumed = 0;
  const coveredToolIds = new Set<string>();
  let placedPlan = false;
  const interleavedSteps = intermediateSteps.map((st) => {
    const rawNar = stripStreamingToolCallMarkup(st.content ?? "");
    if (rawNar) {
      const nextPos = advanceNarrationCursor(message.content, consumed, rawNar);
      if (nextPos !== null) {
        consumed = nextPos;
      }
    }
    const planIndex = placedPlan ? -1 : st.toolCalls.findIndex(c => c.name === "update_steps" && !c.isError);
    if (planIndex >= 0) placedPlan = true;
    const mappedTools = st.toolCalls
      .filter((stc) => !HIDDEN_ORCHESTRATION_TOOLS.has(stc.name))
      .map((stc) => mapToolRecordFromStep(stc, toolById, message, coveredToolIds));
    return {
      stepIndex: st.stepIndex,
      ...(planIndex >= 0 ? { planAt: st.toolCalls.slice(0, planIndex).filter(c => !HIDDEN_ORCHESTRATION_TOOLS.has(c.name)).length } : {}),
      ...(rawNar ? { narration: rawNar } : {}),
      toolCalls: mappedTools,
    };
  });

  const uncoveredVisible = visibleToolCalls.filter((tc) => !coveredToolIds.has(tc.id));
  const tailFromContent =
    consumed > 0 ? message.content.slice(consumed).replace(/^\s+/u, "") : message.content;

  if (uncoveredVisible.length > 0 && message.status === "streaming") {
    const liveNar = stripStreamingToolCallMarkup(tailFromContent.trim());
    interleavedSteps.push({
      stepIndex: lastToolStepIdx + 1,
      ...(liveNar ? { narration: liveNar } : {}),
      toolCalls: uncoveredVisible,
    });
    return {
      interleavedSteps,
      trailingToolCalls: [],
      concludingMarkdown: "",
      hasProcessContent: true,
    };
  }

  const postToolSteps = rawSteps.slice(lastToolStepIdx + 1);
  const postStepsMarkdown = postToolSteps
    .map((s) => stripStreamingToolCallMarkup(s.content ?? ""))
    .filter(Boolean)
    .join("\n\n");

  let concludingMarkdown = stripStreamingToolCallMarkup(tailFromContent);
  if (postStepsMarkdown) {
    concludingMarkdown = postStepsMarkdown;
  } else if (message.status !== "streaming" && postToolSteps.length > 0 && !postStepsMarkdown) {
    concludingMarkdown = "";
  } else if (
    message.status === "streaming" &&
    consumed === 0 &&
    interleavedSteps.some((s) => Boolean(s.narration))
  ) {
    concludingMarkdown = "";
  }

  const hasVisibleInterleaved = interleavedSteps.some(
    (s) => Boolean(s.narration) || s.toolCalls.length > 0,
  );
  return {
    interleavedSteps,
    trailingToolCalls: uncoveredVisible,
    concludingMarkdown,
    hasProcessContent:
      hasThinking || hasVisibleInterleaved || uncoveredVisible.length > 0 || hasAuxiliaryBlocks,
  };
}

export interface ActionRollupSummary {
  text: string;
  added: number;
  removed: number;
  failedCount: number;
  running: boolean;
  kind: "cmd" | "read" | "edit" | "search" | "session" | "mixed";
  primaryFilePath?: string;
}

export function formatClaudeDuration(ms: number): string {
  const totalSec = Math.max(1, Math.round(Math.max(0, ms) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    const minPart = mins > 0 || secs > 0 ? `${mins}分` : "";
    const secPart = secs > 0 ? `${secs}秒` : "";
    return `${hours}小时${minPart}${secPart}`;
  }
  return secs > 0 ? `${mins}分${secs}秒` : `${mins}分`;
}

export function aggregateDiffStats(toolCalls: ToolCallRecord[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const tc of toolCalls) {
    if (tc.diffStat) {
      added += tc.diffStat.added ?? 0;
      removed += tc.diffStat.removed ?? 0;
    }
  }
  return { added, removed };
}

function summarizeSingleShellAction(
  tc: ToolCallRecord,
  workspaceDir?: string | null,
): string {
  const args = safeJsonParseObj(tc.argsJson);
  const rawCmd = String(args.command ?? tc.target ?? "").trim();
  const running = tc.status === "running";
  const failed = tc.status === "error" || Boolean(tc.isError);
  const verb = running ? "正在运行" : "已运行";

  if (tc.name === "job_start") return `${verb}后台命令`;
  if (tc.name === "job_list") return "已查看后台进程";
  if (tc.name === "job_output") return "已读取后台输出";
  if (tc.name === "job_kill") return "已终止后台进程";

  let label = "1 条命令";
  if (rawCmd) {
    const singleCompact =
      !rawCmd.includes("\n") &&
      !rawCmd.includes(";") &&
      !rawCmd.includes("&&") &&
      !rawCmd.includes("|") &&
      rawCmd.length <= 40;
    const shortened = shortenDisplayPath(rawCmd, workspaceDir);
    if (singleCompact && !shortened.includes("~/") && !shortened.includes("/Users/")) {
      label = shortened;
    } else if (/xelatex|lualatex|pdflatex/iu.test(rawCmd)) {
      label = "LaTeX 编译";
    } else if (/math_knowledge/iu.test(rawCmd)) {
      label = "本地题库检索";
    } else if (/math_handout/iu.test(rawCmd)) {
      label = "讲义排版脚本";
    } else if (/sqlite3/iu.test(rawCmd)) {
      label = "SQLite 查询";
    } else if (/npm\s+test|vitest|pytest|node\s+--test/iu.test(rawCmd)) {
      label = "测试校验";
    } else if (/\bpython3?\b/iu.test(rawCmd)) {
      label = "Python 脚本";
    } else if (/\bgit\s+/iu.test(rawCmd)) {
      label = "Git 检查";
    } else if (/\b(?:rg|grep)\b/iu.test(rawCmd)) {
      label = "文件文本检索";
    } else if (/\b(?:ls|find|stat)\b/iu.test(rawCmd)) {
      label = "目录检索";
    } else if (/\b(?:sed|head|tail|cat)\b/iu.test(rawCmd)) {
      label = "内容查看";
    }
  }
  return `${verb} ${label}${failed && !running ? "（未通过）" : ""}`;
}

function summarizeSingleAction(tc: ToolCallRecord, workspaceDir?: string | null): ActionRollupSummary {
  const args = safeJsonParseObj(tc.argsJson);
  const fp = tc.filePath || (typeof args.path === "string" ? args.path : "");
  const displayName = fp ? baseFileName(fp) : "";
  const { added, removed } = tc.diffStat ?? { added: 0, removed: 0 };
  const running = tc.status === "running";
  const failedCount = tc.status === "error" || tc.isError ? 1 : 0;

  if (SHELL_ROLLUP_TOOLS.has(tc.name)) {
    return {
      text: summarizeSingleShellAction(tc, workspaceDir),
      added,
      removed,
      failedCount,
      running,
      kind: "cmd",
    };
  }
  if (tc.name === "read_file") {
    const verb = running ? "正在读取" : failedCount ? "未读取" : "已读取";
    const rangeTag = tc.lineRange && !failedCount ? ` #${tc.lineRange}` : "";
    return {
      text: `${verb} ${displayName || "文件"}${rangeTag}`,
      added: 0,
      removed: 0,
      failedCount,
      running,
      kind: "read",
      primaryFilePath: fp || undefined,
    };
  }
  if (FILE_MUTATE_TOOLS.has(tc.name) || (tc.name === "code_intelligence" && tc.riskLevel === "write")) {
    const verb = running
      ? "正在更新"
      : tc.fileActionKind === "created"
        ? "已新建"
        : "已更新";
    return {
      text: `${verb} ${displayName || tc.target || "文件"}`,
      added,
      removed,
      failedCount,
      running,
      kind: "edit",
      primaryFilePath: fp || undefined,
    };
  }
  if (tc.name === "search_text" || tc.name === "search_question_bank") {
    const q = tc.searchQuery || (typeof args.query === "string" ? args.query : "");
    return {
      text: `已在${displayName || "工作区"}中检索${q ? `「${q.slice(0, 24)}」` : ""}`,
      added: 0,
      removed: 0,
      failedCount,
      running,
      kind: "search",
      primaryFilePath: fp || undefined,
    };
  }
  if (tc.name === "list_files") {
    return {
      text: `已列出 ${displayName || "工作区目录"}`,
      added: 0,
      removed: 0,
      failedCount,
      running,
      kind: "read",
    };
  }
  if (SESSION_ROLLUP_TOOLS.has(tc.name)) {
    const cleanTarget =
      tc.target && !tc.target.startsWith("sess_")
        ? shortenDisplayPath(tc.target, workspaceDir).slice(0, 28)
        : "";
    const text =
      tc.name === "send_session_message"
        ? `发送消息给 ${cleanTarget || "另外 1 个会话"}`
        : tc.name === "read_session"
          ? `已读取会话 ${cleanTarget || ""}`.trim()
          : `${tc.title}${cleanTarget ? ` ${cleanTarget}` : ""}`;
    return { text, added: 0, removed: 0, failedCount, running, kind: "session" };
  }
  let cleanTarget =
    tc.target && !RAW_ACTION_TARGETS.has(tc.target.trim())
      ? shortenDisplayPath(tc.target, workspaceDir)
      : "";
  if (cleanTarget.length > 36) {
    const base = baseFileName(cleanTarget);
    cleanTarget = base && base.length <= 38 ? base : `${cleanTarget.slice(0, 35)}…`;
  }
  const titleText = shortenDisplayPath(tc.title || tc.name, workspaceDir);
  return {
    text: cleanTarget && !titleText.includes(cleanTarget) ? `${titleText} ${cleanTarget}` : titleText,
    added,
    removed,
    failedCount,
    running,
    kind: "mixed",
    primaryFilePath: fp || undefined,
  };
}

/**
 * 将连续的工具批次提炼为 Claude Code 风格的单行无框聚合摘要，避免长串终端/脚本命令直接铺屏。
 */
export function summarizeClaudeActionBatch(
  items: ToolCallRecord[],
  workspaceDir?: string | null,
): ActionRollupSummary {
  const visible = items.filter((tc) => !HIDDEN_ORCHESTRATION_TOOLS.has(tc.name));
  if (visible.length === 0) {
    return { text: "", added: 0, removed: 0, failedCount: 0, running: false, kind: "mixed" };
  }
  if (visible.length === 1) {
    return summarizeSingleAction(visible[0]!, workspaceDir);
  }

  let cmdCount = 0;
  let readCount = 0;
  let searchCount = 0;
  let listCount = 0;
  let editCount = 0;
  let webCount = 0;
  let sessionCount = 0;
  let otherCount = 0;
  let failedCount = 0;
  let running = false;
  let firstEditFile = "";

  for (const tc of visible) {
    if (tc.status === "running") running = true;
    if (tc.status === "error" || tc.isError) failedCount += 1;
    if (SHELL_ROLLUP_TOOLS.has(tc.name)) {
      cmdCount += 1;
    } else if (FILE_MUTATE_TOOLS.has(tc.name) || (tc.name === "code_intelligence" && tc.riskLevel === "write")) {
      editCount += 1;
      if (!firstEditFile && tc.filePath) firstEditFile = baseFileName(tc.filePath);
    } else if (tc.name === "read_file" || tc.name === "code_intelligence") {
      readCount += 1;
    } else if (tc.name === "search_text" || tc.name === "search_question_bank") {
      searchCount += 1;
    } else if (tc.name === "list_files") {
      listCount += 1;
    } else if (tc.name === "web_search" || tc.name === "web_fetch" || tc.name === "browser_automate") {
      webCount += 1;
    } else if (SESSION_ROLLUP_TOOLS.has(tc.name)) {
      sessionCount += 1;
    } else {
      otherCount += 1;
    }
  }

  const { added, removed } = aggregateDiffStats(visible);
  const total = visible.length;
  let baseText = "";
  let kind: ActionRollupSummary["kind"] = "mixed";

  if (cmdCount === total) {
    kind = "cmd";
    baseText = running ? `正在运行命令（共 ${cmdCount} 条）` : `已运行 ${cmdCount} 条命令`;
  } else if (cmdCount > 0) {
    kind = "mixed";
    const rest = total - cmdCount;
    baseText = `已运行 ${cmdCount} 条命令及 ${rest} 项操作`;
  } else if (editCount === total) {
    kind = "edit";
    baseText =
      editCount === 1 && firstEditFile
        ? `已更新 ${firstEditFile}`
        : `已更新 ${editCount} 个文件`;
  } else if (editCount > 0 && readCount + searchCount + listCount === total - editCount) {
    kind = "edit";
    if (editCount === 1 && firstEditFile && readCount > 0 && searchCount + listCount === 0) {
      baseText = `已更新 ${firstEditFile} 并读取 ${readCount} 个文件`;
    } else {
      baseText = `已更新 ${editCount} 个文件及 ${total - editCount} 项查看`;
    }
  } else if (readCount + searchCount + listCount === total) {
    kind = searchCount > readCount ? "search" : "read";
    const parts: string[] = [];
    if (readCount > 0) parts.push(`读取 ${readCount} 个文件`);
    if (searchCount > 0) parts.push(`检索 ${searchCount} 次`);
    if (listCount > 0) parts.push(`列出 ${listCount} 个目录`);
    baseText = `已${parts.join("、")}`;
  } else if (sessionCount === total) {
    kind = "session";
    baseText = `已处理 ${sessionCount} 项会话协同`;
  } else if (webCount === total) {
    kind = "search";
    baseText = `已执行 ${webCount} 项网页查阅`;
  } else {
    kind = "mixed";
    const lead =
      editCount > 0
        ? `更新 ${editCount} 个文件`
        : readCount > 0
          ? `读取 ${readCount} 个文件`
          : searchCount > 0
            ? `检索 ${searchCount} 次`
            : webCount > 0
              ? `网页查阅 ${webCount} 次`
              : `执行 ${otherCount || total} 项操作`;
    const rest =
      editCount > 0
        ? total - editCount
        : readCount > 0
          ? total - readCount
          : searchCount > 0
            ? total - searchCount
            : webCount > 0
              ? total - webCount
              : 0;
    baseText = rest > 0 ? `已${lead}及 ${rest} 项操作` : `已${lead}`;
  }

  const text = failedCount > 0 ? `${baseText}，${failedCount} 项未通过` : baseText;
  return { text, added, removed, failedCount, running, kind };
}

/** 「思考了 N 秒」——与 Claude 一致的思考时长短语（不足 1 秒按 1 秒计）。 */
export function formatThoughtDuration(ms: number): string {
  const totalSec = Math.max(1, Math.round(Math.max(0, ms) / 1000));
  if (totalSec < 60) return `思考了 ${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `思考了 ${mins} 分 ${secs} 秒` : `思考了 ${mins} 分钟`;
}

/**
 * 整轮动作的一句话总览（用于折叠后的过程抬头），按「读 → 搜 → 改 → 跑 → 网页 → 其他」固定顺序，最多 3 段。
 * 例：「读取 3 个文件，编辑 2 个文件，运行 1 条命令」。
 */
export function summarizeTurnActions(toolCalls: ToolCallRecord[]): string {
  const visible = toolCalls.filter((tc) => !tc.subagentId && !HIDDEN_ORCHESTRATION_TOOLS.has(tc.name));
  if (visible.length === 0) return "";
  const readFiles = new Set<string>();
  let reads = 0;
  let searches = 0;
  let lists = 0;
  const editFiles = new Set<string>();
  let edits = 0;
  let cmds = 0;
  let web = 0;
  let other = 0;
  for (const tc of visible) {
    if (SHELL_ROLLUP_TOOLS.has(tc.name)) cmds += 1;
    else if (FILE_MUTATE_TOOLS.has(tc.name) || (tc.name === "code_intelligence" && tc.riskLevel === "write")) {
      edits += 1;
      if (tc.filePath) editFiles.add(tc.filePath);
    } else if (tc.name === "read_file" || tc.name === "code_intelligence") {
      reads += 1;
      if (tc.filePath) readFiles.add(tc.filePath);
    } else if (tc.name === "search_text" || tc.name === "search_question_bank") searches += 1;
    else if (tc.name === "list_files") lists += 1;
    else if (tc.name === "web_search" || tc.name === "web_fetch" || tc.name === "browser_automate") web += 1;
    else other += 1;
  }
  // 产生副作用的动作（改文件、跑命令）优先，其次才是查看类动作
  const parts: string[] = [];
  const editN = editFiles.size || edits;
  if (editN > 0) parts.push(`编辑 ${editN} 个文件`);
  if (cmds > 0) parts.push(`运行 ${cmds} 条命令`);
  const readN = readFiles.size || reads;
  if (readN > 0) parts.push(`读取 ${readN} 个文件`);
  if (searches + lists > 0) parts.push(`检索 ${searches + lists} 次`);
  if (web > 0) parts.push(`查阅 ${web} 个网页`);
  if (other > 0) parts.push(`执行 ${other} 项操作`);
  if (parts.length <= 3) return parts.join("，");
  return `${parts.slice(0, 3).join("，")} 等`;
}

const PREPARING_TOOL_VERBS: Record<string, string> = {
  write_file: "正在编写文件",
  edit_file: "正在修改文件",
  code_intelligence: "正在准备代码操作",
  run_command: "正在准备命令",
  job_start: "正在准备命令",
  office_document_tool: "正在编写文档",
  web_search: "正在准备检索",
  web_fetch: "正在准备读取网页",
  browser_automate: "正在准备浏览器操作",
  delegate_subagents: "正在分派子任务",
  update_steps: "正在规划步骤",
};

/** 模型正在生成工具参数（尚未执行）时的动词，例如长文件写入时显示「正在编写文件」。 */
export function describePreparingTool(toolName: string): string {
  return PREPARING_TOOL_VERBS[toolName] ?? "正在准备操作";
}

/**
 * 推导流式执行底部的即时状态动词，对应 Claude Code 实时状态栏。
 */
export function deriveLiveStreamingVerb(message: ChatMessage): string {
  const runningTool = [...(message.toolCalls ?? [])]
    .reverse()
    .find((tc) => tc.status === "running" && !HIDDEN_ORCHESTRATION_TOOLS.has(tc.name));
  if (runningTool) {
    if (runningTool.name === "read_file" || runningTool.name === "list_files") return "正在读取";
    if (
      runningTool.name === "search_text" ||
      runningTool.name === "search_question_bank" ||
      runningTool.name === "web_search" ||
      runningTool.name === "web_fetch"
    ) {
      return "正在检索";
    }
    if (
      FILE_MUTATE_TOOLS.has(runningTool.name) ||
      (runningTool.name === "code_intelligence" && runningTool.riskLevel === "write")
    ) {
      return "正在编辑";
    }
    if (SHELL_ROLLUP_TOOLS.has(runningTool.name)) return "正在运行命令";
    if (runningTool.name === "delegate_subagents") return "正在协同调度";
    return "正在执行";
  }
  if (message.preparingTool) return describePreparingTool(message.preparingTool.toolName);
  const activeThinking = message.thinkingSegments.some((s) => !s.endedAt);
  if (activeThinking) return "正在思考";
  if ((message.subagentRuns ?? []).some((r) => r.status === "running" || r.status === "queued")) {
    return "正在协同推进";
  }
  return (message.agentSteps?.length ?? 0) > 0 || (message.toolCalls?.length ?? 0) > 0
    ? "正在推进"
    : "正在生成";
}
