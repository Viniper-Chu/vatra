import { resolveLatestDescendantLeafId } from "../../shared/branch-tree";
import type { RpcHandlerTable } from "./context";

export const chatHandlers = {
  "tools.respondApproval": (ctx, p) => {
    ctx.runs.respondApproval(p.sessionId, p.approvalId, p.decision, p.feedback);
    return { ok: true };
  },

  "questions.respond": (ctx, p) => {
    const record = ctx.runs.respondQuestion(p.sessionId, p.questionRequestId, p.answers, Boolean(p.skipped));
    return { ok: true, record };
  },

  "plans.approve": async (ctx, p) => {
    return (await ctx.runs.approvePlan(p.sessionId, p.artifactId, p.note));
  },

  "chat.send": async (ctx, p) => {
    return (await ctx.runs.startRun(p.sessionId, p.content, {
      quotedText: p.quotedText,
      workflowMode: p.workflowMode,
      attachments: p.attachments,
    }));
  },

  "chat.stopSubagent": (ctx, p) => {
    return ctx.runs.stopSubagent(p.sessionId, p.subagentId);
  },

  "chat.stop": (ctx, p) => {
    return ctx.runs.stopRun(p.sessionId);
  },

  "chat.enqueue": async (ctx, p) => {
    return (await ctx.runs.enqueue(p.sessionId, p.content));
  },

  "chat.updateQueue": (ctx, p) => {
    return ctx.runs.updateQueue(p.sessionId, p.action, p.queueItemId);
  },

  "chat.steer": async (ctx, p) => {
    return (await ctx.runs.steer(p.sessionId, {
      content: p.content,
      queueItemId: p.queueItemId,
      quotedText: p.quotedText,
      workflowMode: p.workflowMode,
      attachments: p.attachments,
    }));
  },

  "chat.regenerate": async (ctx, p) => {
    return (await ctx.runs.regenerate(p.sessionId, p.assistantMessageId));
  },

  "chat.editAndResend": async (ctx, p) => {
    return (await ctx.runs.editAndResend(p.sessionId, p.userMessageId, p.content));
  },

  "chat.switchBranch": (ctx, p) => {
    const runningIds = ctx.runs.runningSessionIds();
    const allMessages = ctx.db.listMessages(p.sessionId);
    const leafId = resolveLatestDescendantLeafId(allMessages, p.targetMessageId);
    ctx.db.setActiveLeaf(p.sessionId, leafId);
    const detail = ctx.db.getSessionDetail(p.sessionId, runningIds);
    if (!detail) throw new Error("会话不存在。");
    detail.pendingApproval = ctx.runs.getPendingApproval(p.sessionId);
    detail.pendingQuestion = ctx.runs.getPendingQuestion(p.sessionId);
    return detail;
  },

  "chat.resumeInterrupted": async (ctx, p) => {
    return (await ctx.runs.resumeInterrupted(p.sessionId, p.assistantMessageId));
  },

  "chat.blindVerify": async (ctx, p) => {
    return (await ctx.runs.blindVerify(p.sessionId, p.assistantMessageId));
  },

  "chat.compact": async (ctx, p) => {
    return (await ctx.runs.compactSession(p.sessionId, p.focusHint));
  },

  "jobs.list": (ctx, p) => {
    return {
      jobs: ctx.runs.jobs.listJobs(p?.sessionId ?? null),
    };
  },

  "jobs.kill": async (ctx, p) => {
    const killed = await ctx.runs.jobs.killJob(p.jobId);
    return {
      ok: killed.ok,
      jobs: ctx.runs.jobs.listJobs(null),
    };
  },
} satisfies Partial<RpcHandlerTable>;
