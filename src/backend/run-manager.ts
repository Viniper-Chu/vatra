import { randomUUID } from "node:crypto";
import type { ChatMessage, ChatStreamEvent, ThinkingSegment, TurnUsage } from "../shared/protocol";
import type { VatreDatabase } from "./db";
import type { SecretStore } from "./keychain";
import { resolveLocalPolicy } from "./local-qwen-probe";
import { getProtocolAdapter } from "./providers";

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++;
    else nonAscii++;
  }
  return Math.max(1, Math.round(ascii / 3.8 + nonAscii * 0.72));
}

export function deriveAutoTitle(text: string): string {
  const firstLine = text
    .replace(/\s+/gu, " ")
    .trim();
  if (!firstLine) return "新对话";
  return firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine;
}

interface ActiveRun {
  runId: string;
  sessionId: string;
  assistantMessageId: string;
  controller: AbortController;
}

export class RunManager {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly listeners = new Map<string, Set<(event: ChatStreamEvent) => void>>();

  constructor(
    private readonly db: VatreDatabase,
    private readonly secrets: SecretStore,
  ) {}

  runningSessionIds(): ReadonlySet<string> {
    return new Set(this.activeRuns.keys());
  }

  isRunning(sessionId: string): boolean {
    return this.activeRuns.has(sessionId);
  }

  subscribe(sessionId: string, listener: (event: ChatStreamEvent) => void): () => void {
    let bucket = this.listeners.get(sessionId);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(sessionId, bucket);
    }
    bucket.add(listener);

    // 若订阅接入时该会话已在流式运行，立即补推一次实时消息快照防止首帧丢失
    const active = this.activeRuns.get(sessionId);
    if (active) {
      const msgs = this.db.listMessages(sessionId);
      const assistant = msgs.find((m) => m.id === active.assistantMessageId);
      const user = msgs.filter((m) => m.role === "user").at(-1);
      if (user && assistant) {
        try {
          listener({
            type: "run.started",
            sessionId,
            runId: active.runId,
            userMessage: user,
            assistantMessage: assistant,
          });
        } catch {
          // 忽略回调异常
        }
      }
    }

