import React, { useCallback, useEffect, useState } from "react";
import type {
  DiscoveredContextRuleItem,
  InteractionTelemetrySummary,
  MemoryEntryItem,
  MemoryEntryType,
  MemoryScope,
  UsageAnalyticsSummary,
  UsageRangeKey,
} from "../../../shared/protocol";
import { ArrowRightMiniIcon, CloseIcon, DownloadExportIcon, PlusIcon, RefreshIcon } from "../Icons";
import { errorMessage } from "../../../shared/errors";

export interface MemorySettingsCallbacks {
  onListMemories: (params: { workspaceDir?: string | null; projectId?: string | null }) => Promise<{
    globalEntries: MemoryEntryItem[];
    projectEntries: MemoryEntryItem[];
    ruleFiles: DiscoveredContextRuleItem[];
    memoryRootDir: string;
    projectMemoryDir: string | null;
  }>;
  onSaveMemory: (params: {
    scope: MemoryScope;
    workspaceDir?: string | null;
    projectId?: string | null;
    slug?: string;
    type: MemoryEntryType;
    name: string;
    description: string;
    content: string;
  }) => Promise<{
    entry: MemoryEntryItem;
    globalEntries: MemoryEntryItem[];
    projectEntries: MemoryEntryItem[];
  }>;
  onDeleteMemory: (params: {
    scope: MemoryScope;
    slug: string;
    workspaceDir?: string | null;
    projectId?: string | null;
  }) => Promise<{
    deletedSlug: string;
    globalEntries: MemoryEntryItem[];
    projectEntries: MemoryEntryItem[];
  }>;
}

export interface MemorySettingsPaneProps extends MemorySettingsCallbacks {
  open: boolean;
  active: boolean;
  workspaceDir?: string | null;
  projectId?: string | null;
}

