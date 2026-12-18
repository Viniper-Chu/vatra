import { isMutatingToolCall } from "../tools/tool-policy";
import type { ChatMessage, WorkbenchArtifact } from "../../shared/protocol";
import { safeJsonParseObj } from "../../shared/path-utils";
import type { AgentToolName } from "../../shared/protocol";

function chosenScope(message?: ChatMessage): string {
  return (message?.questionRecords ?? []).flatMap(record => record.skipped ? [] :
    record.answers.map(answer => {
      const question = record.questions.find(q => q.id === answer.questionId);
      const choices = question?.options.filter(o => answer.selectedOptionIds.includes(o.id)).map(o => o.label) ?? [];
      return [question?.question, ...choices, answer.customText].filter(Boolean).join(" ");
    })).join("\n");
}

export function reportsMissingTools(text: string): boolean {
  return /(?:没有|无权|缺少|不具备|未提供|不支持|无法|未能).{0,30}(?:终端(?:工具|权限|执行|命令)|写入权限|命令执行|执行权限|写盘权限|run_command|直接删除)|(?:只读|受限).{0,25}(?:未能|无法|不能).{0,12}(?:执行|写入|删除)|(?:终端|命令行).{0,15}(?:不可用|未开放)/iu.test(text);
}

export function fallbackPlan(goal: string, message: ChatMessage, text: string): string {
  const candidate = text.trim();
  if (!reportsMissingTools(candidate)) return candidate;
  return [
    "目标：" + goal.replace(/^\/plan\s*/iu, "").trim(),
    chosenScope(message),
    "1. 核对目标和本轮授权范围，存在歧义时先询问。",
    "2. 在执行阶段使用内置工作区工具，只处理已确认的对象。",
    "3. 重新读取实际状态，报告结果、未处理项和失败原因。",
  ].filter(Boolean).join("\n\n");
}

// Keep the saved conversation intact. Planner tool availability is not execution context.
export function executionHistory(history: ChatMessage[], plan?: WorkbenchArtifact): ChatMessage[] {
  if (!plan?.messageId) return history;
  return history.map(m => {
    if (m.role !== "assistant" || m.id !== plan.messageId) return m;
    return {
      ...m, content: ["已结束只读规划。", chosenScope(m)].filter(Boolean).join("\n"),
      reasoningRaw: "", thinkingSegments: [], agentSteps: [], toolCalls: [], subagentRuns: [],
    };
  });
}

export function needsFileChange(text: string): boolean {
  return /(?:删除|删掉|移除|清理|清空|写入|写文件|创建文件|编辑文件|修改文件|重命名|移动文件|delete\s|remove\s|write\s+file)/iu.test(text);
}

/** 改动会落到文件上的工具（记忆、浏览器点击等有副作用但不产出文件，不算计划已执行的证据）。 */
const FILE_PRODUCING_TOOLS: ReadonlySet<string> = new Set<AgentToolName>([
  "write_file", "edit_file", "mcp_call_tool", "code_intelligence", "math_doc_manage",
  "math_generate_plot", "office_document_tool", "shuyanqiao_ocr_repair",
]);

// A successful directory check alone does not substantiate a file change.
export function canChangeFiles(name: string, args: Record<string, unknown>): boolean {
  if (name === "run_command") {
    const command = String(args.command ?? "").trim();
    if (!command) return false;
    if (/(?:^|\s)-(?:delete|exec|execdir)\b|(?:^|[^2])>>?/u.test(command)) return true;
    return command.split(/\s*(?:&&|\|\||[;|\n])\s*/u).filter(Boolean).some(part =>
      !/^(?:(?:\/(?:usr\/)?bin\/)?(?:cd|pwd|ls|du|stat|test|find|cat|head|tail|wc|rg|grep|echo|printf|true|false)|git\s+(?:status|log|diff|show)|\[{1,2})(?:\s|$)/u.test(part));
  }
  if (name === "mcp_call_tool" && args.serverId === "local-cua-driver") return false;
  return FILE_PRODUCING_TOOLS.has(name) && isMutatingToolCall(name, args);
}

export function planHasExecutionEvidence(plan: WorkbenchArtifact, message: ChatMessage): boolean {
  const text = message.agentSteps?.at(-1)?.content?.trim() || message.content.trim();
  if (!text || reportsMissingTools(text) || /(?:未完成|尚未执行|未能执行|执行失败|未能完成|无法完成)/u.test(text)) return false;
  if (message.toolCalls.at(-1)?.isError) return false;
  const changed = message.toolCalls.some(c => c.status === "completed" && !c.isError &&
    canChangeFiles(c.name, safeJsonParseObj(c.argsJson)));
  if (needsFileChange(plan.title + "\n" + plan.content) && !changed) return false;
  return !message.subagentRuns?.some(s => s.status === "error" || s.status === "stopped") ||
    message.toolCalls.some(c => !c.subagentId && c.status === "completed" && !c.isError &&
      canChangeFiles(c.name, safeJsonParseObj(c.argsJson)));
}

export function planWasFulfilled(plan: WorkbenchArtifact, message: ChatMessage): boolean {
  return planHasExecutionEvidence(plan, message) &&
    !message.taskSteps?.some(s => s.status !== "done" && s.status !== "skipped");
}
