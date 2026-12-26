import { resolve } from "node:path";
import { REASONING_EFFORTS } from "../shared/model-presets";
import { PERMISSION_MODES, type PermissionMode } from "../shared/protocol";
import type { ToolSchemaDef } from "./providers/types";
import { expandHomePath, realpathOfClosestExisting } from "./real-path";
import type { IntArgSpec } from "./tools/int-arg";

export const LIST_SESSIONS_LIMIT_ARG = { def: 25, min: 1, max: 80 } satisfies IntArgSpec;
export const READ_MESSAGES_LIMIT_ARG = { def: 20, min: 1, max: 80 } satisfies IntArgSpec;
export const SESSION_WAIT_TIMEOUT_ARG = { def: 180_000, min: 1000, max: 600_000 } satisfies IntArgSpec;

export const BUILTIN_VATRA_APP_MCP_ID = "builtin-vatra-app";
export const BUILTIN_VATRA_APP_BUILTIN_ID = "vatra-app-tools";
export const MAX_CROSS_SESSION_DEPTH = 3;

const SESSION_MCP_TOOL_NAMES = new Set<string>([
  "list_sessions",
  "read_session",
  "configure_session",
  "create_session",
  "send_session_message",
]);

const CODEX_TOOL_ALIASES: Record<string, string> = {
  list_threads: "list_sessions",
  get_thread: "read_session",
  read_thread: "read_session",
  configure_thread: "configure_session",
  set_thread_speed: "configure_session",
  set_thread_model: "configure_session",
  create_thread: "create_session",
  fork_thread: "create_session",
  handoff_thread: "create_session",
  send_message_to_thread: "send_session_message",
};

export function normalizeSessionMcpToolName(name: string): string {
  const key = name.trim();
  return CODEX_TOOL_ALIASES[key] ?? key;
}

export function isSessionMcpToolName(name: string): boolean {
  return SESSION_MCP_TOOL_NAMES.has(normalizeSessionMcpToolName(name));
}

const LIST_SESSIONS_TOOL_DEF: ToolSchemaDef = {
  name: "list_sessions",
  description:
    "列出 Vatra 当前所有会话及其运行状态、绑定目录、当前模型与思考程度（reasoningEffort），并附带可用模型连接与组合清单，便于跨会话协同或调整配置。",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "按会话标题或 ID 模糊过滤（可选）" },
      projectId: { type: "string", description: "仅筛选指定项目 ID 下的会话（可选）" },
      includeModels: { type: "boolean", description: "是否附带可用模型连接与双模组合清单（默认 true）" },
      limit: { type: "integer", description: `最多返回会话条数（默认 ${LIST_SESSIONS_LIMIT_ARG.def}，上限 ${LIST_SESSIONS_LIMIT_ARG.max}）` },
    },
  },
};

const READ_SESSION_TOOL_DEF: ToolSchemaDef = {
  name: "read_session",
  description:
    "只读查看 Vatra 指定会话（或 'self'）的元数据、当前模型配置及最近活动分支的消息记录。",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: { type: "string", description: "目标会话 ID（支持传 'self' 表示当前会话）" },
      limit: { type: "integer", description: `返回最近消息条数（默认 ${READ_MESSAGES_LIMIT_ARG.def}，上限 ${READ_MESSAGES_LIMIT_ARG.max}）` },
    },
    required: ["sessionId"],
  },
};

const CONFIGURE_SESSION_TOOL_DEF: ToolSchemaDef = {
  name: "configure_session",
  description:
    "配置当前会话（sessionId 传 'self' 或省略）或其他 Vatra 会话的标题、模型连接（connectionId/modelId）、思考程度（reasoningEffort: off/minimal/low/medium/high/xhigh/max）、双模组合（comboId）或工作流模式；修改当前会话模型/思考程度会同步持久化并在本轮后续步骤立即生效。",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: { type: "string", description: "目标会话 ID（传 'self' 或留空表示当前会话）" },
      title: { type: "string", description: "新会话标题（可选）" },
      connectionId: { type: "string", description: "模型连接 ID 或名称关键词（如 conn-deepseek / conn-local-qwen4）" },
      modelId: { type: "string", description: "目标模型 ID（如 qwen4-35b-a3b / deepseek-flash / deepseek-v4-pro）" },
      reasoningEffort: {
        type: "string",
        enum: [...REASONING_EFFORTS],
        description: "思考程度（off / minimal / low / medium / high / xhigh / max；会自动对齐目标模型支持档位）",
      },
      dualModelEnabled: { type: "boolean", description: "是否开启规划+执行双模协同" },
      comboId: { type: ["string", "null"], description: "双模组合 ID；传 null 退回单模" },
      workflowMode: { type: "string", enum: ["default", "plan", "goal", "grill"] },
      workspaceDir: { type: ["string", "null"], description: "绑定或清除工作区目录（可选）" },
      permissionMode: { type: "string", enum: ["ask", "sensitive", "auto", "full"] },
    },
  },
};

