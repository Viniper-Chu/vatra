import { randomUUID } from "node:crypto";
import { nearestSupportedEffort } from "../../shared/model-presets";
import type { AutomationItem, AutomationRunItem, ChatMessage, ConnectionConfig } from "../../shared/protocol";
import type { VatraDatabase } from "../db";
import { computeNextAutomationRun } from "../db/row-mappers";
import type { SecretStore } from "../keychain";
import { mergeLocalPolicyIntoConnection } from "../local-qwen-probe";
import { isLocalConnectionEndpoint } from "../net-policy";
import type { ActiveRun } from "./runtime-helpers";
import { errorMessage } from "../../shared/errors";

async function pickAutomationConnection(
deps: { db: VatraDatabase; secrets: SecretStore; runningSessionIds: () => ReadonlySet<string> },
projectId: string | null): Promise<{
  connection: ConnectionConfig;
  modelId: string;
  reasoningEffort: ChatMessage["reasoningEffort"];
}> {
  const runningIds = deps.runningSessionIds();
  const sessions = deps.db.listSessions(runningIds);
  const preferredSession =
    (projectId ? sessions.find((s) => s.projectId === projectId) : undefined) ?? sessions[0];
  if (preferredSession) {
    const conn = deps.db.getConnection(preferredSession.connectionId);
    if (conn && conn.enabled) {
      const keyReady = !conn.requiresApiKey || Boolean(await deps.secrets.get(conn.id));
      if (keyReady) {
        return {
          connection: conn,
          modelId: preferredSession.modelId,
          reasoningEffort: preferredSession.reasoningEffort,
        };
      }
    }
  }

  const enabledConns = deps.db.listConnections().filter((c) => c.enabled);
  const ordered = [
    ...enabledConns.filter((c) => !c.isLocal),
    ...enabledConns.filter((c) => c.isLocal),
  ];
  for (const rawConn of ordered) {
    const conn = mergeLocalPolicyIntoConnection(rawConn);
    const keyReady = !conn.requiresApiKey || Boolean(await deps.secrets.get(conn.id));
    if (!keyReady) continue;
    const model = conn.models.find((m) => m.id === conn.defaultModelId) ?? conn.models[0];
    const efforts = model?.supportedEfforts ?? ["low"];
    return {
      connection: conn,
      modelId: model?.id ?? conn.defaultModelId,
      reasoningEffort: nearestSupportedEffort(efforts, "low"),
    };
  }
  throw new Error("当前没有可用的在线模型连接，无法执行自动化任务。");
}

export interface AutomationSchedulerHost {
db: VatraDatabase;
secrets: SecretStore;
activeRuns: Map<string, ActiveRun>;
runningSessionIds(): ReadonlySet<string>;
isDisposed(): boolean;
emitAutomationState(): void;
startRun(sessionId: string, rawContent: string, opts?: { clearDraft?: boolean }): Promise<{ runId: string; sessionId: string; assistantMessageId: string }>;
}

