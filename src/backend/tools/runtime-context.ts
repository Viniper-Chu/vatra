import type { McpServerConfig } from "../../shared/protocol";
import type { VatreDatabase } from "../db";
import { scanDiscoveredSkills } from "../extensions-store";
import {
  JOB_KILL_TOOL_DEF,
  JOB_LIST_TOOL_DEF,
  JOB_OUTPUT_TOOL_DEF,
  JOB_START_TOOL_DEF,
} from "../job-manager";
import { MATH_DOC_MANAGE_TOOL_DEF } from "../math-doc-engine";
import { MATH_GENERATE_PLOT_TOOL_DEF } from "../math-plot-engine";
import { MATH_SYMPY_SOLVE_TOOL_DEF } from "../math-solver";
import { MCP_CALL_TOOL_DEF } from "../mcp-client";
import { buildClaudeStyleMemoryPrompt } from "../memory-store";
import { OFFICE_DOCUMENT_TOOL_DEF } from "../office-doc-tools";
import type { ToolSchemaDef } from "../providers/types";
import { SEARCH_QUESTION_BANK_TOOL_DEF } from "../question-bank";
import { SHUYANQIAO_OCR_REPAIR_TOOL_DEF } from "../shuyanqiao-bridge";
import { DELEGATE_SUBAGENTS_TOOL_DEF } from "../subagent-runner";
import { WEB_FETCH_TOOL_DEF, WEB_SEARCH_TOOL_DEF } from "../web-tools";

/**
 * 构建单个运行轮次的动态上下文、可用只读工具集与全量工具集。
 */