const CREATE_SESSION_TOOL_DEF: ToolSchemaDef = {
  name: "create_session",
  description:
    "对标 Codex create_thread：在 Vatra 中新建一个独立会话（可选从现有会话分叉 forkFromSessionId 或携带 handoffSummary），可指定专属模型与思考程度，并可选立即发送首条任务指令（initialMessage）同步等待结果或后台异步运行。",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "新会话标题（可选）" },
      projectId: { type: ["string", "null"], description: "归属项目 ID（可选）" },
      workspaceDir: { type: ["string", "null"], description: "绑定本地工作区目录（可选，默认可与主任务一致或留空）" },
      connectionId: { type: "string", description: "指定模型连接 ID（可选）" },
      modelId: { type: "string", description: "指定模型 ID（可选）" },
      reasoningEffort: { type: "string", enum: [...REASONING_EFFORTS], description: "指定思考程度（可选）" },
      dualModelEnabled: { type: "boolean" },
      comboId: { type: ["string", "null"] },
      workflowMode: { type: "string", enum: ["default", "plan", "goal", "grill"] },
      forkFromSessionId: { type: "string", description: "可选：从该会话活动分支分叉复制上下文历史" },
      handoffSummary: { type: "string", description: "可选：附带的任务交接上下文摘要" },
      initialMessage: { type: "string", description: "可选：创建后立即发送给该会话的首条消息" },
      wait: { type: "boolean", description: "当提供 initialMessage 时，是否等待其完成并返回回复（默认 true；false 则后台流式运行）" },
      timeoutMs: { type: "integer", description: `等待超时毫秒数（默认 ${SESSION_WAIT_TIMEOUT_ARG.def}，最大 ${SESSION_WAIT_TIMEOUT_ARG.max}）` },
    },
  },
};

const SEND_SESSION_MESSAGE_TOOL_DEF: ToolSchemaDef = {
  name: "send_session_message",
  description:
    "对标 Codex send_message_to_thread：向另一个 Vatra 会话发送消息并触发执行；支持在发送前动态设置目标会话的模型与思考程度（connectionId/modelId/reasoningEffort），并可选择等待对方回答（wait: true）或后台异步派发（wait: false）。",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: { type: "string", description: "目标会话 ID（来自 list_sessions 或 create_session）" },
      message: { type: "string", description: "发送给目标会话的消息指令" },
      connectionId: { type: "string", description: "发送前切换目标会话模型连接 ID（可选）" },
      modelId: { type: "string", description: "发送前切换目标会话模型 ID（可选）" },
      reasoningEffort: { type: "string", enum: [...REASONING_EFFORTS], description: "发送前切换目标会话思考程度（可选）" },
      workflowMode: { type: "string", enum: ["default", "plan", "goal", "grill"] },
      whenBusy: {
        type: "string",
        enum: ["wait", "queue", "steer", "error"],
        description: "当目标会话正在生成时的处理策略：wait 等待空闲后发送（默认）、queue 加入排队、steer 中断并引导、error 直接返回忙态",
      },
      wait: { type: "boolean", description: "是否等待本次运行完成并返回对方回复（默认 true）" },
      timeoutMs: { type: "integer", description: `等待超时毫秒数（默认 ${SESSION_WAIT_TIMEOUT_ARG.def}，最大 ${SESSION_WAIT_TIMEOUT_ARG.max}）` },
    },
    required: ["sessionId", "message"],
  },
};

export const SESSION_MCP_READONLY_TOOL_DEFS: ToolSchemaDef[] = [
  LIST_SESSIONS_TOOL_DEF,
  READ_SESSION_TOOL_DEF,
];

export const SESSION_MCP_ALL_TOOL_DEFS: ToolSchemaDef[] = [
  LIST_SESSIONS_TOOL_DEF,
  READ_SESSION_TOOL_DEF,
  CONFIGURE_SESSION_TOOL_DEF,
  CREATE_SESSION_TOOL_DEF,
  SEND_SESSION_MESSAGE_TOOL_DEF,
];