export const MemorySettingsPane: React.FC<MemorySettingsPaneProps> = ({
  open,
  active,
  workspaceDir,
  projectId,
  onListMemories,
  onSaveMemory,
  onDeleteMemory,
}) => {
  const [memoryScope, setMemoryScope] = useState<MemoryScope>("global");
  const [globalMemories, setGlobalMemories] = useState<MemoryEntryItem[]>([]);
  const [projectMemories, setProjectMemories] = useState<MemoryEntryItem[]>([]);
  const [ruleFiles, setRuleFiles] = useState<DiscoveredContextRuleItem[]>([]);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memType, setMemType] = useState<MemoryEntryType>("feedback");
  const [memSlug, setMemSlug] = useState("");
  const [memName, setMemName] = useState("");
  const [memDesc, setMemDesc] = useState("");
  const [memContent, setMemContent] = useState("");
  const [memNotice, setMemNotice] = useState<string | null>(null);
  const [memSaving, setMemSaving] = useState(false);

  const refreshMemories = useCallback(async () => {
    setMemoryLoading(true);
    try {
      const res = await onListMemories({ workspaceDir, projectId });
      setGlobalMemories(res.globalEntries);
      setProjectMemories(res.projectEntries);
      setRuleFiles(res.ruleFiles);
    } finally {
      setMemoryLoading(false);
    }
  }, [onListMemories, projectId, workspaceDir]);

  useEffect(() => {
    if (open && active) {
      void refreshMemories();
    }
  }, [active, open, refreshMemories]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <section className="v-settings-section">
        <div className="v-grouped-panel">
          <div className="v-grouped-row">
            <div>
              <div className="v-row-title">分层记忆与规则系统</div>
              <div className="v-row-desc">
                自动发现祖先/项目 AGENT.md，并维护全局/项目 MEMORY.md 长期主题档案
              </div>
            </div>
            <button
              type="button"
              className="v-calm-btn"
              disabled={memoryLoading}
              onClick={() => void refreshMemories()}
            >
              <RefreshIcon size={13} />
              <span>刷新</span>
            </button>
          </div>
        </div>
      </section>

      {/* 1. 已发现 AGENT.md 规则层次 */}
      <section className="v-settings-section">
        <h3 className="v-settings-section-title">已注入上下文规范文件（{ruleFiles.length}）</h3>
        {ruleFiles.length > 0 ? (
          <div className="v-grouped-panel">
            {ruleFiles.map((rf) => (
              <div key={rf.filePath} className="v-grouped-row">
                <div style={{ minWidth: 0 }}>
                  <div className="v-row-title">{rf.label}</div>
                  <div className="v-row-desc" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {rf.filePath}
                  </div>
                </div>
                <span className="v-usage-conn-tag v-tabular">{rf.charCount} 字</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="v-grouped-panel">
            <div className="v-grouped-row">
              <div className="v-row-desc">暂未检测到 ~/.vatra/AGENT.md 或工作区 AGENT.md 规范文件</div>
            </div>
          </div>
        )}
      </section>

      {/* 2. 全局 / 当前项目记忆条目 */}
      <section className="v-settings-section" style={{ gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <h3 className="v-settings-section-title" style={{ margin: 0 }}>记忆条目档案</h3>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <div className="v-segmented" role="group" aria-label="记忆作用域">
              <button
                type="button"
                className="v-segmented-item"
                data-active={memoryScope === "global" ? "true" : "false"}
                onClick={() => setMemoryScope("global")}
              >
                全局记忆 ({globalMemories.length})
              </button>
              <button
                type="button"
                className="v-segmented-item"
                data-active={memoryScope === "project" ? "true" : "false"}
                onClick={() => setMemoryScope("project")}
              >
                项目记忆 ({projectMemories.length})
              </button>
            </div>
            <button
              type="button"
              className="v-calm-btn"
              onClick={() => {
                setMemSlug("");
                setMemName("");
                setMemDesc("");
                setMemContent("");
                setMemNotice(null);
              }}
            >
              <PlusIcon size={13} />
              <span>新增条目</span>
            </button>
          </div>
        </div>

      <div style={{ display: "grid", gridTemplateColumns: "210px 1fr", gap: 12, alignItems: "start" }}>
        <div className="v-memory-list v-scroll">
          {(memoryScope === "global" ? globalMemories : projectMemories).length === 0 ? (
            <div style={{ padding: "14px 10px", fontSize: 12, color: "var(--text-muted)" }}>
              当前作用域暂无记忆条目
            </div>
          ) : (
            (memoryScope === "global" ? globalMemories : projectMemories).map((item) => (
              <div key={item.id} className="v-memory-item" data-active={memSlug === item.slug ? "true" : "false"}>
                <button
                  type="button"
                  className="v-ghost-btn v-memory-pick"
                  onClick={() => {
                    setMemSlug(item.slug);
                    setMemType(item.type);
                    setMemName(item.name);
                    setMemDesc(item.description);
                    setMemContent(item.content);
                    setMemNotice(null);
                  }}
                >
                  <span style={{ fontWeight: 500, fontSize: 12.5 }}>{item.name}</span>
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    [{item.type}] {item.description}
                  </span>
                </button>
                <button
                  type="button"
                  className="v-ghost-btn v-icon-btn"
                  style={{ width: 22, height: 22 }}
                  data-tip="删除此记忆"
                  aria-label="删除记忆"
                  onClick={async () => {
                    const next = await onDeleteMemory({
                      scope: item.scope,
                      slug: item.slug,
                      workspaceDir,
                      projectId,
                    });
                    setGlobalMemories(next.globalEntries);
                    setProjectMemories(next.projectEntries);
                    if (memSlug === item.slug) {
                      setMemSlug("");
                      setMemName("");
                      setMemDesc("");
                      setMemContent("");
                    }
                  }}
                >
                  <CloseIcon size={11} />
                </button>
              </div>
            ))
          )}
        </div>

        <div className="v-memory-editor-card">
          <div style={{ display: "grid", gridTemplateColumns: "1fr 120px", gap: 8 }}>
            <input
              className="v-input"
              placeholder="记忆标题（例如：数学解答格式偏好）"
              value={memName}
              onChange={(e) => setMemName(e.target.value)}
            />
            <select
              className="v-select-inline"
              value={memType}
              onChange={(e) => setMemType(e.target.value as MemoryEntryType)}
            >
              <option value="feedback">feedback 纠偏</option>
              <option value="user">user 习惯</option>
              <option value="project">project 项目</option>
              <option value="reference">reference 参考</option>
            </select>
          </div>
          <input
            className="v-input"
            placeholder="一行索引说明（供 MEMORY.md 快速召回）"
            value={memDesc}
            onChange={(e) => setMemDesc(e.target.value)}
          />
          <textarea
            className="v-textarea"
            style={{ minHeight: 96, border: "1px solid var(--border-hairline)", borderRadius: 8, padding: 8, fontSize: 13 }}
            placeholder="记忆详细正文（Markdown）…"
            value={memContent}
            onChange={(e) => setMemContent(e.target.value)}
          />
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 12, color: memNotice ? "var(--accent)" : "var(--text-muted)" }}>
              {memNotice ?? (memoryScope === "project" && !workspaceDir && !projectId ? "当前未绑定目录或项目，建议改用全局记忆" : "自动维护对应作用域 MEMORY.md 索引")}
            </span>
            <button
              type="button"
              className="v-primary-btn"
              disabled={memSaving || !memName.trim() || !memContent.trim()}
              onClick={async () => {
                setMemSaving(true);
                setMemNotice(null);
                try {
                  const res = await onSaveMemory({
                    scope: memoryScope,
                    workspaceDir,
                    projectId,
                    slug: memSlug || undefined,
                    type: memType,
                    name: memName.trim(),
                    description: memDesc.trim(),
                    content: memContent.trim(),
                  });
                  setGlobalMemories(res.globalEntries);
                  setProjectMemories(res.projectEntries);
                  setMemSlug(res.entry.slug);
                  setMemNotice(`已写入 ${res.entry.slug}.md 并更新 MEMORY.md`);
                } catch (err) {
                  setMemNotice(errorMessage(err, "保存失败"));
                } finally {
                  setMemSaving(false);
                }
              }}
            >
              {memSaving ? "保存中…" : "保存记忆"}
            </button>
          </div>
        </div>
      </div>
      </section>
    </div>
  );
};

const USAGE_RANGES: Array<{ id: UsageRangeKey; label: string }> = [
  { id: "1d", label: "今日" },
  { id: "7d", label: "近 7 天" },
  { id: "30d", label: "近 30 天" },
  { id: "all", label: "全部" },
];

const PHASE_LABELS: Record<"single" | "plan" | "execute", string> = {
  single: "单模型直答",
  plan: "规划阶段",
  execute: "执行阶段",
};

function formatCompactTokens(val: number): string {
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 10_000) return `${(val / 1_000).toFixed(1)}K`;
  return val.toLocaleString();
}

export interface UsageSettingsPaneProps {
  open: boolean;
  active: boolean;
  onQueryUsage: (range: UsageRangeKey) => Promise<UsageAnalyticsSummary>;
  onQueryTelemetry?: (rangeDays?: number) => Promise<InteractionTelemetrySummary>;
}

export const UsageSettingsPane: React.FC<UsageSettingsPaneProps> = ({
  open,
  active,
  onQueryUsage,
  onQueryTelemetry,
}) => {
  const [usageRange, setUsageRange] = useState<UsageRangeKey>("7d");
  const [usageData, setUsageData] = useState<UsageAnalyticsSummary | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [telemetryData, setTelemetryData] = useState<InteractionTelemetrySummary | null>(null);
  const [exportCopied, setExportCopied] = useState(false);

  const fetchUsage = useCallback(
    async (range: UsageRangeKey) => {
      setUsageLoading(true);
      try {
        const days = range === "1d" ? 1 : range === "30d" ? 30 : range === "all" ? 365 : 7;
        const [usageRes, telemetryRes] = await Promise.all([
          onQueryUsage(range),
          onQueryTelemetry ? onQueryTelemetry(days).catch(() => null) : Promise.resolve(null),
        ]);
        setUsageData(usageRes);
        if (telemetryRes) setTelemetryData(telemetryRes);
      } finally {
        setUsageLoading(false);
      }
    },
    [onQueryUsage, onQueryTelemetry],
  );

  useEffect(() => {
    if (open && active) {
      void fetchUsage(usageRange);
    }
  }, [open, active, usageRange, fetchUsage]);

  const bucketMaxTotal = usageData
    ? Math.max(
        1,
        ...usageData.buckets.map((b) => b.uncachedInputTokens + b.cacheReadTokens + b.outputTokens),
      )
    : 1;
  const maxModelTotal = usageData?.byModel[0]?.totalTokens || 1;

  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
        <div>
          <div style={{ fontWeight: 500 }}>模型用量与 Token 统计</div>
          <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
            基于本机 SQLite 真实请求记录汇总（输入、KV 缓存与生成消耗）
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <div className="v-segmented" role="group" aria-label="统计时间范围">
            {USAGE_RANGES.map((r) => (
              <button
                key={r.id}
                type="button"
                className="v-segmented-item"
                style={{ padding: "3.5px 9px", fontSize: 12 }}
                data-active={usageRange === r.id ? "true" : "false"}
                onClick={() => setUsageRange(r.id)}
              >
                {r.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            disabled={usageLoading}
            title="刷新统计"
            aria-label="刷新用量统计"
            onClick={() => void fetchUsage(usageRange)}
          >
            <RefreshIcon size={13} />
          </button>
        </div>
      </div>

      {/* 核心指标概览卡 */}
      <div className="v-usage-kpis">
        <div className="v-usage-card">
          <span className="v-usage-card-label">总消耗 Token</span>
          <span className="v-usage-card-val v-tabular">
            {usageData ? formatCompactTokens(usageData.totals.totalTokens) : "--"}
          </span>
          <span className="v-usage-card-sub v-tabular">
            {usageData
              ? `入 ${formatCompactTokens(usageData.totals.inputTokens)} / 出 ${formatCompactTokens(usageData.totals.outputTokens)}`
              : "统计中…"}
          </span>
        </div>

        <div className="v-usage-card">
          <span className="v-usage-card-label">KV 缓存命中率</span>
          <span className="v-usage-card-val v-tabular">
            {usageData?.totals.cacheHitRate !== null && usageData?.totals.cacheHitRate !== undefined
              ? `${(usageData.totals.cacheHitRate * 100).toFixed(1)}%`
              : "--"}
          </span>
          <span className="v-usage-card-sub v-tabular">
            {usageData
              ? `复用 ${formatCompactTokens(usageData.totals.cacheReadTokens)}`
              : "尚无数据"}
          </span>
        </div>

        <div className="v-usage-card">
          <span className="v-usage-card-label">深度思考 Token</span>
          <span className="v-usage-card-val v-tabular">
            {usageData ? formatCompactTokens(usageData.totals.reasoningTokens) : "--"}
          </span>
          <span className="v-usage-card-sub v-tabular">含规划与执行思考</span>
        </div>

        <div className="v-usage-card">
          <span className="v-usage-card-label">模型调用次数</span>
          <span className="v-usage-card-val v-tabular">
            {usageData ? `${usageData.totals.requests}` : "--"}
          </span>
          <span className="v-usage-card-sub v-tabular">
            {usageData
              ? `${usageData.totals.sessionsCount} 对话${usageData.totals.avgTokensPerSecond !== null ? ` / ${usageData.totals.avgTokensPerSecond} tok/s` : ""}`
              : "统计中…"}
          </span>
        </div>
      </div>

      {/* 堆叠柱状趋势图 */}
      <div className="v-usage-chart-card">
        <div className="v-usage-chart-head">
          <span style={{ fontWeight: 500, fontSize: 13 }}>Token 消耗趋势</span>
          <div className="v-usage-legend">
            <span className="v-usage-legend-item">
              <span className="v-usage-dot" style={{ background: "var(--accent)" }} />
              <span>未缓存输入</span>
            </span>
            <span className="v-usage-legend-item">
              <span className="v-usage-dot" style={{ background: "var(--success)" }} />
              <span>缓存读取</span>
            </span>
            <span className="v-usage-legend-item">
              <span className="v-usage-dot" style={{ background: "var(--gold)" }} />
              <span>模型输出</span>
            </span>
          </div>
        </div>

        {usageData && usageData.buckets.length > 0 && usageData.totals.totalTokens > 0 ? (
          <div className="v-usage-bars">
            {usageData.buckets.map((b, i) => {
              const totalBar = b.uncachedInputTokens + b.cacheReadTokens + b.outputTokens;
              const totalPct = totalBar > 0 ? Math.max(5, Math.round((totalBar / bucketMaxTotal) * 100)) : 0;
              const outPct = totalBar > 0 ? Math.round((b.outputTokens / totalBar) * 100) : 0;
              const cachePct = totalBar > 0 ? Math.round((b.cacheReadTokens / totalBar) * 100) : 0;
              const uncachedPct = Math.max(0, 100 - outPct - cachePct);
              const showLabel =
                usageData.buckets.length <= 12 ||
                i === 0 ||
                i === usageData.buckets.length - 1 ||
                i % Math.ceil(usageData.buckets.length / 6) === 0;
              return (
                <div
                  key={b.dateKey}
                  className="v-usage-bar-col"
                  title={`${b.label}\n请求 ${b.requests} 次\n未缓存输入 ${b.uncachedInputTokens.toLocaleString()}\n缓存读取 ${b.cacheReadTokens.toLocaleString()}\n输出 ${b.outputTokens.toLocaleString()}`}
                >
                  <div className="v-usage-bar-track">
                    {totalPct > 0 ? (
                      <div className="v-usage-bar-stack" style={{ height: `${totalPct}%` }}>
                        {uncachedPct > 0 ? (
                          <div
                            className="v-usage-bar-seg"
                            style={{ height: `${uncachedPct}%`, background: "var(--accent)" }}
                          />
                        ) : null}
                        {cachePct > 0 ? (
                          <div
                            className="v-usage-bar-seg"
                            style={{ height: `${cachePct}%`, background: "var(--success)" }}
                          />
                        ) : null}
                        {outPct > 0 ? (
                          <div
                            className="v-usage-bar-seg"
                            style={{ height: `${outPct}%`, background: "var(--gold)" }}
                          />
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <span className="v-usage-bar-label v-tabular">{showLabel ? b.label : ""}</span>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="v-usage-empty">当前时间段内暂无消耗记录</div>
        )}
      </div>

      {/* 协同阶段分摊 */}
      {usageData ? (
        <div className="v-usage-phases">
          {usageData.byPhase.map((p) => (
            <div key={p.phase} className="v-usage-phase-chip">
              <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                {PHASE_LABELS[p.phase]}
              </span>
              <span className="v-tabular" style={{ fontSize: 12.5, fontWeight: 500 }}>
                {p.requests} 次 / {formatCompactTokens(p.totalTokens)}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {/* 按模型消耗明细 */}
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ fontWeight: 500, fontSize: 13 }}>按模型使用明细</div>
        {usageData && usageData.byModel.length > 0 ? (
          <div className="v-grouped-panel">
            {usageData.byModel.map((row) => {
              const pct = Math.max(4, Math.round((row.totalTokens / maxModelTotal) * 100));
              return (
                <div key={row.key} className="v-usage-model-row">
                  <div className="v-usage-model-top">
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                      <span style={{ fontWeight: 600, fontSize: 13 }}>{row.modelLabel}</span>
                      <span className="v-usage-conn-tag">{row.connectionName}</span>
                      {row.planRequests > 0 || row.executeRequests > 0 ? (
                        <span className="v-usage-role-tags v-tabular">
                          <span>规划 {row.planRequests}</span>
                          <ArrowRightMiniIcon size={10} />
                          <span>执行 {row.executeRequests}</span>
                        </span>
                      ) : null}
                    </span>
                    <span className="v-tabular" style={{ fontWeight: 600, fontSize: 13 }}>
                      {row.totalTokens.toLocaleString()} tokens
                    </span>
                  </div>

                  <div className="v-telemetry-bar-track" style={{ marginTop: 2 }}>
                    <div
                      className="v-telemetry-bar-fill"
                      style={{ width: `${pct}%`, background: "var(--accent)" }}
                    />
                  </div>

                  <div className="v-usage-model-meta v-tabular">
                    <span>
                      {row.requests} 次调用 / 输入 {row.inputTokens.toLocaleString()} / 输出 {row.outputTokens.toLocaleString()}
                    </span>
                    <span>
                      {row.reasoningTokens > 0 ? `思考 ${row.reasoningTokens.toLocaleString()} / ` : ""}
                      {row.cacheHitRate !== null ? `缓存 ${(row.cacheHitRate * 100).toFixed(1)}%` : "无缓存统计"}
                      {row.avgTokensPerSecond !== null ? ` / ${row.avgTokensPerSecond} tok/s` : ""}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="v-grouped-panel" style={{ padding: "18px 14px", textAlign: "center", color: "var(--text-muted)", fontSize: 12.5 }}>
            当前范围内还没有模型调用统计数据，发出任意对话后将自动累计。
          </div>
        )}
      </div>

      {/* 本地交互体验诊断与优化导出 */}
      {onQueryTelemetry ? (
        <div className="v-telemetry-diag-card">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <div>
              <div style={{ fontWeight: 500, fontSize: 13 }}>交互体验诊断摘要</div>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                记录于本机 SQLite（绝不上传云端），供日常使用后定位输出排版与交互瓶颈
              </div>
            </div>
            <button
              type="button"
              className="v-ghost-btn"
              style={{ padding: "4px 10px", fontSize: 12 }}
              disabled={!telemetryData}
              onClick={() => {
                if (!telemetryData) return;
                const payload = JSON.stringify(
                  { exportedAt: new Date().toISOString(), usageRange, usageData, telemetryData },
                  null,
                  2,
                );
                void navigator.clipboard.writeText(payload);
                const blob = new Blob([payload], { type: "application/json" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `vatra-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
                a.click();
                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                setExportCopied(true);
                window.setTimeout(() => setExportCopied(false), 1800);
              }}
            >
              <DownloadExportIcon size={13} />
              <span>{exportCopied ? "已导出并复制 JSON" : "导出优化分析 JSON"}</span>
            </button>
          </div>

          <div className="v-telemetry-diag-grid v-tabular">
            <div className="v-telemetry-diag-stat">
              <span className="v-telemetry-diag-k">完成输出轮次</span>
              <span className="v-telemetry-diag-v">{telemetryData ? telemetryData.completedTurns : "--"}</span>
            </div>
            <div className="v-telemetry-diag-stat">
              <span className="v-telemetry-diag-k">平均轮次耗时</span>
              <span className="v-telemetry-diag-v">
                {telemetryData?.avgTurnDurationMs !== null && telemetryData?.avgTurnDurationMs !== undefined
                  ? `${(telemetryData.avgTurnDurationMs / 1000).toFixed(1)}s`
                  : "--"}
              </span>
            </div>
            <div className="v-telemetry-diag-stat">
              <span className="v-telemetry-diag-k">思考展开率</span>
              <span className="v-telemetry-diag-v">
                {telemetryData?.thinkingExpandRate !== null && telemetryData?.thinkingExpandRate !== undefined
                  ? `${Math.round(telemetryData.thinkingExpandRate * 100)}%`
                  : "--"}
              </span>
            </div>
            <div className="v-telemetry-diag-stat">
              <span className="v-telemetry-diag-k">Diff / 审查查看</span>
              <span className="v-telemetry-diag-v">
                {telemetryData ? telemetryData.inlineDiffToggles + telemetryData.reviewPanelOpens : "--"}
              </span>
            </div>
            <div className="v-telemetry-diag-stat">
              <span className="v-telemetry-diag-k">路径跳转 / 满意率</span>
              <span className="v-telemetry-diag-v">
                {telemetryData
                  ? `${telemetryData.fileLinkJumps} 次 / +${telemetryData.feedbackUpCount} -${telemetryData.feedbackDownCount}`
                  : "--"}
              </span>
            </div>
          </div>
        </div>
      ) : null}
    </section>
);
};