export async function runTriggerAutomationNow(
host: AutomationSchedulerHost,

  automationId: string,
  opts?: { scheduled?: boolean; nowMs?: number },
): Promise<{
  run: AutomationRunItem;
  automations: AutomationItem[];
  automationRuns: AutomationRunItem[];
  sessions: ReturnType<VatraDatabase["listSessions"]>;
} | null> {
  if (host.isDisposed()) return null;
  const auto = host.db.getAutomation(automationId);
  if (!auto) {
    throw new Error("找不到指定的自动化任务。");
  }
  if (opts?.scheduled && auto.lastStatus === "running") {
    return null;
  }

  const target = await pickAutomationConnection(host, auto.projectId);
  const isLocalConn = isLocalConnectionEndpoint(target.connection);
  if (opts?.scheduled && isLocalConn && host.activeRuns.size > 0) {
    // 礼让用户正在进行的本地单槽推理，待空闲再巡检
    return null;
  }

  const now = opts?.nowMs ?? Date.now();
  const proj = auto.projectId ? host.db.getProject(auto.projectId) : undefined;
  const session = host.db.createSession({
    id: `sess_${randomUUID().slice(0, 8)}`,
    title: `[自动化] ${auto.name}`,
    connectionId: target.connection.id,
    modelId: target.modelId,
    reasoningEffort: target.reasoningEffort ?? "low",
    projectId: proj ? proj.id : null,
    workspaceDir: proj?.folderPath ?? null,
    permissionMode: "auto",
  });
  host.db.markUnattendedSession(session.id);

  const runId = `arun_${randomUUID().slice(0, 8)}`;
  const initialRun: AutomationRunItem = {
    id: runId,
    automationId: auto.id,
    automationName: auto.name,
    sessionId: session.id,
    projectId: session.projectId,
    status: "running",
    summary: "正在后台执行巡检与结果汇总…",
    unread: true,
    startedAt: now,
  };
  host.db.insertAutomationRun(initialRun);
  const nextDue = computeNextAutomationRun(auto.frequency, auto.scheduleText, now);
  host.db.updateAutomationRuntime(auto.id, {
    lastRunAt: now,
    nextRunAt: auto.enabled ? nextDue : null,
    lastStatus: "running",
  });
  host.emitAutomationState();

  const safetyPrompt = [
    `[定时自动化巡检任务：${auto.name}]`,
    auto.prompt,
    "",
    "执行边界：结果统一归集于本会话与自动化收件箱摘要，严禁执行对外发送消息、上传发布或破坏性删除。",
  ].join("\n");

  try {
    const started = await host.startRun(session.id, safetyPrompt, { clearDraft: false });
    const activeRun = host.activeRuns.get(started.sessionId);
    if (activeRun) {
      void activeRun.donePromise.finally(() => {
        if (host.isDisposed()) return;
        const msg = host.db.getMessage(started.assistantMessageId);
        const completedAt = Date.now();
        const finalStatus: AutomationRunItem["status"] =
          !msg || msg.status === "error" || msg.status === "stopped" ? "error" : "completed";
        const rawSummary =
          finalStatus === "error"
            ? msg?.errorText || "自动化任务执行中断或发生异常"
            : (msg?.content || "").trim() || "已完成巡检（无文本摘要，请打开会话查看工具记录）。";
        const clippedSummary =
          rawSummary.length > 360 ? `${rawSummary.slice(0, 360)}…` : rawSummary;

        host.db.updateAutomationRun(runId, {
          status: finalStatus,
          summary: clippedSummary,
          unread: true,
          completedAt,
        });
        host.db.updateAutomationRuntime(auto.id, {
          lastStatus: finalStatus,
          lastRunAt: completedAt,
        });
        host.emitAutomationState();
      });
    }
  } catch (err) {
    const completedAt = Date.now();
    const errMsg = errorMessage(err);
    host.db.updateAutomationRun(runId, {
      status: "error",
      summary: errMsg,
      unread: true,
      completedAt,
    });
    host.db.updateAutomationRuntime(auto.id, {
      lastStatus: "error",
      lastRunAt: completedAt,
    });
    host.emitAutomationState();
  }

  const latestRun =
    host.db.listAutomationRuns(60).find((r) => r.id === runId) ?? initialRun;
  return {
    run: latestRun,
    automations: host.db.listAutomations(),
    automationRuns: host.db.listAutomationRuns(),
    sessions: host.db.listSessions(host.runningSessionIds()),
  };
}

export async function runTickDueAutomations(
host: AutomationSchedulerHost,
nowMs = Date.now()): Promise<number> {
  if (host.isDisposed()) return 0;
  const all = host.db.listAutomations().filter((a) => a.enabled);
  let triggered = 0;
  for (const auto of all) {
    if (auto.lastStatus === "running") continue;
    if (auto.nextRunAt && auto.nextRunAt <= nowMs) {
      try {
        const res = await runTriggerAutomationNow(host, auto.id, { scheduled: true, nowMs });
        if (res) triggered += 1;
      } catch {
        // 单条自动化调度失败不影响其他规则
      }
    }
  }
  return triggered;
}
