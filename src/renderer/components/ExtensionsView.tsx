import React, { useMemo, useState } from "react";
import type { DiscoveredSkillItem } from "../../shared/protocol";
import { ExtensionsPuzzleIcon, RefreshIcon } from "./Icons";

interface ExtensionsViewProps {
  skills: DiscoveredSkillItem[];
  loading: boolean;
  workspaceDir: string | null;
  onRefresh: () => Promise<void>;
  onBackToChat: () => void;
}

const SCOPE_LABELS: Record<DiscoveredSkillItem["scope"], string> = {
  builtin: "应用内置",
  workspace: "工作区项目",
  user: "本机全局",
};

export const ExtensionsView: React.FC<ExtensionsViewProps> = ({
  skills,
  loading,
  workspaceDir,
  onRefresh,
  onBackToChat,
}) => {
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [skills, query]);

  return (
    <div className="v-subpage v-scroll">
      <div className="v-subpage-inner">
        <div className="v-subpage-head">
          <div>
            <h1 className="v-subpage-title">技能与插件</h1>
            <p className="v-subpage-sub">
              自动发现应用内置{workspaceDir ? "与当前工作目录" : ""}下的 Skill 规范清单（阶段 4 将开放单技能启停与 MCP 配置）
            </p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button type="button" className="v-ghost-btn" style={{ padding: "6px 11px", fontSize: 13 }} onClick={onBackToChat}>
              返回对话
            </button>
            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              disabled={loading}
              title="重新扫描本地技能"
              aria-label="重新扫描本地技能"
              onClick={() => void onRefresh()}
            >
              <RefreshIcon size={15} />
            </button>
          </div>
        </div>

        <input
          className="v-input"
          value={query}
          placeholder="筛选技能名称或描述…"
          onChange={(e) => setQuery(e.target.value)}
        />

        {filtered.length === 0 ? (
          <div className="v-grouped-panel v-subpage-empty">
            <ExtensionsPuzzleIcon size={26} />
            <div style={{ fontWeight: 500, fontSize: 14, color: "var(--text-primary)" }}>
              {loading ? "正在扫描本地技能目录…" : "未匹配到符合条件的技能"}
            </div>
            <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
              可在项目目录的 skills/ 或 .vatre/skills/ 下添加带有 SKILL.md 的技能包
            </div>
          </div>
        ) : (
          <div className="v-ext-grid">
            {filtered.map((sk) => (
              <div key={sk.id} className="v-ext-card">
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontWeight: 600, fontSize: 13.5, color: "var(--text-primary)" }}>
                    {sk.name}
                  </span>
                  <span className="v-usage-conn-tag">{SCOPE_LABELS[sk.scope]}</span>
                </div>
                <div className="v-ext-desc">{sk.description}</div>
                <div className="v-ext-path" title={sk.filePath}>
                  {sk.filePath}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