export function buildAgentRuntimeContext(opts: {
  db: VatreDatabase;
  boundWorkspaceRoot: string | null;
  agentCwd: string;
  projectId?: string | null;
  projectCustomInstructions?: string;
}): {
  extraSystemPrompt?: string;
  extraReadOnlyTools: ToolSchemaDef[];
  extraAllTools: ToolSchemaDef[];
  mcpServers: McpServerConfig[];
} {
  const { db, boundWorkspaceRoot, agentCwd, projectId, projectCustomInstructions } = opts;
  const promptBlocks: string[] = [];
  const memoryAndRules = buildClaudeStyleMemoryPrompt({
    dataDir: db.dataDir,
    workspaceRoot: boundWorkspaceRoot,
    projectId,
    projectCustomInstructions,
  });
  if (memoryAndRules) promptBlocks.push(memoryAndRules);

  promptBlocks.push(
    boundWorkspaceRoot
      ? `[当前工作环境]\n已绑定工作目录：${boundWorkspaceRoot}\n可执行文件读写搜索（list_files / search_text / read_file / write_file / edit_file）与 zsh 终端命令（run_command）。`
      : `[当前默认 Agent 工作目录]\n尚未绑定指定项目目录，默认终端与文件工作区位于：${agentCwd}\n你依然具备完整通用 Agent 能力：可读取本机文件/技能（read_file）、执行截屏/脚本/CLI 等命令（run_command）、联网搜索与抓网页（web_search / web_fetch），并在权限网关授权下完成各类非数学与日常桌面任务。`,
  );

  const enabledSkills = scanDiscoveredSkills(db, boundWorkspaceRoot)
    .filter((s) => s.enabled)
    .sort((a, b) => {
      const rank = { workspace: 0, builtin: 1, user: 2 } as const;
      return rank[a.scope] - rank[b.scope];
    })
    .slice(0, 28);

  if (enabledSkills.length > 0) {
    const skillLines = enabledSkills.map(
      (s) => `- **${s.name}** (${s.scope}) [SKILL.md: ${s.filePath}]: ${s.description.slice(0, 140)}`,
    );
    promptBlocks.push(
      `[已激活技能清单（遇对应场景可直接用 read_file 读取 SKILL.md 按指引执行）]\n${skillLines.join("\n")}`,
    );
  }

  const settings = db.getSettings();
  const mcpServers = db.listMcpServers();
  const extraReadOnlyTools: ToolSchemaDef[] = [
    WEB_SEARCH_TOOL_DEF,
    WEB_FETCH_TOOL_DEF,
    DELEGATE_SUBAGENTS_TOOL_DEF,
    JOB_LIST_TOOL_DEF,
    JOB_OUTPUT_TOOL_DEF,
  ];
  const extraAllTools: ToolSchemaDef[] = [
    WEB_SEARCH_TOOL_DEF,
    WEB_FETCH_TOOL_DEF,
    DELEGATE_SUBAGENTS_TOOL_DEF,
    JOB_START_TOOL_DEF,
    JOB_LIST_TOOL_DEF,
    JOB_OUTPUT_TOOL_DEF,
    JOB_KILL_TOOL_DEF,
  ];

  const mathSolverOn = mcpServers.some(
    (s) => s.builtinId === "vatre-math-solver" && s.enabled,
  );
  if (mathSolverOn) {
    extraReadOnlyTools.push(MATH_SYMPY_SOLVE_TOOL_DEF);
    extraAllTools.push(MATH_SYMPY_SOLVE_TOOL_DEF, MATH_GENERATE_PLOT_TOOL_DEF);
  }

  const mathDocOn = mcpServers.some(
    (s) => s.builtinId === "vatre-math-doc" && s.enabled,
  );
  if (mathDocOn) {
    extraAllTools.push(MATH_DOC_MANAGE_TOOL_DEF, OFFICE_DOCUMENT_TOOL_DEF);
  } else {
    extraAllTools.push(OFFICE_DOCUMENT_TOOL_DEF);
  }

  const shuyanqiaoOn = mcpServers.some(
    (s) => s.builtinId === "vatre-shuyanqiao" && s.enabled,
  );
  if (shuyanqiaoOn) {
    extraAllTools.push(SHUYANQIAO_OCR_REPAIR_TOOL_DEF);
  }

  const questionBankOn = mcpServers.some(
    (s) => s.builtinId === "vatre-question-bank" && s.enabled,
  );
  const hasSearchDirs = settings.questionBankDirs.length > 0 || Boolean(boundWorkspaceRoot);
  if (questionBankOn && hasSearchDirs) {
    extraReadOnlyTools.push(SEARCH_QUESTION_BANK_TOOL_DEF);
    extraAllTools.push(SEARCH_QUESTION_BANK_TOOL_DEF);
  }

  const readyExternalMcps = mcpServers.filter(
    (s) => s.transport !== "builtin" && s.enabled && s.toolNames.length > 0,
  );
  if (readyExternalMcps.length > 0) {
    extraAllTools.push(MCP_CALL_TOOL_DEF);
    const mcpLines = readyExternalMcps.map(
      (s) => `- 服务 ID \`${s.id}\`（${s.name}）：暴露工具 ${s.toolNames.join("、")}`,
    );
    if (readyExternalMcps.some((s) => s.id === "local-cua-driver")) {
      mcpLines.push(
        "- 桌面 GUI 操控（local-cua-driver）推荐闭环：先调 `get_accessibility_tree` 获取实时窗口元素快照 token，不确定参数可先设 `inspectSchema: true`，再执行点击/键入并再次核验窗口状态。",
      );
    }
    promptBlocks.push(`[已就绪外部 MCP 服务]\n${mcpLines.join("\n")}`);
  }

  promptBlocks.push(
    [
      "[自适应分步表单与长输出落地准则]",
      "- 1～2 步即可直接解答的简单提问或寒暄，直接给出答案，不要调用 update_steps；",
      "- 遇到需要 3 步及以上的复杂任务（如多步数学推导与 SymPy 验算、跨文件阅读编辑、图像/题库对照、讲义排版配图或系统排查），请在第 1 步先调用 update_steps 建立 2 至 10 步进度表单（第 1 步设为 in_progress，其余 pending），即使当前模型每次仅允许单工具调用也先建表，随后按表单逐步调用工具并在推进每一步时更新 update_steps（in_progress -> done）；",
      "- 参考 DSH 分段落地实践：编写长文档、讲义或长脚本时优先分段写入并读回末尾核对，防止单步截断；",
      "- 若回答涉及工作区生成或保存的图片与文件，请在正文中给出合法 Markdown 链接或图片语法（如 `![图注](相对路径或绝对路径)`、`[文件名](相对路径或绝对路径)`），前端将自动提供内嵌浏览、点击放大、工作台预览与访达定位。",
    ].join("\n"),
  );

  return {
    extraSystemPrompt: promptBlocks.length > 0 ? promptBlocks.join("\n\n") : undefined,
    extraReadOnlyTools,
    extraAllTools,
    mcpServers,
  };
}
