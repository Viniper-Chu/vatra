import type { DatabaseSync } from "node:sqlite";
import type {
  AgentPhase,
  ConnectionConfig,
  SessionSearchHit,
  UsageAnalyticsSummary,
  UsageDailyBucket,
  UsageModelRow,
  UsagePhaseBreakdown,
  UsageRangeKey,
  WorkspaceCheckpoint,
} from "../../shared/protocol";
import {
  computeRangeCutoffMs,
  formatBucketKey,
  initUsageBuckets,
  rowToCheckpoint,
  type StoredFileSnapshot,
} from "./row-mappers";

export function searchSessionsSql(db: DatabaseSync, query: string, limit = 24): SessionSearchHit[] {
  const clean = query.trim();
  const maxHits = Math.min(60, Math.max(1, limit));
  if (!clean) {
    const recent = db
      .prepare("SELECT id, title, project_id, updated_at FROM sessions ORDER BY pinned DESC, updated_at DESC LIMIT ?")
      .all(maxHits) as Array<{ id: string; title: string; project_id: string | null; updated_at: number }>;
    return recent.map((r) => ({
      sessionId: r.id,
      sessionTitle: r.title,
      projectId: r.project_id,
      matchedIn: "title" as const,
      snippet: r.title,
      updatedAt: r.updated_at,
    }));
  }

  const like = `%${clean.replace(/[%_\\]/gu, "\\$&")}%`;
  const titleRows = db
    .prepare(
      "SELECT id, title, project_id, updated_at FROM sessions WHERE title LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?",
    )
    .all(like, maxHits) as Array<{ id: string; title: string; project_id: string | null; updated_at: number }>;

  const hits: SessionSearchHit[] = [];
  const seen = new Set<string>();
  for (const r of titleRows) {
    seen.add(r.id);
    hits.push({
      sessionId: r.id,
      sessionTitle: r.title,
      projectId: r.project_id,
      matchedIn: "title",
      snippet: r.title,
      updatedAt: r.updated_at,
    });
  }

  if (hits.length < maxHits) {
    const msgRows = db
      .prepare(
        `SELECT m.session_id AS session_id, m.content AS content, s.title AS title, s.project_id AS project_id, m.updated_at AS updated_at
         FROM messages m
         JOIN sessions s ON s.id = m.session_id
         WHERE m.content LIKE ? ESCAPE '\\'
         ORDER BY m.updated_at DESC
         LIMIT ?`,
      )
      .all(like, maxHits * 3) as Array<{
      session_id: string;
      content: string;
      title: string;
      project_id: string | null;
      updated_at: number;
    }>;
    const lowerQ = clean.toLowerCase();
    for (const mr of msgRows) {
      if (seen.has(mr.session_id)) continue;
      seen.add(mr.session_id);
      const flat = String(mr.content || "").replace(/\s+/gu, " ").trim();
      const pos = flat.toLowerCase().indexOf(lowerQ);
      const start = pos > 24 ? pos - 24 : 0;
      const snippet = `${start > 0 ? "…" : ""}${flat.slice(start, start + 96)}${start + 96 < flat.length ? "…" : ""}`;
      hits.push({
        sessionId: mr.session_id,
        sessionTitle: mr.title,
        projectId: mr.project_id,
        matchedIn: "message",
        snippet: snippet || mr.title,
        updatedAt: mr.updated_at,
      });
      if (hits.length >= maxHits) break;
    }
  }
  return hits.slice(0, maxHits);
}


