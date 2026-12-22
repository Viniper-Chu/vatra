import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  MainSurface,
  ProjectSummary,
  SessionDetail,
  SessionSearchHit,
  SessionSummary,
  ThemeMode,
  WorkbenchTab,
} from "../../shared/protocol";
import {
  ArrowRightMiniIcon,
  CloseIcon,
  CompassPlanIcon,
  DownloadExportIcon,
  FilePdfIcon,
  FolderIcon,
  PlusIcon,
  RefreshIcon,
  SearchGlassIcon,
  SettingsGearIcon,
} from "./Icons";

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  sessions: SessionSummary[];
  projects: ProjectSummary[];
  activeSession: SessionDetail | null;
  themeMode: ThemeMode;
  onSearchSessions: (query: string) => Promise<SessionSearchHit[]>;
  onSelectSession: (sessionId: string) => Promise<void>;
  onNewSession: (projectId?: string | null) => Promise<void>;
  onExportPdf: (sessionId: string) => Promise<void>;
  onExportMarkdown: (sessionId: string) => Promise<void>;
  onCompactSession: () => Promise<void>;
  onOpenSurface: (surface: MainSurface) => void;
  onOpenWorkbenchTab: (tab: WorkbenchTab) => void;
  onOpenSettings: () => void;
  onUpdateTheme: (mode: ThemeMode) => Promise<void>;
  onCheckUpdate: () => Promise<void>;
}

