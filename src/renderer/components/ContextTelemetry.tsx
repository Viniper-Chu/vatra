import React, { useEffect, useMemo, useRef, useState } from "react";
import type { ModelDescriptor } from "../../shared/model-presets";
import type { ChatMessage, TurnUsage } from "../../shared/protocol";

interface ContextTelemetryProps {
  messages: ChatMessage[];
  model?: ModelDescriptor;
  isRunning: boolean;
  onOpenUsageAnalytics?: () => void;
}

export const ContextTelemetry: React.FC<ContextTelemetryProps> = ({
  messages,
  model,
  isRunning,
  onOpenUsageAnalytics,
}) => {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  const stats = useMemo(() => {
    const usages: TurnUsage[] = [];
    for (const m of messages) {
      if (m.role === "assistant" && m.usage) {
        usages.push(m.usage);
      }
    }
    const last = usages.at(-1) ?? null;
    const totalInput = usages.reduce((sum, u) => sum + u.inputTokens, 0);
    const totalOutput = usages.reduce((sum, u) => sum + u.outputTokens, 0);
    const speedSeries = usages
      .map((u) => u.tokensPerSecond)
      .filter((v): v is number => typeof v === "number" && v > 0);

    const contextLimit = model?.contextTokens ?? null;
    const latestContext = last?.inputTokens ?? 0;
    const ratio =
      contextLimit && contextLimit > 0 ? Math.min(1, Math.max(0, latestContext / contextLimit)) : null;

    return {
      turnsWithUsage: usages.length,
      last,
      totalInput,
      totalOutput,
      speedSeries,
      contextLimit,
      latestContext,
      ratio,
    };
  }, [messages, model]);

  const radius = 6.5;
  const circumference = 2 * Math.PI * radius;
  const visualRatio =
    stats.ratio !== null
      ? Math.max(stats.latestContext > 0 ? 0.06 : 0, stats.ratio)
      : stats.latestContext > 0
        ? 0.24
        : 0;
  const dashOffset = circumference * (1 - visualRatio);
  const ringStroke =
    stats.ratio !== null && stats.ratio >= 0.85
      ? "var(--danger)"
      : stats.ratio !== null && stats.ratio >= 0.65
        ? "var(--gold)"
        : "var(--accent)";

  const titleText =
    stats.ratio !== null
      ? `上下文占比 ${(stats.ratio * 100).toFixed(1)}% (${stats.latestContext.toLocaleString()} / ${stats.contextLimit?.toLocaleString()})`
      : stats.last
        ? `最近上下文 ${stats.latestContext.toLocaleString()} tokens`
        : "上下文与生成统计";

  const maxSpeed = stats.speedSeries.length ? Math.max(...stats.speedSeries) : 0;

  return (
    <div ref={wrapRef} style={{ position: "relative" }}>
      <button
        type="button"
        className="v-ghost-btn v-icon-btn"
        data-active={open ? "true" : "false"}
        title={titleText}
        aria-label="上下文与速率统计"
        onClick={() => setOpen((o) => !o)}
      >
        <svg width={17} height={17} viewBox="0 0 20 20" aria-hidden="true">
          <circle
            cx="10"
            cy="10"
            r={radius}
            fill="none"
            stroke="var(--border-composer)"
            strokeWidth="2.1"
          />
          {visualRatio > 0 ? (
            <circle
              cx="10"
              cy="10"
              r={radius}
              fill="none"
              stroke={ringStroke}
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              transform="rotate(-90 10 10)"
              style={{ transition: "stroke-dashoffset 240ms var(--ease-out-quart)" }}
            />
          ) : null}
          {isRunning ? <circle cx="10" cy="10" r="2.1" fill="var(--accent)" /> : null}
        </svg>
      </button>

      {open ? (
        <div
          className="v-popover v-telemetry-popover"
          data-origin="bottom-right"
          style={{ bottom: 36, right: 0, width: 292 }}
        >
          <div className="v-telemetry-head">
            <span className="v-telemetry-model">{model?.label ?? model?.id ?? "当前模型"}</span>
            <span className="v-tabular v-telemetry-cap">
              {stats.contextLimit
                ? `${stats.latestContext.toLocaleString()} / ${stats.contextLimit.toLocaleString()}`
                : stats.last
                  ? `${stats.latestContext.toLocaleString()} tokens`
                  : "尚无本轮数据"}
            </span>
          </div>

          {stats.contextLimit ? (
            <div className="v-telemetry-bar-track">
              <div
                className="v-telemetry-bar-fill"
                style={{
                  width: `${Math.min(100, (stats.ratio ?? 0) * 100).toFixed(1)}%`,
                  background: ringStroke,
                }}
              />
            </div>
          ) : null}

          <div className="v-grouped-panel" style={{ marginTop: 8 }}>
            <div className="v-grouped-row v-telemetry-row">
              <span className="v-grouped-label">最近输入 / 输出</span>
              <span className="v-tabular">
                {stats.last
                  ? `${stats.last.inputTokens.toLocaleString()} / ${stats.last.outputTokens.toLocaleString()}`
                  : "暂无"}
              </span>
            </div>

            {stats.last && stats.last.reasoningTokens > 0 ? (
              <div className="v-grouped-row v-telemetry-row">
                <span className="v-grouped-label">思考 Token</span>
                <span className="v-tabular">{stats.last.reasoningTokens.toLocaleString()}</span>
              </div>
            ) : null}

            {stats.last && stats.last.cacheHitRate !== null ? (
              <div className="v-grouped-row v-telemetry-row">
                <span className="v-grouped-label">KV 缓存命中</span>
                <span className="v-tabular">
                  {(stats.last.cacheHitRate * 100).toFixed(1)}% ({stats.last.cacheReadTokens.toLocaleString()})
                </span>
              </div>
            ) : null}

            {stats.last && (stats.last.tokensPerSecond !== null || stats.last.promptMs !== null) ? (
              <div className="v-grouped-row v-telemetry-row">
                <span className="v-grouped-label">速率 / 预填充</span>
                <span className="v-tabular">
                  {stats.last.tokensPerSecond !== null ? `${stats.last.tokensPerSecond} tok/s` : "--"}
                  {stats.last.promptMs !== null ? ` / ${stats.last.promptMs} ms` : ""}
                </span>
              </div>
            ) : null}

            <div className="v-grouped-row v-telemetry-row">
              <span className="v-grouped-label">本分支累计</span>
              <span className="v-tabular">
                {stats.turnsWithUsage > 0
                  ? `${stats.totalInput.toLocaleString()} 入 / ${stats.totalOutput.toLocaleString()} 出`
                  : "0 轮"}
              </span>
            </div>
          </div>

          {stats.speedSeries.length >= 2 && maxSpeed > 0 ? (
            <div className="v-telemetry-spark">
              <div className="v-telemetry-spark-head">
                <span>各轮生成速率</span>
                <span className="v-tabular">峰值 {maxSpeed} tok/s</span>
              </div>
              <svg width="100%" height="26" viewBox={`0 0 ${stats.speedSeries.length * 18} 26`} preserveAspectRatio="none">
                {stats.speedSeries.map((val, i) => {
                  const h = Math.max(4, Math.round((val / maxSpeed) * 22));
                  return (
                    <rect
                      key={i}
                      x={i * 18 + 3}
                      y={24 - h}
                      width={12}
                      height={h}
                      rx={3}
                      fill={i === stats.speedSeries.length - 1 ? "var(--accent)" : "var(--accent-soft)"}
                    />
                  );
                })}
              </svg>
            </div>
          ) : null}

          {onOpenUsageAnalytics ? (
            <div className="v-popover-subsec" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="v-popover-item"
                style={{ color: "var(--accent)", fontSize: 12, padding: "5px 8px" }}
                onClick={() => {
                  setOpen(false);
                  onOpenUsageAnalytics();
                }}
              >
                <span>查看全部模型用量与 Token…</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};
