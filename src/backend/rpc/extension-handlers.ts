import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readWorkspaceRuleFile, saveWorkspaceRuleOrSkill, scanDiscoveredSkills } from "../extensions-store";
import { closeStdioMcpSession, probeMcpServer } from "../mcp-client";
import {
  deleteMemoryEntry,
  discoverContextRuleFiles,
  listMemoryEntriesForScope,
  resolveMemoryScopeDir,
  saveMemoryEntry,
} from "../memory-store";
import {
  deleteCustomSlashCommand,
  saveCustomSlashCommand,
  scanCustomSlashCommands,
} from "../slash-commands-store";
import type { RpcHandlerTable } from "./context";

export const extensionHandlers = {
  "automations.save": (ctx, p) => {
    const autoName = p.name?.trim();
    const autoPrompt = p.prompt?.trim();
    if (!autoName || !autoPrompt) {
      throw new Error("请完整填写自动化任务名称与执行指令。");
    }
    const id = p.id?.trim() || `auto_${randomUUID().slice(0, 8)}`;
    const automation = ctx.db.upsertAutomation({
      id,
      name: autoName,
      prompt: autoPrompt,
      frequency: p.frequency,
      scheduleText: p.scheduleText?.trim() || "每天 09:00",
      projectId: p.projectId && ctx.db.getProject(p.projectId) ? p.projectId : null,
      enabled: p.enabled ?? true,
    });
    return {
      automation,
      automations: ctx.db.listAutomations(),
    };
  },

  "automations.delete": (ctx, p) => {
    ctx.db.deleteAutomation(p.id);
    return {
      deletedId: p.id,
      automations: ctx.db.listAutomations(),
    };
  },

  "extensions.list": (ctx, p) => {
    return {
      skills: scanDiscoveredSkills(ctx.db, p?.workspaceDir ?? null),
      mcpServers: ctx.db.listMcpServers(),
    };
  },

  "extensions.toggleSkill": (ctx, p) => {
    ctx.db.setSkillEnabled(p.skillPath, p.enabled);
    return {
      skills: scanDiscoveredSkills(ctx.db, p.workspaceDir ?? null),
    };
  },

  "extensions.readRule": (_ctx, p) => {
    return readWorkspaceRuleFile(p.workspaceDir);
  },

  "extensions.saveRuleOrSkill": (ctx, p) => {
    return saveWorkspaceRuleOrSkill({
      db: ctx.db,
      targetKind: p.targetKind,
      workspaceDir: p.workspaceDir,
      name: p.name,
      description: p.description,
      content: p.content,
    });
  },

  "mcp.save": (ctx, p) => {
    const name = p.name?.trim();
    if (!name) throw new Error("请填写 MCP 服务名称。");
    const id = p.id?.trim() || `mcp_${randomUUID().slice(0, 8)}`;
    const existing = ctx.db.getMcpServer(id);
    if (existing) {
      closeStdioMcpSession(id);
    }
    const server = ctx.db.upsertMcpServer({
      id,
      name,
      description: p.description?.trim() ?? existing?.description ?? "",
      transport: existing?.transport ?? p.transport,
      ...(p.command !== undefined ? { command: p.command.trim() } : {}),
      ...(p.args !== undefined ? { args: p.args } : {}),
      ...(p.url !== undefined ? { url: p.url.trim() } : {}),
      enabled: p.enabled,
    });
    return {
      server,
      mcpServers: ctx.db.listMcpServers(),
    };
  },

  "mcp.delete": (ctx, p) => {
    closeStdioMcpSession(p.id);
    const deleted = ctx.db.deleteMcpServer(p.id);
    if (!deleted) throw new Error("无法删除内置 MCP 服务或目标不存在。");
    return {
      deletedId: p.id,
      mcpServers: ctx.db.listMcpServers(),
    };
  },

  "mcp.probe": async (ctx, p) => {
    const target = ctx.db.getMcpServer(p.id);
    if (!target) throw new Error("目标 MCP 服务不存在。");
    const probe = await probeMcpServer(target, {
      workspaceDir: p.workspaceDir ?? null,
      questionBankDirs: ctx.db.getSettings().questionBankDirs,
    });
    const updated = ctx.db.upsertMcpServer({
      id: target.id,
      name: target.name,
      description: target.description,
      transport: target.transport,
      builtinId: target.builtinId,
      command: target.command,
      args: target.args,
      url: target.url,
      enabled: target.enabled,
      toolNames: probe.toolNames,
      lastStatus: probe.ok ? "ready" : "error",
      lastMessage: probe.message,
    });
    return {
      ok: probe.ok,
      server: updated,
      mcpServers: ctx.db.listMcpServers(),
    };
  },

  "memory.list": (ctx, p) => {
    const wsDir =
      p.workspaceDir && existsSync(p.workspaceDir) ? p.workspaceDir : null;
    return {
      globalEntries: listMemoryEntriesForScope({ dataDir: ctx.db.dataDir, scope: "global" }),
      projectEntries: listMemoryEntriesForScope({
        dataDir: ctx.db.dataDir,
        scope: "project",
        workspaceDir: wsDir,
        projectId: p.projectId,
      }),
      ruleFiles: discoverContextRuleFiles(wsDir),
      memoryRootDir: resolveMemoryScopeDir({ dataDir: ctx.db.dataDir, scope: "global" })!,
      projectMemoryDir: resolveMemoryScopeDir({
        dataDir: ctx.db.dataDir,
        scope: "project",
        workspaceDir: wsDir,
        projectId: p.projectId,
      }),
    };
  },

  "memory.save": (ctx, p) => {
    const wsDir =
      p.workspaceDir && existsSync(p.workspaceDir) ? p.workspaceDir : null;
    const entry = saveMemoryEntry({
      dataDir: ctx.db.dataDir,
      scope: p.scope,
      workspaceDir: wsDir,
      projectId: p.projectId,
      slug: p.slug,
      type: p.type,
      name: p.name,
      description: p.description,
      content: p.content,
    });
    return {
      entry,
      globalEntries: listMemoryEntriesForScope({ dataDir: ctx.db.dataDir, scope: "global" }),
      projectEntries: listMemoryEntriesForScope({
        dataDir: ctx.db.dataDir,
        scope: "project",
        workspaceDir: wsDir,
        projectId: p.projectId,
      }),
    };
  },

  "memory.delete": (ctx, p) => {
    const wsDir =
      p.workspaceDir && existsSync(p.workspaceDir) ? p.workspaceDir : null;
    deleteMemoryEntry({
      dataDir: ctx.db.dataDir,
      scope: p.scope,
      slug: p.slug,
      workspaceDir: wsDir,
      projectId: p.projectId,
    });
    return {
      deletedSlug: p.slug,
      globalEntries: listMemoryEntriesForScope({ dataDir: ctx.db.dataDir, scope: "global" }),
      projectEntries: listMemoryEntriesForScope({
        dataDir: ctx.db.dataDir,
        scope: "project",
        workspaceDir: wsDir,
        projectId: p.projectId,
      }),
    };
  },

  "automations.runNow": async (ctx, p) => {
    const triggered = await ctx.runs.triggerAutomationNow(p.id, { scheduled: false });
    if (!triggered) {
      throw new Error("当前无法执行该自动化任务。");
    }
    return triggered;
  },

  "automations.markRead": (ctx, p) => {
    const automationRuns = ctx.db.markAutomationRunsRead({
      runId: p?.runId,
      all: p?.all,
    });
    ctx.runs.emitAutomationState();
    return { automationRuns };
  },

  "automations.deleteRun": (ctx, p) => {
    ctx.db.deleteAutomationRun(p.runId);
    ctx.runs.emitAutomationState();
    return {
      deletedId: p.runId,
      automationRuns: ctx.db.listAutomationRuns(),
    };
  },

  "commands.list": (_ctx, params) => {
    const p = params ?? {};
    return { commands: scanCustomSlashCommands(p.workspaceDir) };
  },

  "commands.save": (_ctx, p) => {
    return saveCustomSlashCommand(p);
  },

  "commands.delete": (_ctx, p) => {
    return deleteCustomSlashCommand(p);
  },
} satisfies Partial<RpcHandlerTable>;