interface PaletteEntry {
  id: string;
  section: "对话检索" | "快捷操作" | "项目新建";
  title: string;
  subtitle?: string;
  badge?: string;
  kbd?: string;
  icon: React.ReactNode;
  run: () => void | Promise<void>;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onClose,
  sessions,
  projects,
  activeSession,
  themeMode,
  onSearchSessions,
  onSelectSession,
  onNewSession,
  onExportPdf,
  onExportMarkdown,
  onCompactSession,
  onOpenSurface,
  onOpenWorkbenchTab,
  onOpenSettings,
  onUpdateTheme,
  onCheckUpdate,
}) => {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SessionSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setHits([]);
      setActiveIndex(0);
      return;
    }
    const id = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(id);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void onSearchSessions(trimmed)
        .then((next) => {
          if (!cancelled) setHits(next);
        })
        .catch(() => {
          if (!cancelled) setHits([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, onSearchSessions]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const q = query.trim().toLowerCase();
    const list: PaletteEntry[] = [];

    if (q) {
      for (const hit of hits) {
        list.push({
          id: `hit:${hit.sessionId}`,
          section: "对话检索",
          title: hit.sessionTitle || "未命名对话",
          subtitle: hit.snippet || (hit.matchedIn === "title" ? "标题匹配" : "消息正文匹配"),
          badge: hit.matchedIn === "title" ? "标题" : "正文",
          icon: <SearchGlassIcon size={13} />,
          run: () => onSelectSession(hit.sessionId),
        });
      }
    } else {
      for (const s of sessions.slice(0, 5)) {
        list.push({
          id: `recent:${s.id}`,
          section: "对话检索",
          title: s.title || "未命名对话",
          subtitle: s.id === activeSession?.summary.id ? "当前正在查看" : undefined,
          badge: s.pinned ? "置顶" : "最近",
          icon: <ArrowRightMiniIcon size={13} />,
          run: () => onSelectSession(s.id),
        });
      }
    }

    const actions: Array<PaletteEntry & { keywords: string }> = [
      {
        id: "act:new-chat",
        section: "快捷操作",
        title: "新建空白对话",
        keywords: "new chat 新建 对话 create session",
        kbd: "⌘N",
        icon: <PlusIcon size={13} />,
        run: () => onNewSession(null),
      },
      ...(activeSession
        ? [
            {
              id: "act:export-pdf",
              section: "快捷操作" as const,
              title: "导出当前对话为精排 PDF",
              subtitle: activeSession.summary.title,
              keywords: "pdf export latex 导出 打印 讲义",
              icon: <FilePdfIcon size={13} />,
              run: () => onExportPdf(activeSession.summary.id),
            },
            {
              id: "act:export-md",
              section: "快捷操作" as const,
              title: "导出当前对话为 Markdown",
              subtitle: activeSession.summary.title,
              keywords: "markdown md export 导出 原文",
              icon: <DownloadExportIcon size={13} />,
              run: () => onExportMarkdown(activeSession.summary.id),
            },
            {
              id: "act:compact",
              section: "快捷操作" as const,
              title: "压缩当前对话上下文 (/compact)",
              keywords: "compact memory 压缩 上下文 释放",
              icon: <CompassPlanIcon size={13} />,
              run: () => onCompactSession(),
            },
          ]
        : []),
      {
        id: "act:wb-diff",
        section: "快捷操作",
        title: "工作台：查看 Git 改动与本地提交",
        keywords: "git diff commit 工作台 改动 提交",
        kbd: "⌘B",
        icon: <CompassPlanIcon size={13} />,
        run: () => onOpenWorkbenchTab("diff"),
      },
      {
        id: "act:wb-preview",
        section: "快捷操作",
        title: "工作台：查看预览产物与文档",
        keywords: "workbench preview 工作台 预览",
        icon: <CompassPlanIcon size={13} />,
        run: () => onOpenWorkbenchTab("preview"),
      },
      {
        id: "act:wb-browser",
        section: "快捷操作",
        title: "工作台：打开内置浏览器",
        keywords: "browser web 浏览器 网页 链接",
        icon: <CompassPlanIcon size={13} />,
        run: () => onOpenWorkbenchTab("browser"),
      },
      {
        id: "act:ext",
        section: "快捷操作",
        title: "打开能力扩展中心（Skills / 指令模板 / MCP）",
        keywords: "extensions skills mcp commands 扩展 技能 模板",
        icon: <SettingsGearIcon size={13} />,
        run: () => onOpenSurface("extensions"),
      },
      {
        id: "act:auto",
        section: "快捷操作",
        title: "打开定时自动化巡检中心",
        keywords: "automations cron 定时 自动化",
        icon: <RefreshIcon size={13} />,
        run: () => onOpenSurface("automations"),
      },
      {
        id: "act:theme-toggle",
        section: "快捷操作",
        title: themeMode === "dark" ? "切换为浅色外观" : "切换为深色外观",
        keywords: "theme dark light 主题 深色 浅色",
        icon: <RefreshIcon size={13} />,
        run: () => onUpdateTheme(themeMode === "dark" ? "light" : "dark"),
      },
      {
        id: "act:check-update",
        section: "快捷操作",
        title: "检查应用版本更新",
        keywords: "update version release 检查 更新 版本",
        icon: <RefreshIcon size={13} />,
        run: () => onCheckUpdate(),
      },
      {
        id: "act:settings",
        section: "快捷操作",
        title: "打开系统设置",
        keywords: "settings config 设置 模型 偏好",
        kbd: "⌘,",
        icon: <SettingsGearIcon size={13} />,
        run: () => onOpenSettings(),
      },
    ];

    for (const act of actions) {
      if (
        !q ||
        act.title.toLowerCase().includes(q) ||
        (act.subtitle?.toLowerCase().includes(q) ?? false) ||
        act.keywords.toLowerCase().includes(q)
      ) {
        list.push(act);
      }
    }

    for (const p of projects) {
      const label = `在项目「${p.name}」中新建对话`;
      if (!q || label.toLowerCase().includes(q) || p.name.toLowerCase().includes(q)) {
        list.push({
          id: `proj:${p.id}`,
          section: "项目新建",
          title: label,
          subtitle: p.folderPath || undefined,
          icon: <FolderIcon size={13} />,
          run: () => onNewSession(p.id),
        });
      }
    }

    return list;
  }, [
    query,
    hits,
    sessions,
    activeSession,
    themeMode,
    projects,
    onSelectSession,
    onNewSession,
    onExportPdf,
    onExportMarkdown,
    onCompactSession,
    onOpenSurface,
    onOpenWorkbenchTab,
    onOpenSettings,
    onUpdateTheme,
    onCheckUpdate,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [entries.length, query]);

  if (!open) return null;

  const runItem = (item?: PaletteEntry) => {
    if (!item) return;
    onClose();
    void item.run();
  };

  let lastSection: string | null = null;

  return (
    <div
      className="v-cmd-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="全局命令与历史检索面板"
      onClick={onClose}
    >
      <div className="v-cmd-panel" onClick={(e) => e.stopPropagation()}>
        <div className="v-cmd-input-row">
          <SearchGlassIcon size={15} />
          <input
            ref={inputRef}
            type="text"
            className="v-cmd-input"
            value={query}
            placeholder="搜索全库对话标题与正文，或输入快捷命令…"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onClose();
                return;
              }
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex((i) => (entries.length ? (i + 1) % entries.length : 0));
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex((i) => (entries.length ? (i - 1 + entries.length) % entries.length : 0));
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                runItem(entries[activeIndex] ?? entries[0]);
              }
            }}
          />
          {searching ? <span className="v-cmd-status">检索中…</span> : null}
          <button
            type="button"
            className="v-ghost-btn v-icon-btn"
            style={{ width: 24, height: 24 }}
            aria-label="关闭命令面板"
            onClick={onClose}
          >
            <CloseIcon size={13} />
          </button>
        </div>

        <div className="v-cmd-list v-scroll">
          {entries.length === 0 ? (
            <div className="v-cmd-empty">
              {searching ? "正在全文检索…" : "未找到匹配的对话或指令"}
            </div>
          ) : (
            entries.map((item, idx) => {
              const showHeader = item.section !== lastSection;
              lastSection = item.section;
              return (
                <React.Fragment key={item.id}>
                  {showHeader ? <div className="v-cmd-section">{item.section}</div> : null}
                  <button
                    type="button"
                    className="v-cmd-item"
                    data-active={idx === activeIndex ? "true" : undefined}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => runItem(item)}
                  >
                    <span className="v-cmd-item-icon">{item.icon}</span>
                    <span className="v-cmd-item-main">
                      <span className="v-cmd-item-title">{item.title}</span>
                      {item.subtitle ? <span className="v-cmd-item-sub">{item.subtitle}</span> : null}
                    </span>
                    {item.badge ? <span className="v-cmd-badge">{item.badge}</span> : null}
                    {item.kbd ? <span className="v-context-kbd">{item.kbd}</span> : null}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="v-cmd-foot">
          <span>↑↓ 选择</span>
          <span>Enter 执行</span>
          <span>Esc 关闭</span>
        </div>
      </div>
    </div>
  );
};