export function describeSessionMcpToolCall(
  rawName: string,
  args: Record<string, unknown>,
): { title: string; target: string; riskLevel: "read" | "write" } {
  const name = normalizeSessionMcpToolName(rawName);
  if (name === "list_sessions") {
    return {
      title: "列出 Vatra 会话与模型配置",
      target: typeof args.query === "string" && args.query.trim() ? args.query.trim().slice(0, 48) : "all",
      riskLevel: "read",
    };
  }
  if (name === "read_session") {
    const sid = String(args.sessionId ?? "").trim() || "session";
    return {
      title: `读取会话上下文（${sid.slice(0, 20)}）`,
      target: sid,
      riskLevel: "read",
    };
  }
  if (name === "configure_session") {
    const sid = String(args.sessionId ?? "self").trim() || "self";
    const parts = [
      typeof args.modelId === "string" ? args.modelId : "",
      typeof args.reasoningEffort === "string" ? `思考=${args.reasoningEffort}` : "",
    ].filter(Boolean);
    return {
      title: `调整会话配置（${sid === "self" ? "当前会话" : sid.slice(0, 16)}${parts.length ? ` · ${parts.join(" / ")}` : ""}）`,
      target: sid,
      riskLevel: "write",
    };
  }
  if (name === "create_session") {
    const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : "新协同时会话";
    return {
      title: `新建并配置会话「${title.slice(0, 28)}」`,
      target: title,
      riskLevel: "write",
    };
  }
  const sid = String(args.sessionId ?? "").trim();
  const msgPreview = String(args.message ?? "").replace(/\s+/gu, " ").trim().slice(0, 32);
  return {
    title: `跨会话发送消息（${sid.slice(0, 16)}）`,
    target: msgPreview || sid,
    riskLevel: "write",
  };
}

/**
 * 跨会话工具调用是否属于提权 / 越出访问范围（无论直接调用还是经 mcp_call_tool 调用都用此判定，命中即须人工批准）：
 * 任一工具携带 permissionMode / workspaceDir（send_session_message 也会套用这些配置）；
 * 向权限更高（或未知）的会话发消息；处于安全副本沙盒中的会话新建会话或向其他会话发消息（可能改到真实目录）。
 */
export function sessionMcpEscalates(
  lookup: (sessionId: string) => {
    permissionMode: PermissionMode;
    sandboxPath?: string | null;
    unattended?: boolean;
    projectId?: string | null;
    effectiveWorkspaceDir?: string | null;
  } | undefined,
  callerSessionId: string,
  rawName: string,
  args: Record<string, unknown>,
): boolean {
  const name = normalizeSessionMcpToolName(rawName);
  if (name !== "configure_session" && name !== "create_session" && name !== "send_session_message") return false;
  if (args.permissionMode !== undefined || args.workspaceDir !== undefined) return true;
  const caller = lookup(callerSessionId);
  // 沙盒或无人值守定时会话不得免审配置其他会话或新建/驱动其他会话（防绕开副本隔离与 P-14）。
  if (caller?.sandboxPath || caller?.unattended) {
    if (name === "create_session" || name === "send_session_message") return true;
    const targetId = String(args.sessionId ?? "").trim();
    if (name === "configure_session" && targetId && targetId !== "self" && targetId !== callerSessionId) return true;
  }
  if (name === "create_session") {
    if (typeof args.projectId === "string" && args.projectId.trim() && args.projectId.trim() !== (caller?.projectId ?? "")) {
      return true;
    }
    return false;
  }
  if (name === "send_session_message") {
    const target = lookup(String(args.sessionId ?? "").trim());
    const rank = (s: { permissionMode: PermissionMode } | undefined) =>
      s ? PERMISSION_MODES.indexOf(s.permissionMode) : PERMISSION_MODES.length;
    if (rank(target) > rank(caller)) return true;
    // P-16：跨工作区投递消息须升级审批，统一展开 ~ 与符号链接防绕过
    const normDir = (dir?: string | null) =>
      dir && dir.trim() ? realpathOfClosestExisting(resolve(expandHomePath(dir.trim()))) : null;
    if (normDir(target?.effectiveWorkspaceDir) !== normDir(caller?.effectiveWorkspaceDir)) {
      return true;
    }
    return false;
  }
  return false;
}
