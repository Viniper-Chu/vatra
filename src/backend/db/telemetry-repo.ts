import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  InteractionTelemetryInput,
  InteractionTelemetrySummary,
  InteractionTelemetryType,
} from "../../shared/protocol";
import { inTransaction } from "./transaction";

const ALLOWED_TELEMETRY_TYPES: ReadonlySet<InteractionTelemetryType> = new Set([
  "turn_completed",
  "file_link_jump",
  "inline_diff_toggle",
  "review_panel_open",
  "thinking_toggle",
  "feedback_up",
  "feedback_down",
]);

function safeJsonRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function recordInteractionTelemetrySql(
  db: DatabaseSync,
  input: InteractionTelemetryInput,
): { ok: true; feedback?: "up" | "down" | null } {
  const eventType = input.eventType;
  if (!ALLOWED_TELEMETRY_TYPES.has(eventType)) {
    throw new Error(`不支持的交互遥测事件类型：${String(eventType)}`);
  }
  const now = Date.now();
  const detail = input.detail ?? {};
  const id = `ie_${randomUUID()}`;

  return inTransaction(db, () => {
    db.prepare(
      `
        INSERT INTO interaction_events (id, event_type, session_id, message_id, detail_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `,
    ).run(
      id,
      eventType,
      input.sessionId ?? null,
      input.messageId ?? null,
      JSON.stringify(detail),
      now,
    );

    if ((eventType === "feedback_up" || eventType === "feedback_down") && input.messageId) {
      const nextFeedback: "up" | "down" | null =
        detail.clear === true ? null : eventType === "feedback_up" ? "up" : "down";
      db.prepare("UPDATE messages SET feedback = ?, updated_at = ? WHERE id = ?").run(
        nextFeedback,
        now,
        input.messageId,
      );
      return { ok: true as const, feedback: nextFeedback };
    }

    return { ok: true as const };
  });
}

export function queryInteractionTelemetrySummarySql(
  db: DatabaseSync,
  rangeDays = 14,
  nowMs = Date.now(),
): InteractionTelemetrySummary {
  const normalizedDays = Math.max(1, Math.min(365, Math.round(rangeDays || 14)));
  const cutoffMs = nowMs - normalizedDays * 24 * 60 * 60 * 1000;

  const rows = db
    .prepare(
      `
        SELECT id, event_type, session_id, message_id, detail_json, created_at
        FROM interaction_events
        WHERE created_at >= ?
        ORDER BY created_at DESC
        LIMIT 2000
      `,
    )
    .all(cutoffMs) as Array<Record<string, unknown>>;

  const countMap = new Map<InteractionTelemetryType, number>();
  let completedTurns = 0;
  let durationSum = 0;
  let durationCount = 0;
  let thinkingToggles = 0;
  let thinkingExpands = 0;
  let inlineDiffToggles = 0;
  let reviewPanelOpens = 0;
  let fileLinkJumps = 0;
  let feedbackUpCount = 0;
  let feedbackDownCount = 0;

  const recentEvents: InteractionTelemetrySummary["recentEvents"] = [];

  for (const row of rows) {
    const eventType = String(row.event_type) as InteractionTelemetryType;
    if (!ALLOWED_TELEMETRY_TYPES.has(eventType)) continue;
    const detail = safeJsonRecord(row.detail_json);
    countMap.set(eventType, (countMap.get(eventType) ?? 0) + 1);

    if (eventType === "turn_completed") {
      completedTurns += 1;
      const dur = Number(detail.durationMs);
      if (Number.isFinite(dur) && dur >= 0) {
        durationSum += dur;
        durationCount += 1;
      }
    } else if (eventType === "thinking_toggle") {
      thinkingToggles += 1;
      if (detail.expanded !== false) {
        thinkingExpands += 1;
      }
    } else if (eventType === "inline_diff_toggle") {
      inlineDiffToggles += 1;
    } else if (eventType === "review_panel_open") {
      reviewPanelOpens += 1;
    } else if (eventType === "file_link_jump") {
      fileLinkJumps += 1;
    } else if (eventType === "feedback_up" && detail.clear !== true) {
      feedbackUpCount += 1;
    } else if (eventType === "feedback_down" && detail.clear !== true) {
      feedbackDownCount += 1;
    }

    if (recentEvents.length < 30) {
      recentEvents.push({
        id: String(row.id),
        eventType,
        sessionId: row.session_id == null ? null : String(row.session_id),
        messageId: row.message_id == null ? null : String(row.message_id),
        detail,
        createdAt: Number(row.created_at),
      });
    }
  }

  const eventsByType = [...countMap.entries()]
    .map(([eventType, count]) => ({ eventType, count }))
    .sort((a, b) => b.count - a.count);

  return {
    rangeDays: normalizedDays,
    totalEvents: rows.length,
    completedTurns,
    avgTurnDurationMs: durationCount > 0 ? Math.round(durationSum / durationCount) : null,
    thinkingToggles,
    thinkingExpandRate:
      completedTurns > 0 ? Number((thinkingExpands / completedTurns).toFixed(3)) : null,
    inlineDiffToggles,
    reviewPanelOpens,
    fileLinkJumps,
    feedbackUpCount,
    feedbackDownCount,
    eventsByType,
    recentEvents,
  };
}
