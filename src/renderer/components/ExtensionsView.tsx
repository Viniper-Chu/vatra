import React, { useEffect, useMemo, useState } from "react";
import type {
  CustomSlashCommandItem,
  DiscoveredSkillItem,
  McpServerConfig,
  McpTransport,
  QuestionBankHit,
} from "../../shared/protocol";
import {
  CheckIcon,
  CloseIcon,
  ExtensionsPuzzleIcon,
  FolderIcon,
  PlusIcon,
  RefreshIcon,
  SearchGlassIcon,
  SlashCommandIcon,
} from "./Icons";

interface ExtensionsViewProps {
  skills: DiscoveredSkillItem[];
  mcpServers: McpServerConfig[];
  questionBankDirs: string[];
  loading: boolean;
  workspaceDir: string | null;
  onRefresh: () => Promise<void>;
  onToggleSkill: (skillPath: string, enabled: boolean) => Promise<void>;
  onReadRule: (
    workspaceDir: string | null,
  ) => Promise<{ filePath: string | null; content: string; exists: boolean }>;
  onSaveRuleOrSkill: (input: {
    targetKind: "rule" | "skill";
    workspaceDir: string;
    name?: string;
    description?: string;
    content: string;
  }) => Promise<string>;
  onSaveMcp: (input: {
    id?: string;
    name: string;
    description?: string;
    transport: McpTransport;
    command?: string;
    args?: string[];
    url?: string;
    enabled: boolean;
  }) => Promise<McpServerConfig>;
  onDeleteMcp: (id: string) => Promise<void>;
  onProbeMcp: (id: string) => Promise<McpServerConfig>;
  onUpdateQuestionBankDirs: (dirs: string[]) => void;
  onPickDirectory: () => Promise<string | null>;
  onBindDirectoryQuick: () => Promise<void>;
  onSearchQuestionBank: (
    query: string,
  ) => Promise<{ hits: QuestionBankHit[]; searchedDirs: string[] }>;
  customCommands?: CustomSlashCommandItem[];
  onSaveCustomCommand?: (input: {
    scope: "workspace" | "user";
    workspaceDir?: string | null;
    name: string;
    description?: string;
    argumentHint?: string;
    content: string;
  }) => Promise<void>;
  onDeleteCustomCommand?: (input: {
    scope: "workspace" | "user";
    workspaceDir?: string | null;
    name: string;
  }) => Promise<void>;
  onBackToChat: () => void;
}

type ExtensionsTab = "skills" | "commands" | "mcp" | "rules";

interface McpPresetSpec {
  id: string;
  name: string;
  description: string;
  transport: McpTransport;
  command: string;
  args: string[];
}

const MCP_PRESETS: McpPresetSpec[] = [
  {
    id: "preset-cua-driver",
    name: "cua-driver 桌面操控",
    description: "通过 macOS 辅助功能树与桌面 GUI 操作执行自动化任务",
    transport: "stdio",
    command: "cua-driver",
    args: ["mcp"],
  },
  {
    id: "preset-chrome-devtools",
    name: "Chrome DevTools 网页调试",
    description: "连接本机 Chrome DevTools 检查页面元素、控制台与网络请求",
    transport: "stdio",
    command: "npx",
    args: ["-y", "chrome-devtools-mcp@latest"],
  },
  {
    id: "preset-github",
    name: "GitHub 仓库助手",
    description: "读取与检索 GitHub 仓库代码、Issue 与 PR 状态",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
  },
  {
    id: "preset-filesystem",
    name: "Filesystem 目录扩展",
    description: "按白名单目录授权读写指定外部本地文件夹",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
  },
  {
    id: "preset-git",
    name: "Git 仓库分析",
    description: "读取 Git 提交记录、分支状态与结构化差异",
    transport: "stdio",
    command: "uvx",
    args: ["mcp-server-git"],
  },
  {
    id: "preset-sqlite",
    name: "SQLite 数据查询",
    description: "只读与查询本地 SQLite 数据库表结构和统计记录",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sqlite"],
  },
];