    return () => {
      bucket?.delete(listener);
      if (bucket && bucket.size === 0) {
        this.listeners.delete(sessionId);
      }
    };
  }

  private emit(event: ChatStreamEvent): void {
    const bucket = this.listeners.get(event.sessionId);
    if (!bucket) return;
    for (const cb of bucket) {
      try {
        cb(event);
      } catch {
        // 忽略单个监听回调异常，保障流式主链
      }
    }
  }

  async startRun(sessionId: string, rawContent: string): Promise<{ runId: string; sessionId: string; assistantMessageId: string }> {
    const content = rawContent.trim();
    if (!content) {
      throw new Error("请输入消息内容后再发送。");
    }
    if (this.activeRuns.has(sessionId)) {
      throw new Error("当前对话正在生成中，请先停止当前输出。");
    }

    const session = this.db.getSessionSummary(sessionId, this.runningSessionIds());
    if (!session) {
      throw new Error("找不到指定会话。");
    }
    const connection = this.db.getConnection(session.connectionId);
    if (!connection) {
      throw new Error("当前会话关联的模型连接不存在，请在设置中重新选择。");
    }

    const apiKey = connection.requiresApiKey ? await this.secrets.get(connection.id) : undefined;
    if (connection.requiresApiKey && !apiKey) {
      throw new Error(`「${connection.name}」尚未配置 API Key，请先在设置中填写。`);
    }

    const existingMessages = this.db.listMessages(sessionId);
    const shouldAutoRename = existingMessages.length === 0 && session.title === "新对话";
    const now = Date.now();
    const runId = `run_${randomUUID()}`;
    const userMessage: ChatMessage = {
      id: `msg_${randomUUID()}`,
      sessionId,
      role: "user",
      content,
      thinkingSegments: [],
      status: "completed",
      createdAt: now,
      updatedAt: now,
    };

    const assistantMessage: ChatMessage = {
      id: `msg_${randomUUID()}`,
      sessionId,
      role: "assistant",
      content: "",
      reasoningRaw: "",
      thinkingSegments: [],
      connectionId: connection.id,
      modelId: session.modelId,
      reasoningEffort: session.reasoningEffort,
      status: "streaming",
      createdAt: now + 1,
      updatedAt: now + 1,
    };

    this.db.insertMessage(userMessage);
    this.db.insertMessage(assistantMessage);

    if (shouldAutoRename) {
      const nextTitle = deriveAutoTitle(content);
      this.db.renameSession(sessionId, nextTitle, this.runningSessionIds());
      this.emit({ type: "session.renamed", sessionId, title: nextTitle });
    }

    const controller = new AbortController();
    this.activeRuns.set(sessionId, {
      runId,
      sessionId,
      assistantMessageId: assistantMessage.id,
      controller,
    });

    this.emit({
      type: "run.started",
      sessionId,
      runId,
      userMessage,
      assistantMessage,
    });

    const historyForProvider = [...existingMessages, userMessage];
    const localPolicy = resolveLocalPolicy(connection);

    void this.executeRun({
      sessionId,
      assistantMessage,
      historyForProvider,
      connection,
      apiKey,
      modelId: session.modelId,
      reasoningEffort: session.reasoningEffort,
      localPolicy,
      controller,
    });

    return {
      runId,
      sessionId,
      assistantMessageId: assistantMessage.id,
    };
  }

  stopRun(sessionId: string): { stopped: boolean } {
    const active = this.activeRuns.get(sessionId);
    if (!active) return { stopped: false };
    active.controller.abort();
    return { stopped: true };
  }

  private async executeRun(args: {
    sessionId: string;
    assistantMessage: ChatMessage;
    historyForProvider: ChatMessage[];
    connection: NonNullable<ReturnType<VatreDatabase["getConnection"]>>;
    apiKey?: string;
    modelId: string;
    reasoningEffort: ChatMessage["reasoningEffort"];
    localPolicy?: ReturnType<typeof resolveLocalPolicy>;
    controller: AbortController;
  }): Promise<void> {
    const {
      sessionId,
      assistantMessage,
      historyForProvider,
      connection,
      apiKey,
      modelId,
      reasoningEffort,
      localPolicy,
      controller,
    } = args;

    const adapter = getProtocolAdapter(connection.protocol);
    let currentSegment: ThinkingSegment | null = null;
    let lastFlushAt = Date.now();

    const closeThinkingSegment = () => {
      if (!currentSegment) return;
      const endedAt = Date.now();
      currentSegment.endedAt = endedAt;
      currentSegment.durationMs = Math.max(100, endedAt - currentSegment.startedAt);
      currentSegment.tokens = estimateTokens(currentSegment.text);
      const closed = { ...currentSegment };
      currentSegment = null;
      this.emit({
        type: "thinking.segment.completed",
        sessionId,
        messageId: assistantMessage.id,
        segmentIndex: closed.index,
        durationMs: closed.durationMs,
        tokens: closed.tokens,
      });
    };

    const maybeFlush = (force = false) => {
      const now = Date.now();
      if (!force && now - lastFlushAt < 600) return;
      lastFlushAt = now;
      assistantMessage.updatedAt = now;
      this.db.updateMessage(assistantMessage);
    };

    try {
      const stream = adapter.stream({
        connection,
        apiKey,
        modelId,
        reasoningEffort: reasoningEffort ?? "low",
        messages: historyForProvider,
        localPolicy,
        signal: controller.signal,
      });

      for await (const ev of stream) {
        if (controller.signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (ev.type === "reasoning-delta") {
          if (!currentSegment) {
            const startedAt = Date.now();
            currentSegment = {
              index: assistantMessage.thinkingSegments.length,
              text: "",
              startedAt,
              durationMs: 0,
              tokens: 0,
            };
            assistantMessage.thinkingSegments.push(currentSegment);
            this.emit({
              type: "thinking.segment.started",
              sessionId,
              messageId: assistantMessage.id,
              segmentIndex: currentSegment.index,
              startedAt,
            });
          }
          currentSegment.text += ev.text;
          assistantMessage.reasoningRaw = (assistantMessage.reasoningRaw ?? "") + ev.text;
          const elapsedMs = Date.now() - currentSegment.startedAt;
          const estimated = estimateTokens(currentSegment.text);
          currentSegment.durationMs = elapsedMs;
          currentSegment.tokens = estimated;
          this.emit({
            type: "thinking.delta",
            sessionId,
            messageId: assistantMessage.id,
            segmentIndex: currentSegment.index,
            delta: ev.text,
            elapsedMs,
            estimatedTokens: estimated,
          });
          maybeFlush();
        } else if (ev.type === "text-delta") {
          closeThinkingSegment();
          assistantMessage.content += ev.text;
          this.emit({
            type: "text.delta",
            sessionId,
            messageId: assistantMessage.id,
            delta: ev.text,
          });
          maybeFlush();
        } else if (ev.type === "usage") {
          const finalUsage: TurnUsage = {
            ...ev.usage,
            outputTokens: ev.usage.outputTokens || estimateTokens(assistantMessage.content),
            reasoningTokens: ev.usage.reasoningTokens || estimateTokens(assistantMessage.reasoningRaw ?? ""),
          };
          assistantMessage.usage = finalUsage;
          this.emit({
            type: "turn.usage",
            sessionId,
            messageId: assistantMessage.id,
            usage: finalUsage,
          });
        }
      }

      closeThinkingSegment();
      assistantMessage.status = "completed";
      assistantMessage.updatedAt = Date.now();
      this.db.updateMessage(assistantMessage);
      this.emit({
        type: "run.completed",
        sessionId,
        messageId: assistantMessage.id,
        message: assistantMessage,
      });
    } catch (error) {
      closeThinkingSegment();
      const aborted = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
      if (aborted) {
        assistantMessage.status = "stopped";
        assistantMessage.updatedAt = Date.now();
        this.db.updateMessage(assistantMessage);
        this.emit({
          type: "run.stopped",
          sessionId,
          messageId: assistantMessage.id,
          message: assistantMessage,
        });
      } else {
        const msg = formatConnectionError(error, connection);
        assistantMessage.status = "error";
        assistantMessage.errorText = msg;
        assistantMessage.updatedAt = Date.now();
        this.db.updateMessage(assistantMessage);
        this.emit({
          type: "run.error",
          sessionId,
          messageId: assistantMessage.id,
          errorText: msg,
          message: assistantMessage,
        });
      }
    } finally {
      this.activeRuns.delete(sessionId);
    }
  }
}

function formatConnectionError(error: unknown, connection: NonNullable<ReturnType<VatreDatabase["getConnection"]>>): string {
  const raw = error instanceof Error ? error.message : String(error);
  const causeCode = (error as { cause?: { code?: string } } | undefined)?.cause?.code;
  if (
    connection.isLocal &&
    (causeCode === "ECONNREFUSED" || /ECONNREFUSED|fetch failed/iu.test(raw))
  ) {
    return `无法连接到本地模型（${connection.baseUrl}），请确认已在外部手动启动服务。`;
  }
  return raw;
}