export function recordUsageEventSql(db: DatabaseSync, event: {
  id: string;
  sessionId: string;
  messageId: string;
  connectionId: string;
  connectionName: string;
  modelId: string;
  phase: AgentPhase;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  promptMs: number | null;
  tokensPerSecond: number | null;
  createdAt?: number;
}): void {
  db
    .prepare(`
      INSERT INTO usage_events (
        id, session_id, message_id, connection_id, connection_name, model_id, phase,
        input_tokens, output_tokens, reasoning_tokens, cache_read_tokens,
        prompt_ms, tokens_per_second, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
      event.id,
      event.sessionId,
      event.messageId,
      event.connectionId,
      event.connectionName,
      event.modelId,
      event.phase,
      Math.max(0, Math.trunc(event.inputTokens)),
      Math.max(0, Math.trunc(event.outputTokens)),
      Math.max(0, Math.trunc(event.reasoningTokens)),
      Math.max(0, Math.trunc(event.cacheReadTokens)),
      event.promptMs ?? null,
      event.tokensPerSecond ?? null,
      event.createdAt ?? Date.now(),
    );
}

export function queryUsageAnalyticsSql(db: DatabaseSync, connections: ConnectionConfig[], range: UsageRangeKey, nowMs = Date.now()): UsageAnalyticsSummary {
  const startCutoff = computeRangeCutoffMs(range, nowMs);
  const rows = (
    startCutoff === null
      ? db.prepare("SELECT * FROM usage_events ORDER BY created_at ASC").all()
      : db
          .prepare("SELECT * FROM usage_events WHERE created_at >= ? ORDER BY created_at ASC")
          .all(startCutoff)
  ) as Array<Record<string, unknown>>;

  const connById = new Map(connections.map((c) => [c.id, c]));

  const bucketMap = new Map<string, UsageDailyBucket>();
  const orderedBuckets = initUsageBuckets(range, nowMs);
  for (const b of orderedBuckets) {
    bucketMap.set(b.dateKey, b);
  }

  const sessionSet = new Set<string>();
  const modelAccMap = new Map<
    string,
    UsageModelRow & { tpsSum: number; tpsCount: number }
  >();
  const phaseAccMap = new Map<AgentPhase, UsagePhaseBreakdown>([
    ["single", { phase: "single", requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 }],
    ["plan", { phase: "plan", requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 }],
    ["execute", { phase: "execute", requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 }],
  ]);

  let totalInput = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalCacheRead = 0;
  let globalTpsSum = 0;
  let globalTpsCount = 0;

  for (const r of rows) {
    const createdAt = Number(r.created_at ?? nowMs);
    const sessionId = String(r.session_id);
    const connectionId = String(r.connection_id);
    const fallbackConnName = String(r.connection_name ?? connectionId);
    const modelId = String(r.model_id);
    const phaseRaw = String(r.phase);
    const phase: AgentPhase = phaseRaw === "plan" || phaseRaw === "execute" ? phaseRaw : "single";
    const inputTokens = Math.max(0, Number(r.input_tokens ?? 0));
    const outputTokens = Math.max(0, Number(r.output_tokens ?? 0));
    const reasoningTokens = Math.max(0, Number(r.reasoning_tokens ?? 0));
    const cacheReadTokens = Math.min(inputTokens, Math.max(0, Number(r.cache_read_tokens ?? 0)));
    const tps = r.tokens_per_second == null ? null : Number(r.tokens_per_second);

    sessionSet.add(sessionId);
    totalInput += inputTokens;
    totalOutput += outputTokens;
    totalReasoning += reasoningTokens;
    totalCacheRead += cacheReadTokens;
    if (tps !== null && Number.isFinite(tps) && tps > 0) {
      globalTpsSum += tps;
      globalTpsCount += 1;
    }

    const bKey = formatBucketKey(range, createdAt);
    let bucket = bucketMap.get(bKey);
    if (!bucket && range === "all") {
      bucket = {
        dateKey: bKey,
        label: bKey.slice(5),
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        requests: 0,
      };
      bucketMap.set(bKey, bucket);
      orderedBuckets.push(bucket);
    }
    if (bucket) {
      bucket.uncachedInputTokens += Math.max(0, inputTokens - cacheReadTokens);
      bucket.cacheReadTokens += cacheReadTokens;
      bucket.outputTokens += outputTokens;
      bucket.reasoningTokens += reasoningTokens;
      bucket.requests += 1;
    }

    const conn = connById.get(connectionId);
    const modelMeta = conn?.models.find((m) => m.id === modelId);
    const modelKey = `${connectionId}::${modelId}`;
    let modelRow = modelAccMap.get(modelKey);
    if (!modelRow) {
      modelRow = {
        key: modelKey,
        connectionId,
        connectionName: conn?.name ?? fallbackConnName,
        modelId,
        modelLabel: modelMeta?.label ?? modelId,
        requests: 0,
        planRequests: 0,
        executeRequests: 0,
        singleRequests: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
        cacheHitRate: null,
        avgTokensPerSecond: null,
        tpsSum: 0,
        tpsCount: 0,
      };
      modelAccMap.set(modelKey, modelRow);
    }
    modelRow.requests += 1;
    if (phase === "plan") modelRow.planRequests += 1;
    else if (phase === "execute") modelRow.executeRequests += 1;
    else modelRow.singleRequests += 1;
    modelRow.inputTokens += inputTokens;
    modelRow.outputTokens += outputTokens;
    modelRow.reasoningTokens += reasoningTokens;
    modelRow.cacheReadTokens += cacheReadTokens;
    modelRow.totalTokens += inputTokens + outputTokens;
    if (tps !== null && Number.isFinite(tps) && tps > 0) {
      modelRow.tpsSum += tps;
      modelRow.tpsCount += 1;
    }

    const pRow = phaseAccMap.get(phase)!;
    pRow.requests += 1;
    pRow.inputTokens += inputTokens;
    pRow.outputTokens += outputTokens;
    pRow.reasoningTokens += reasoningTokens;
    pRow.totalTokens += inputTokens + outputTokens;
  }

  const byModel: UsageModelRow[] = [...modelAccMap.values()]
    .map((item) => ({
      key: item.key,
      connectionId: item.connectionId,
      connectionName: item.connectionName,
      modelId: item.modelId,
      modelLabel: item.modelLabel,
      requests: item.requests,
      planRequests: item.planRequests,
      executeRequests: item.executeRequests,
      singleRequests: item.singleRequests,
      inputTokens: item.inputTokens,
      outputTokens: item.outputTokens,
      reasoningTokens: item.reasoningTokens,
      cacheReadTokens: item.cacheReadTokens,
      totalTokens: item.totalTokens,
      cacheHitRate:
        item.inputTokens > 0
          ? Math.min(1, Math.max(0, item.cacheReadTokens / item.inputTokens))
          : null,
      avgTokensPerSecond:
        item.tpsCount > 0 ? Math.round((item.tpsSum / item.tpsCount) * 10) / 10 : null,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);

  const finalBuckets =
    range === "all" && orderedBuckets.length > 30
      ? orderedBuckets.slice(-30)
      : orderedBuckets;

  return {
    range,
    totals: {
      requests: rows.length,
      sessionsCount: sessionSet.size,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      reasoningTokens: totalReasoning,
      cacheReadTokens: totalCacheRead,
      totalTokens: totalInput + totalOutput,
      cacheHitRate:
        totalInput > 0 ? Math.min(1, Math.max(0, totalCacheRead / totalInput)) : null,
      avgTokensPerSecond:
        globalTpsCount > 0 ? Math.round((globalTpsSum / globalTpsCount) * 10) / 10 : null,
    },
    buckets: finalBuckets,
    byModel,
    byPhase: [...phaseAccMap.values()],
  };
}

// ---- 检查点持久化 ----

export function upsertCheckpointSql(db: DatabaseSync, record: {
  id: string;
  sessionId: string;
  messageId: string | null;
  workspaceRoot: string;
  label: string;
  snapshots: StoredFileSnapshot[];
  reverted: boolean;
  createdAt: number;
}): WorkspaceCheckpoint {
  const existing = db.prepare("SELECT id FROM checkpoints WHERE id = ?").get(record.id);
  const json = JSON.stringify(record.snapshots);
  if (existing) {
    db
      .prepare("UPDATE checkpoints SET label = ?, snapshots_json = ?, reverted = ? WHERE id = ?")
      .run(record.label, json, record.reverted ? 1 : 0, record.id);
  } else {
    db
      .prepare(`
        INSERT INTO checkpoints (id, session_id, message_id, workspace_root, label, snapshots_json, reverted, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.id,
        record.sessionId,
        record.messageId,
        record.workspaceRoot,
        record.label,
        json,
        record.reverted ? 1 : 0,
        record.createdAt,
      );
  }
  return getCheckpointDetailSql(db, record.id)!.checkpoint;
}

export function listCheckpointsSql(db: DatabaseSync, sessionId: string): WorkspaceCheckpoint[] {
  const rows = db
    .prepare("SELECT * FROM checkpoints WHERE session_id = ? ORDER BY created_at ASC")
    .all(sessionId) as Array<Record<string, unknown>>;
  return rows.map((row) => rowToCheckpoint(row).checkpoint);
}

export function getCheckpointDetailSql(db: DatabaseSync, checkpointId: string): {
  checkpoint: WorkspaceCheckpoint;
  snapshots: StoredFileSnapshot[];
} | undefined {
  const row = db.prepare("SELECT * FROM checkpoints WHERE id = ?").get(checkpointId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToCheckpoint(row) : undefined;
}

export function markCheckpointRevertedSql(db: DatabaseSync, checkpointId: string): WorkspaceCheckpoint | undefined {
  db.prepare("UPDATE checkpoints SET reverted = 1 WHERE id = ?").run(checkpointId);
  return getCheckpointDetailSql(db, checkpointId)?.checkpoint;
}