const SCOPE_LABELS: Record<DiscoveredSkillItem["scope"], string> = {
  builtin: "应用内置",
  workspace: "工作区项目",
  user: "本机全局",
};

export const ExtensionsView: React.FC<ExtensionsViewProps> = ({
  skills,
  mcpServers,
  questionBankDirs,
  loading,
  workspaceDir,
  onRefresh,
  onToggleSkill,
  onReadRule,
  onSaveRuleOrSkill,
  onSaveMcp,
  onDeleteMcp,
  onProbeMcp,
  onUpdateQuestionBankDirs,
  onPickDirectory,
  onBindDirectoryQuick,
  onSearchQuestionBank,
  customCommands = [],
  onSaveCustomCommand,
  onDeleteCustomCommand,
  onBackToChat,
}) => {
  const [tab, setTab] = useState<ExtensionsTab>("skills");
  const [query, setQuery] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 新建工作区技能表单
  const [creatingSkill, setCreatingSkill] = useState(false);
  const [newSkillName, setNewSkillName] = useState("");
  const [newSkillDesc, setNewSkillDesc] = useState("");
  const [newSkillBody, setNewSkillBody] = useState("");

  // 添加自定义 MCP 表单
  const [addingMcp, setAddingMcp] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<McpTransport>("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgsText, setMcpArgsText] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpDesc, setMcpDesc] = useState("");

  // 工作区规则编辑
  const [rulePath, setRulePath] = useState<string | null>(null);
  const [ruleContent, setRuleContent] = useState("");
  const [ruleDirty, setRuleDirty] = useState(false);

  // 本地题库查重测试台
  const [qbQuery, setQbQuery] = useState("");
  const [qbHits, setQbHits] = useState<QuestionBankHit[]>([]);
  const [qbSearchedDirs, setQbSearchedDirs] = useState<string[]>([]);
  const [qbSearched, setQbSearched] = useState(false);

  // 自定义 /指令模板编辑状态
  const [editingCmd, setEditingCmd] = useState(false);
  const [cmdScope, setCmdScope] = useState<"workspace" | "user">("workspace");
  const [cmdName, setCmdName] = useState("");
  const [cmdDesc, setCmdDesc] = useState("");
  const [cmdArgHint, setCmdArgHint] = useState("");
  const [cmdBody, setCmdBody] = useState("");

  useEffect(() => {
    if (tab !== "rules") return;
    let alive = true;
    void onReadRule(workspaceDir).then((res) => {
      if (!alive) return;
      setRulePath(res.filePath);
      setRuleContent(res.content);
      setRuleDirty(false);
    });
    return () => {
      alive = false;
    };
  }, [tab, workspaceDir, onReadRule]);

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(
      (s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
    );
  }, [skills, query]);

  const handleCreateSkill = async () => {
    if (!workspaceDir) return;
    if (!newSkillName.trim() || !newSkillBody.trim()) {
      setNotice("请填写工作区技能名称与执行说明正文。");
      return;
    }
    setBusyKey("create-skill");
    setNotice(null);
    try {
      const savedPath = await onSaveRuleOrSkill({
        targetKind: "skill",
        workspaceDir,
        name: newSkillName.trim(),
        description: newSkillDesc.trim() || "工作区自定义技能规范",
        content: newSkillBody,
      });
      setCreatingSkill(false);
      setNewSkillName("");
      setNewSkillDesc("");
      setNewSkillBody("");
      setNotice(`已写入技能文件：${savedPath}`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveNewMcp = async () => {
    if (!mcpName.trim()) {
      setNotice("请填写 MCP 服务名称。");
      return;
    }
    if (mcpTransport === "stdio" && !mcpCommand.trim()) {
      setNotice("stdio 模式请填写可执行命令。");
      return;
    }
    if (mcpTransport === "http" && !mcpUrl.trim()) {
      setNotice("HTTP 模式请填写服务端点 URL。");
      return;
    }
    setBusyKey("create-mcp");
    setNotice(null);
    try {
      const args = mcpArgsText
        .split(/\s+/u)
        .map((s) => s.trim())
        .filter(Boolean);
      const saved = await onSaveMcp({
        name: mcpName.trim(),
        description: mcpDesc.trim(),
        transport: mcpTransport,
        ...(mcpTransport === "stdio" ? { command: mcpCommand.trim(), args } : {}),
        ...(mcpTransport === "http" ? { url: mcpUrl.trim() } : {}),
        enabled: true,
      });
      setAddingMcp(false);
      setMcpName("");
      setMcpCommand("");
      setMcpArgsText("");
      setMcpUrl("");
      setMcpDesc("");
      await onProbeMcp(saved.id);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveRule = async () => {
    if (!workspaceDir) return;
    setBusyKey("save-rule");
    setNotice(null);
    try {
      const filePath = await onSaveRuleOrSkill({
        targetKind: "rule",
        workspaceDir,
        content: ruleContent,
      });
      setRulePath(filePath);
      setRuleDirty(false);
      setNotice(`已保存项目规则文件：${filePath}`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddQbDir = async () => {
    const dir = await onPickDirectory();
    if (!dir) return;
    if (!questionBankDirs.includes(dir)) {
      onUpdateQuestionBankDirs([...questionBankDirs, dir]);
    }
  };

  const filteredCommands = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return customCommands;
    return customCommands.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q) ||
        c.content.toLowerCase().includes(q),
    );
  }, [customCommands, query]);

  const handleSaveCommand = async () => {
    if (!onSaveCustomCommand) return;
    if (!cmdName.trim() || !cmdBody.trim()) {
      setNotice("请填写命令名称（不含斜杠）与指令模板正文。");
      return;
    }
    const targetScope = cmdScope === "workspace" && !workspaceDir ? "user" : cmdScope;
    setBusyKey("save-command");
    setNotice(null);
    try {
      await onSaveCustomCommand({
        scope: targetScope,
        workspaceDir,
        name: cmdName.trim().replace(/^\/+/u, ""),
        description: cmdDesc.trim(),
        argumentHint: cmdArgHint.trim(),
        content: cmdBody,
      });
      setEditingCmd(false);
      setCmdName("");
      setCmdDesc("");
      setCmdArgHint("");
      setCmdBody("");
      setNotice("已保存自定义斜杠指令模板，可直接在输入框输入 / 调用。");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleInstallPresetMcp = async (preset: McpPresetSpec) => {
    setBusyKey(preset.id);
    setNotice(null);
    try {
      await onSaveMcp({
        name: preset.name,
        description: preset.description,
        transport: preset.transport,
        command: preset.command,
        args: preset.args,
        enabled: true,
      });
      setNotice(`已添加 MCP 服务「${preset.name}」，可点击「测试探测」确认本机环境可用。`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunQbSearch = async () => {
    if (!qbQuery.trim()) return;
    setBusyKey("qb-search");
    setNotice(null);
    try {
      const res = await onSearchQuestionBank(qbQuery.trim());
      setQbHits(res.hits);
      setQbSearchedDirs(res.searchedDirs);
      setQbSearched(true);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="v-subpage v-scroll">
      <div className="v-subpage-inner">
        <div className="v-subpage-head">
          <div>
            <h1 className="v-subpage-title">能力扩展中心</h1>
            <p className="v-subpage-sub">
              统一管理工作区与全局 Skills、内置 SymPy 符号验算 / 外部 MCP 服务、项目规则与本地数学题库
            </p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className="v-ghost-btn"
              style={{ padding: "6px 11px", fontSize: 13 }}
              onClick={onBackToChat}
            >
              返回对话
            </button>
            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              disabled={loading}
              title="刷新技能与 MCP 状态"
              aria-label="刷新技能与 MCP 状态"
              onClick={() => void onRefresh()}
            >
              <RefreshIcon size={15} />
            </button>
          </div>
        </div>

        <div className="v-segmented" role="tablist" aria-label="扩展管理分类" style={{ alignSelf: "flex-start" }}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "skills"}
            className="v-segmented-item"
            data-active={tab === "skills" ? "true" : "false"}
            onClick={() => setTab("skills")}
          >
            技能 ({skills.filter((s) => s.enabled).length}/{skills.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "commands"}
            className="v-segmented-item"
            data-active={tab === "commands" ? "true" : "false"}
            onClick={() => setTab("commands")}
          >
            指令模板 ({customCommands.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "mcp"}
            className="v-segmented-item"
            data-active={tab === "mcp" ? "true" : "false"}
            onClick={() => setTab("mcp")}
          >
            MCP 工具服务 ({mcpServers.filter((m) => m.enabled).length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "rules"}
            className="v-segmented-item"
            data-active={tab === "rules" ? "true" : "false"}
            onClick={() => setTab("rules")}
          >
            项目规则与题库
          </button>
        </div>

        {notice ? (
          <div className="v-ext-notice">
            <span>{notice}</span>
            <button
              type="button"
              className="v-ghost-btn v-icon-btn"
              style={{ width: 22, height: 22 }}
              onClick={() => setNotice(null)}
            >
              <CloseIcon size={12} />
            </button>
          </div>
        ) : null}

        {tab === "skills" ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <input
                className="v-input"
                style={{ flex: 1, minWidth: 200 }}
                value={query}
                placeholder="筛选技能名称或描述…"
                onChange={(e) => setQuery(e.target.value)}
              />
              {workspaceDir ? (
                <button
                  type="button"
                  className="v-primary-btn"
                  style={{ padding: "7px 12px", fontSize: 13, whiteSpace: "nowrap", flexShrink: 0 }}
                  onClick={() => setCreatingSkill((c) => !c)}
                >
                  <PlusIcon size={13} />
                  <span>新建工作区技能</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="v-ghost-btn"
                  style={{ padding: "7px 12px", fontSize: 12.5, color: "var(--accent)", whiteSpace: "nowrap", flexShrink: 0 }}
                  onClick={() => void onBindDirectoryQuick()}
                >
                  <FolderIcon size={13} />
                  <span>绑定目录以新建技能</span>
                </button>
              )}
            </div>

            {creatingSkill && workspaceDir ? (
              <div className="v-grouped-panel" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ fontWeight: 600, fontSize: 13.5 }}>在 {workspaceDir}/.vatre/skills 中创建技能</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1.6fr", gap: 8 }}>
                  <input
                    className="v-input"
                    value={newSkillName}
                    placeholder="技能名称（如 math-proof-format）"
                    onChange={(e) => setNewSkillName(e.target.value)}
                  />
                  <input
                    className="v-input"
                    value={newSkillDesc}
                    placeholder="一句话描述适用场景"
                    onChange={(e) => setNewSkillDesc(e.target.value)}
                  />
                </div>
                <textarea
                  className="v-input v-scroll"
                  rows={4}
                  value={newSkillBody}
                  placeholder="编写该技能的操作规范、步骤与检查约束（Markdown）…"
                  onChange={(e) => setNewSkillBody(e.target.value)}
                />
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <button type="button" className="v-ghost-btn" style={{ padding: "5px 12px" }} onClick={() => setCreatingSkill(false)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="v-primary-btn"
                    style={{ padding: "5px 14px" }}
                    disabled={busyKey === "create-skill"}
                    onClick={() => void handleCreateSkill()}
                  >
                    {busyKey === "create-skill" ? "保存中…" : "写入 SKILL.md"}
                  </button>
                </div>
              </div>
            ) : null}

            {filteredSkills.length === 0 ? (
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
                {filteredSkills.map((sk) => (
                  <div key={sk.id} className="v-ext-card" data-disabled={sk.enabled ? "false" : "true"}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ fontWeight: 600, fontSize: 13.5, color: "var(--text-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {sk.name}
                      </span>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        <span className="v-usage-conn-tag">{SCOPE_LABELS[sk.scope]}</span>
                        <label className="v-switch" title={sk.enabled ? "已启用，点击停用" : "已停用，点击启用"}>
                          <input
                            type="checkbox"
                            checked={sk.enabled}
                            onChange={() => void onToggleSkill(sk.filePath, !sk.enabled)}
                          />
                          <span className="v-switch-track" />
                        </label>
                      </div>
                    </div>
                    <div className="v-ext-desc">{sk.description}</div>
                    <div className="v-ext-path" title={sk.filePath}>
                      {sk.filePath}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : null}

        {tab === "commands" ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <input
                className="v-input"
                style={{ flex: 1, minWidth: 200 }}
                value={query}
                placeholder="筛选指令模板名称、描述或内容…"
                onChange={(e) => setQuery(e.target.value)}
              />
              <button
                type="button"
                className="v-primary-btn"
                style={{ padding: "7px 12px", fontSize: 13, whiteSpace: "nowrap", flexShrink: 0 }}
                onClick={() => {
                  setCmdScope(workspaceDir ? "workspace" : "user");
                  setEditingCmd((c) => !c);
                }}
              >
                <PlusIcon size={13} />
                <span>新建指令模板</span>
              </button>
            </div>

            {editingCmd ? (
              <div className="v-grouped-panel" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 140px", gap: 8 }}>
                  <input
                    className="v-input"
                    value={cmdName}
                    placeholder="指令名（如 proof-check，输入时用 /proof-check）"
                    onChange={(e) => setCmdName(e.target.value)}
                  />
                  <select
                    className="v-input"
                    value={cmdScope}
                    onChange={(e) => setCmdScope(e.target.value as "workspace" | "user")}
                  >
                    <option value="workspace" disabled={!workspaceDir}>
                      工作区 .vatre
                    </option>
                    <option value="user">本机全局 ~/.vatre</option>
                  </select>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1.3fr 1fr", gap: 8 }}>
                  <input
                    className="v-input"
                    value={cmdDesc}
                    placeholder="简短描述（可选）"
                    onChange={(e) => setCmdDesc(e.target.value)}
                  />
                  <input
                    className="v-input"
                    value={cmdArgHint}
                    placeholder="参数占位提示（如 <题目或路径>）"
                    onChange={(e) => setCmdArgHint(e.target.value)}
                  />
                </div>
                <textarea
                  className="v-input v-scroll"
                  rows={5}
                  value={cmdBody}
                  placeholder="编写 Markdown 提示词模板正文，可用 $ARGUMENTS 接收斜杠后附带的输入内容…"
                  onChange={(e) => setCmdBody(e.target.value)}
                />
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <button
                    type="button"
                    className="v-ghost-btn"
                    style={{ padding: "5px 12px" }}
                    onClick={() => setEditingCmd(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="v-primary-btn"
                    style={{ padding: "5px 14px" }}
                    disabled={busyKey === "save-command"}
                    onClick={() => void handleSaveCommand()}
                  >
                    {busyKey === "save-command" ? "写入中…" : "保存指令模板"}
                  </button>
                </div>
              </div>
            ) : null}

            {filteredCommands.length === 0 ? (
              <div className="v-workbench-empty">
                <SlashCommandIcon size={22} />
                <div className="v-workbench-empty-title">暂无自定义斜杠指令模板</div>
                <div className="v-workbench-empty-sub">
                  将常用数学审题、讲义排版或工程规范保存为 `.vatre/commands/*.md`，即可在输入框键入 / 触发并自动展开 $ARGUMENTS。
                </div>
              </div>
            ) : (
              <div className="v-ext-grid">
                {filteredCommands.map((cmd) => (
                  <div key={`${cmd.scope}:${cmd.name}`} className="v-ext-card">
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ fontWeight: 600, fontSize: 13.5, color: "var(--text-primary)" }}>
                        /{cmd.name}
                      </span>
                      <span className="v-usage-conn-tag">
                        {cmd.scope === "workspace" ? "工作区 .vatre" : "全局 ~/.vatre"}
                      </span>
                    </div>
                    <div className="v-ext-desc">
                      {cmd.description || cmd.content.slice(0, 110)}
                    </div>
                    <div className="v-ext-path" title={cmd.filePath}>
                      {cmd.filePath}
                    </div>
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: "auto", paddingTop: 4 }}>
                      <button
                        type="button"
                        className="v-ghost-btn"
                        style={{ padding: "2px 8px", fontSize: 11.5, color: "var(--accent)" }}
                        onClick={() => {
                          setCmdScope(cmd.scope);
                          setCmdName(cmd.name);
                          setCmdDesc(cmd.description);
                          setCmdArgHint(cmd.argumentHint ?? "");
                          setCmdBody(cmd.content);
                          setEditingCmd(true);
                        }}
                      >
                        编辑
                      </button>
                      {onDeleteCustomCommand ? (
                        <button
                          type="button"
                          className="v-ghost-btn"
                          style={{ padding: "2px 8px", fontSize: 11.5, color: "var(--danger)" }}
                          onClick={() =>
                            void onDeleteCustomCommand({
                              scope: cmd.scope,
                              workspaceDir,
                              name: cmd.name,
                            })
                          }
                        >
                          删除
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : null}

        {tab === "mcp" ? (
          <>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                启用的 MCP 工具将直接挂载到智能体运行时工具集；支持内置引擎及标准 stdio / HTTP MCP
              </div>
              <button
                type="button"
                className="v-primary-btn"
                style={{ padding: "6px 12px", fontSize: 13 }}
                onClick={() => setAddingMcp((a) => !a)}
              >
                <PlusIcon size={13} />
                <span>添加 MCP 服务</span>
              </button>
            </div>

            <div className="v-grouped-panel" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--text-primary)" }}>
                常用本地与研发 MCP 快捷接入
              </div>
              <div className="v-mcp-preset-row">
                {MCP_PRESETS.map((preset) => {
                  const installed = mcpServers.some(
                    (s) =>
                      s.name === preset.name ||
                      (s.command === preset.command &&
                        JSON.stringify(s.args ?? []) === JSON.stringify(preset.args)),
                  );
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className="v-ghost-btn v-mcp-preset-chip"
                      disabled={installed || busyKey === preset.id}
                      title={preset.description}
                      onClick={() => void handleInstallPresetMcp(preset)}
                    >
                      <span>{preset.name}</span>
                      <span className="v-mcp-preset-tag">
                        {installed ? "已配置" : busyKey === preset.id ? "接入中…" : "+ 接入"}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {addingMcp ? (
              <div className="v-grouped-panel" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr", gap: 8 }}>
                  <input
                    className="v-input"
                    value={mcpName}
                    placeholder="服务名称（如 Local Doc Helper）"
                    onChange={(e) => setMcpName(e.target.value)}
                  />
                  <select
                    className="v-input"
                    value={mcpTransport}
                    onChange={(e) => setMcpTransport(e.target.value as McpTransport)}
                  >
                    <option value="stdio">stdio（本地子进程）</option>
                    <option value="http">http（JSON-RPC 端点）</option>
                  </select>
                </div>
                {mcpTransport === "stdio" ? (
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1.6fr", gap: 8 }}>
                    <input
                      className="v-input"
                      value={mcpCommand}
                      placeholder="可执行命令（如 python3 / node / npx）"
                      onChange={(e) => setMcpCommand(e.target.value)}
                    />
                    <input
                      className="v-input"
                      value={mcpArgsText}
                      placeholder="启动参数，空格分隔（如 -m my_mcp_server）"
                      onChange={(e) => setMcpArgsText(e.target.value)}
                    />
                  </div>
                ) : (
                  <input
                    className="v-input"
                    value={mcpUrl}
                    placeholder="HTTP MCP 端点 URL（如 http://127.0.0.1:8787/mcp）"
                    onChange={(e) => setMcpUrl(e.target.value)}
                  />
                )}
                <input
                  className="v-input"
                  value={mcpDesc}
                  placeholder="用途说明（可选）"
                  onChange={(e) => setMcpDesc(e.target.value)}
                />
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <button type="button" className="v-ghost-btn" style={{ padding: "5px 12px" }} onClick={() => setAddingMcp(false)}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="v-primary-btn"
                    style={{ padding: "5px 14px" }}
                    disabled={busyKey === "create-mcp"}
                    onClick={() => void handleSaveNewMcp()}
                  >
                    {busyKey === "create-mcp" ? "探测并保存中…" : "保存并探测工具"}
                  </button>
                </div>
              </div>
            ) : null}

            <div className="v-ext-grid">
              {mcpServers.map((srv) => {
                const isProbing = busyKey === `probe:${srv.id}`;
                return (
                  <div key={srv.id} className="v-ext-card" data-disabled={srv.enabled ? "false" : "true"}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <span style={{ fontWeight: 600, fontSize: 13.5, color: "var(--text-primary)", minWidth: 0, overflowWrap: "anywhere" }}>
                        {srv.name}
                      </span>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        <span className="v-usage-conn-tag">
                          {srv.transport === "builtin" ? "内置引擎" : srv.transport.toUpperCase()}
                        </span>
                        <label className="v-switch">
                          <input
                            type="checkbox"
                            checked={srv.enabled}
                            onChange={() =>
                              void onSaveMcp({
                                id: srv.id,
                                name: srv.name,
                                description: srv.description,
                                transport: srv.transport,
                                command: srv.command,
                                args: srv.args,
                                url: srv.url,
                                enabled: !srv.enabled,
                              })
                            }
                          />
                          <span className="v-switch-track" />
                        </label>
                      </div>
                    </div>

                    <div className="v-ext-desc">
                      {srv.description || (srv.transport === "stdio" ? `${srv.command ?? ""} ${(srv.args ?? []).join(" ")}` : srv.url)}
                    </div>

                    {srv.toolNames.length > 0 ? (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                        {srv.toolNames.map((t) => (
                          <span key={t} className="v-mcp-tool-pill">
                            {t}
                          </span>
                        ))}
                      </div>
                    ) : null}

                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, marginTop: "auto", paddingTop: 4 }}>
                      <span
                        style={{
                          fontSize: 11.5,
                          color: srv.lastStatus === "error" ? "var(--danger)" : "var(--text-muted)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={srv.lastMessage}
                      >
                        {srv.lastMessage || (srv.lastStatus === "ready" ? "已就绪" : "待探测")}
                      </span>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                        <button
                          type="button"
                          className="v-ghost-btn"
                          style={{ padding: "2px 8px", fontSize: 11.5, color: "var(--accent)" }}
                          disabled={isProbing}
                          onClick={async () => {
                            setBusyKey(`probe:${srv.id}`);
                            try {
                              await onProbeMcp(srv.id);
                            } finally {
                              setBusyKey(null);
                            }
                          }}
                        >
                          {isProbing ? "探测中…" : "测试探测"}
                        </button>
                        {srv.transport !== "builtin" ? (
                          <button
                            type="button"
                            className="v-ghost-btn"
                            style={{ padding: "2px 8px", fontSize: 11.5, color: "var(--danger)" }}
                            onClick={() => void onDeleteMcp(srv.id)}
                          >
                            删除
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        ) : null}

        {tab === "rules" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div className="v-grouped-panel" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>工作区项目规则 (AGENT.md)</div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {workspaceDir ? `目标文件：${rulePath ?? `${workspaceDir}/AGENT.md`}` : "当前未绑定本地目录，绑定后可查看与编辑项目规范"}
                  </div>
                </div>
                {workspaceDir ? (
                  <button
                    type="button"
                    className="v-primary-btn"
                    style={{ padding: "5px 13px", fontSize: 12.5, whiteSpace: "nowrap", flexShrink: 0 }}
                    disabled={!ruleDirty || busyKey === "save-rule"}
                    onClick={() => void handleSaveRule()}
                  >
                    <CheckIcon size={12} />
                    <span>{busyKey === "save-rule" ? "保存中…" : "保存规则"}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="v-primary-btn"
                    style={{ padding: "5px 13px", fontSize: 12.5, whiteSpace: "nowrap", flexShrink: 0 }}
                    onClick={() => void onBindDirectoryQuick()}
                  >
                    <FolderIcon size={12} />
                    <span>绑定目录</span>
                  </button>
                )}
              </div>

              {workspaceDir ? (
                <textarea
                  className="v-input v-scroll"
                  rows={6}
                  value={ruleContent}
                  placeholder="编写当前项目的数学排版规范、目录约束或工程准则，每次推理均会自动注入…"
                  onChange={(e) => {
                    setRuleContent(e.target.value);
                    setRuleDirty(true);
                  }}
                />
              ) : null}
            </div>

            <div className="v-grouped-panel" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 14 }}>本机数学题库目录与查重检索台</div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    支持 SQLite (.db / .sqlite)、TeX (.tex)、Markdown (.md) 与 JSON 题库目录，供 search_question_bank 工具实时检索
                  </div>
                </div>
                <button
                  type="button"
                  className="v-ghost-btn"
                  style={{
                    padding: "5px 11px",
                    fontSize: 12.5,
                    color: "var(--accent)",
                    background: "var(--accent-soft)",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                  }}
                  onClick={() => void handleAddQbDir()}
                >
                  <PlusIcon size={12} />
                  <span>添加题库目录</span>
                </button>
              </div>

              {questionBankDirs.length === 0 ? (
                <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                  尚未添加额外题库目录{workspaceDir ? `（当前仍会自动扫描工作区 ${workspaceDir}）` : ""}
                </div>
              ) : (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {questionBankDirs.map((dir) => (
                    <span key={dir} className="v-qb-dir-chip">
                      <FolderIcon size={12} />
                      <span title={dir}>{dir}</span>
                      <button
                        type="button"
                        className="v-ghost-btn v-icon-btn"
                        style={{ width: 18, height: 18 }}
                        title="移除此题库目录"
                        onClick={() => onUpdateQuestionBankDirs(questionBankDirs.filter((d) => d !== dir))}
                      >
                        <CloseIcon size={10} />
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input
                  className="v-input"
                  style={{ flex: 1 }}
                  value={qbQuery}
                  placeholder="输入题干条件或公式特征查重（如 2*ln(x)+exp(x) 单调区间 或 切线放缩）…"
                  onChange={(e) => setQbQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleRunQbSearch();
                    }
                  }}
                />
                <button
                  type="button"
                  className="v-primary-btn"
                  style={{ padding: "7px 13px", fontSize: 13 }}
                  disabled={!qbQuery.trim() || busyKey === "qb-search"}
                  onClick={() => void handleRunQbSearch()}
                >
                  <SearchGlassIcon size={13} />
                  <span>{busyKey === "qb-search" ? "检索中…" : "查重检索"}</span>
                </button>
              </div>

              {qbSearched ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    已检索 {qbSearchedDirs.length} 个目录，命中 {qbHits.length} 条记录
                  </div>
                  {qbHits.map((hit) => (
                    <div key={hit.id} className="v-qb-hit-card">
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <span style={{ fontWeight: 500, fontSize: 12.5, color: "var(--text-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {hit.sourcePath} ({hit.locator})
                        </span>
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                          {hit.visual ? <span className="v-qb-visual-pill">含图题</span> : null}
                          <span className="v-usage-conn-tag">{hit.format}</span>
                          <span className="v-qb-sim-pill v-tabular">
                            相似度 {Math.round(hit.similarity * 100)}%
                          </span>
                        </div>
                      </div>
                      <div className="v-qb-snippet">{hit.snippet}</div>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
};
