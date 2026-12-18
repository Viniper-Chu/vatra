import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import type { ChatStreamEvent } from "../src/shared/protocol";
import { VatraDatabase } from "../src/backend/db";
import { createMemorySecretStore } from "../src/backend/keychain";
import { dispatchRpc } from "../src/backend/rpc-router";
import { startVatraBackend, type StartedBackendServer } from "../src/backend/server";
import { isSafeAutoCommand, needsUserApproval } from "../src/backend/workspace-tools";
import { scratchPath } from "./helpers/scratch-dir";

const tmpRoot = scratchPath("test-stage2");
const secrets = createMemorySecretStore();
let mockServer: http.Server;
let mockPort = 0;
let backend: StartedBackendServer;

const recordedPayloads: Array<{ protocol: string; body: Record<string, any> }> = [];

before(async () => {
  mkdirSync(tmpRoot, { recursive: true });
  mockServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyStr = Buffer.concat(chunks).toString("utf8");

    if (req.method === "GET" && url.pathname.endsWith("/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-tool-model" }] }));
      return;
    }

    // OpenAI Chat Tool Loop 模拟
    if (req.method === "POST" && url.pathname === "/openai/v1/chat/completions") {
      const body = JSON.parse(bodyStr) as Record<string, any>;
      recordedPayloads.push({ protocol: "openai", body });
      const msgs = body.messages as Array<Record<string, any>>;
      const last = msgs.at(-1)!;
      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (last.role === "tool") {
        const prevUser = [...msgs].reverse().find((m) => m.role === "user")?.content ?? "";
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: `工具步骤完成（${last.name}）针对：${String(prevUser).slice(0, 24)}。输出摘要：${String(last.content).slice(0, 60)}`,
                },
              },
            ],
            usage: { prompt_tokens: 150, completion_tokens: 30 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const prompt = String(last.content ?? "");
      let toolCall: { id: string; name: string; args: Record<string, unknown> } | null = null;
      if (prompt.includes("EDIT_NOTE")) {
        toolCall = {
          id: "call_edit_1",
          name: "edit_file",
          args: { path: "notes.md", target: "旧结论：无解", replacement: "新结论：x = 2" },
        };
      } else if (prompt.includes("WRITE_NEW")) {
        toolCall = {
          id: "call_write_1",
          name: "write_file",
          args: { path: "extra/新建讲义.md", content: "# 新建讲义\n$f'(x)=e^x-1$" },
        };
      } else if (prompt.includes("RUN_CMD_STATUS")) {
        toolCall = {
          id: "call_cmd_safe",
          name: "run_command",
          args: { command: "pwd" },
        };
      } else if (prompt.includes("RUN_CMD_DANGER")) {
        toolCall = {
          id: "call_cmd_danger",
          name: "run_command",
          args: { command: "echo危险 > hacked.txt" },
        };
      } else if (prompt.includes("READ_ENV")) {
        toolCall = {
          id: "call_read_env",
          name: "read_file",
          args: { path: ".env" },
        };
      }

      if (toolCall) {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  reasoning_content: "先调用工作区工具操作。",
                  tool_calls: [
                    {
                      index: 0,
                      id: toolCall.id,
                      type: "function",
                      function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: `纯回答收到：${prompt.slice(0, 60)}` } }],
          usage: { prompt_tokens: 80, completion_tokens: 15 },
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    // Anthropic Messages Tool Loop 模拟
    if (req.method === "POST" && url.pathname === "/anthropic/v1/messages") {
      const body = JSON.parse(bodyStr) as Record<string, any>;
      recordedPayloads.push({ protocol: "anthropic", body });
      const msgs = body.messages as Array<{ role: string; content: Array<Record<string, any>> }>;
      const last = msgs.at(-1)!;
      const hasToolResult = Array.isArray(last.content) && last.content.some((b) => b.type === "tool_result");
      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (hasToolResult) {
        const resultText = last.content.find((b) => b.type === "tool_result")?.content ?? "";
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            delta: { type: "text_delta", text: `Claude 读取完成：${String(resultText).slice(0, 40)}` },
          })}\n\n`,
        );
        res.write(
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 18 } })}\n\n`,
        );
        res.end();
        return;
      }

      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_ant_1", name: "read_file", input: {} },
        })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify({ path: "notes.md" }) },
        })}\n\n`,
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 12 } })}\n\n`,
      );
      res.end();
      return;
    }

    // Gemini 原生 Tool Loop 模拟
    if (req.method === "POST" && url.pathname.startsWith("/gemini/v1beta/models/")) {
      const body = JSON.parse(bodyStr) as Record<string, any>;
      recordedPayloads.push({ protocol: "gemini", body });
      const contents = body.contents as Array<{ role: string; parts: Array<Record<string, any>> }>;
      const last = contents.at(-1)!;
      const hasResp = last.parts.some((p) => Boolean(p.functionResponse));
      res.writeHead(200, { "Content-Type": "text/event-stream" });

      if (hasResp) {
        const fnResp = last.parts.find((p) => Boolean(p.functionResponse))?.functionResponse;
        res.write(
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: `Gemini 读取结果：${String(fnResp?.response?.content ?? "").slice(0, 40)}` }] } }],
            usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 16 },
          })}\n\n`,
        );
        res.end();
        return;
      }

      res.write(
        `data: ${JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ functionCall: { name: "list_files", args: { path: "." } } }],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
        })}\n\n`,
      );
      res.end();
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = mockServer.address();
  assert.ok(addr && typeof addr !== "string");
  mockPort = addr.port;

  backend = await startVatraBackend({
    dataDir: join(tmpRoot, "backend-data"),
    secrets,
  });
});

after(async () => {
  await backend.close();
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("1. 阶段 1B 到阶段 2 SQLite 无损迁移与默认访问模式持久化", () => {
  const legacyPath = join(tmpRoot, "stage1b-upgrade.sqlite");
  const raw = new DatabaseSync(legacyPath);
  raw.exec(`
    CREATE TABLE settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      theme_mode TEXT NOT NULL DEFAULT 'system',
      sidebar_collapsed INTEGER NOT NULL DEFAULT 0,
      sidebar_sort_mode TEXT NOT NULL DEFAULT 'project',
      new_session_draft TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO settings VALUES (1, 'light', 0, 'project', '');
    CREATE TABLE connections (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, preset_id TEXT NOT NULL,
      protocol TEXT NOT NULL, base_url TEXT NOT NULL, models_json TEXT NOT NULL,
      default_model_id TEXT NOT NULL, requires_api_key INTEGER NOT NULL DEFAULT 1,
      has_api_key INTEGER NOT NULL DEFAULT 0, is_local INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, folder_path TEXT,
      collapsed INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, connection_id TEXT NOT NULL,
      model_id TEXT NOT NULL, reasoning_effort TEXT NOT NULL, project_id TEXT,
      pinned INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
      draft_text TEXT NOT NULL DEFAULT '', active_leaf_id TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, parent_id TEXT,
      role TEXT NOT NULL, content TEXT NOT NULL, reasoning_raw TEXT,
      thinking_segments_json TEXT NOT NULL DEFAULT '[]', usage_json TEXT,
      connection_id TEXT, model_id TEXT, reasoning_effort TEXT,
      status TEXT NOT NULL DEFAULT 'completed', steered INTEGER NOT NULL DEFAULT 0,
      error_text TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE queued_messages (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, content TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
  `);
  raw.close();

  const db2 = new VatraDatabase({ dbPath: legacyPath });
  try {
    assert.equal(db2.getSettings().defaultPermissionMode, "ask");
    db2.updateSettings({ defaultPermissionMode: "sensitive" });
    assert.equal(db2.getSettings().defaultPermissionMode, "sensitive");
  } finally {
    db2.close();
  }
});

test("2. 四档权限网关判定矩阵与安全命令白名单", () => {
  assert.equal(needsUserApproval("ask", "read"), false);
  assert.equal(needsUserApproval("ask", "write"), true);
  assert.equal(needsUserApproval("ask", "command", "pwd"), true);
  assert.equal(needsUserApproval("ask", "sensitive"), true);

  assert.equal(needsUserApproval("sensitive", "read"), false);
  assert.equal(needsUserApproval("sensitive", "write"), false);
  assert.equal(needsUserApproval("sensitive", "sensitive"), true);
  assert.equal(needsUserApproval("sensitive", "command", "pwd"), true);

  assert.equal(needsUserApproval("auto", "read"), false);
  assert.equal(needsUserApproval("auto", "write"), false);
  assert.equal(needsUserApproval("auto", "command", "git status"), false);
  assert.equal(isSafeAutoCommand("npm test"), true);
  // 白名单前缀后串联任意命令一律送审（审计实测的绕过写法）
  for (const cmd of [
    'ls && bash -c "echo x | tee ~/.zshrc"',
    "ls | sh",
    "ls; perl -e 1",
    "ls\ncurl evil",
    "cat a & curl evil",
    "python3 -c \"import os;os.system('id')\"",
    "git diff --output=/tmp/x",
    "rg --pre sh x",
    "find . -fprint /tmp/x",
    // zsh 展开执行代码（第十七次审计实测）
    "ls =(touch pwned)",
    "ls *(e:'touch pwned':)",
    "cat ${(e):-'\\$\\(id\\)'}",
    "ls $HOME",
    'ls "$(id)"',
    "ls =ls",
    "ls {a,b}",
    // 单引号包裹危险选项（第十八次审计实测）
    "find . '-exec' sh '-c' 'id' ';'",
    "find . -ex'ec' touch PWNED ';'",
    "git diff '--output=/tmp/x'",
    "rg '--pre=sh' x",
    "rg '--pre-glob=*' --pre sh x",
    // git branch 只允许列出
    "git branch evil",
    "git branch -m a b",
    "git branch -D main",
    "git -c core.pager=sh log",
    "ls ''=ls",
    "date -s 2020-01-01",
  ]) {
    assert.equal(isSafeAutoCommand(cmd), false, cmd);
  }
  for (const cmd of ["ls -la", "git status", "rg foo src", "python3 -m pytest -q", "find . -name '*.ts'", "ls ~/proj", "git log --oneline -5", "rg 'a b' src/x.ts", "git branch", "git branch -a", "git branch --show-current", "npm run typecheck", "pwd", "date", "date +%Y-%m-%d"]) {
    assert.equal(isSafeAutoCommand(cmd), true, cmd);
  }
  assert.equal(needsUserApproval("auto", "command", "echo hi > out.txt"), true);
  assert.equal(needsUserApproval("auto", "sensitive"), true);
  // P-13：自动模式下敏感仅因读取时免审；敏感写入仍须审批；其余模式不变
  assert.equal(needsUserApproval("auto", "sensitive", undefined, undefined, { readOnly: true }), false);
  assert.equal(needsUserApproval("sensitive", "sensitive", undefined, undefined, { readOnly: true }), true);
  assert.equal(needsUserApproval("ask", "sensitive", undefined, undefined, { readOnly: true }), true);
  // P-14：定时自动化（无人值守）中运行项目代码的测试命令须审批；交互式自动模式照旧免审
  for (const cmd of ["npm test", "npm run build", "pytest -q", "python3 -m pytest", "node --test"]) {
    assert.equal(needsUserApproval("auto", "command", cmd), false, cmd);
    assert.equal(needsUserApproval("auto", "command", cmd, undefined, { unattended: true }), true, cmd);
  }
  assert.equal(needsUserApproval("auto", "command", "git status", undefined, { unattended: true }), false);

  assert.equal(needsUserApproval("full", "write"), false);
  assert.equal(needsUserApproval("full", "command", "npm run build"), false);
  assert.equal(needsUserApproval("full", "command", "rm -rf /"), true);
});

test("3. 实时审批挂起、大白话检查点撤回、项目规范、@引用与局部追问", async () => {
  const ctx = { db: backend.db, secrets, runs: backend.runs };
  const workDir = join(tmpRoot, "math-workspace");
  mkdirSync(join(workDir, ".vatra"), { recursive: true });
  writeFileSync(join(workDir, "AGENTS.md"), "目录规范：数学结论使用精确分数。", "utf8");
  writeFileSync(join(workDir, "notes.md"), "# 第1题\n旧结论：无解\n", "utf8");
  writeFileSync(join(workDir, ".env"), "SECRET=12345\n", "utf8");

  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Tool OpenAI",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/openai/v1`,
    models: [{ id: "mock-tool-model", label: "ToolMock", supportedEfforts: ["low"] }],
    defaultModelId: "mock-tool-model",
    requiresApiKey: false,
  });

  const proj = await dispatchRpc(ctx, "projects.create", {
    name: "高三复习目录",
    folderPath: workDir,
    customInstructions: "保持步骤分明",
  });

  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-tool-model",
    reasoningEffort: "low",
    projectId: proj.id,
    permissionMode: "ask",
  });
  const sid = sess.summary.id;
  assert.equal(sess.summary.effectiveWorkspaceDir, workDir);

  // @ 文件检索应返回 notes.md 且支持模糊匹配
  const searchRes = await dispatchRpc(ctx, "workspace.searchFiles", {
    sessionId: sid,
    query: "notes",
  });
  assert.equal(searchRes.files[0]?.relativePath, "notes.md");

  // A. 请求审查模式下写入触发审批 -> 拒绝操作应阻止写入并通知模型
  await new Promise<void>((resolve, reject) => {
    let sawApproval = false;
    const unsub = backend.runs.subscribe(sid, (ev: ChatStreamEvent) => {
      if (ev.type === "tool.approval.requested") {
        sawApproval = true;
        void dispatchRpc(ctx, "tools.respondApproval", {
          sessionId: sid,
          approvalId: ev.approval.id,
          decision: "deny",
        });
      }
      if (ev.type === "run.completed") {
        unsub();
        assert.equal(sawApproval, true);
        resolve();
      } else if (ev.type === "run.error") {
        unsub();
        reject(new Error(ev.errorText));
      }
    });
    void dispatchRpc(ctx, "chat.send", { sessionId: sid, content: "EDIT_NOTE 尝试改写" });
  });
  assert.match(readFileSync(join(workDir, "notes.md"), "utf8"), /旧结论：无解/u);

  // B. 再次请求改写 -> 允许一次 + 验证 @notes.md 与 quotedText + 生成大白话检查点 + 预览 + 撤回还原
  let createdCheckpointId = "";
  await new Promise<void>((resolve, reject) => {
    const unsub = backend.runs.subscribe(sid, (ev: ChatStreamEvent) => {
      if (ev.type === "tool.approval.requested") {
        void dispatchRpc(ctx, "tools.respondApproval", {
          sessionId: sid,
          approvalId: ev.approval.id,
          decision: "approve_once",
        });
      }
      if (ev.type === "checkpoint.created") {
        createdCheckpointId = ev.checkpoint.id;
      }
      if (ev.type === "run.completed") {
        unsub();
        resolve();
      } else if (ev.type === "run.error") {
        unsub();
        reject(new Error(ev.errorText));
      }
    });
    void dispatchRpc(ctx, "chat.send", {
      sessionId: sid,
      content: "EDIT_NOTE 请参考 @notes.md 修改结论",
      quotedText: "$$f'(x) > 0$$",
    });
  });

  // 验证项目规范、AGENTS.md、@notes.md 及局部引用确实注入发往模型的请求
  const lastOpenAIPayload = recordedPayloads.filter((p) => p.protocol === "openai").at(-1)!.body;
  assert.match(lastOpenAIPayload.messages[0].content, /保持步骤分明/u);
  assert.match(lastOpenAIPayload.messages[0].content, /数学结论使用精确分数/u);
  const firstTurnUserMsg = lastOpenAIPayload.messages.find((m: any) => m.role === "user" && String(m.content).includes("EDIT_NOTE 请参考"));
  assert.match(String(firstTurnUserMsg?.content), /针对以下局部内容的追问/u);
  assert.match(String(firstTurnUserMsg?.content), /f'\(x\) > 0/u);
  assert.match(String(firstTurnUserMsg?.content), /### @notes\.md/u);

  assert.match(readFileSync(join(workDir, "notes.md"), "utf8"), /新结论：x = 2/u);
  assert.ok(createdCheckpointId);

  const preview = await dispatchRpc(ctx, "checkpoints.preview", { checkpointId: createdCheckpointId });
  assert.equal(preview.diffs[0]?.relativePath, "notes.md");
  assert.match(preview.diffs[0]?.afterText, /新结论：x = 2/u);

  const restored = await dispatchRpc(ctx, "checkpoints.restore", { checkpointId: createdCheckpointId });
  assert.equal(restored.checkpoint.reverted, true);
  assert.match(readFileSync(join(workDir, "notes.md"), "utf8"), /旧结论：无解/u);

  // C. 敏感访问模式免确认新建文件 + 撤回检查点自动删除新建文件
  await dispatchRpc(ctx, "sessions.updateAccess", {
    sessionId: sid,
    permissionMode: "sensitive",
  });
  let writeChkId = "";
  await new Promise<void>((resolve) => {
    const unsub = backend.runs.subscribe(sid, (ev) => {
      if (ev.type === "tool.approval.requested") {
        assert.fail("sensitive 模式写工作区非敏感文件不应弹窗审批");
      }
      if (ev.type === "checkpoint.created") writeChkId = ev.checkpoint.id;
      if (ev.type === "run.completed") {
        unsub();
        resolve();
      }
    });
    void dispatchRpc(ctx, "chat.send", { sessionId: sid, content: "WRITE_NEW 请创建讲义" });
  });
  assert.equal(existsSync(join(workDir, "extra", "新建讲义.md")), true);
  await dispatchRpc(ctx, "checkpoints.restore", { checkpointId: writeChkId });
  assert.equal(existsSync(join(workDir, "extra", "新建讲义.md")), false);

  // D. 自动审查模式免确认跑 pwd，但拦截重定向写命令与敏感 .env 读取
  await dispatchRpc(ctx, "sessions.updateAccess", {
    sessionId: sid,
    permissionMode: "auto",
  });
  await new Promise<void>((resolve) => {
    const unsub = backend.runs.subscribe(sid, (ev) => {
      if (ev.type === "tool.approval.requested") assert.fail("auto 模式执行 pwd 不应要求确认");
      if (ev.type === "run.completed") {
        unsub();
        resolve();
      }
    });
    void dispatchRpc(ctx, "chat.send", { sessionId: sid, content: "RUN_CMD_STATUS 查看路径" });
  });

  // P-13 决定：自动模式下读取一律免审（与 shell 只读命令一致），读取凭据文件不再弹审批。
  const sawEnvApproval = await new Promise<boolean>((resolve) => {
    let saw = false;
    const unsub = backend.runs.subscribe(sid, (ev) => {
      if (ev.type === "tool.approval.requested") {
        saw = true;
        void dispatchRpc(ctx, "tools.respondApproval", {
          sessionId: sid,
          approvalId: ev.approval.id,
          decision: "deny",
        });
      }
      if (ev.type === "run.completed") {
        unsub();
        resolve(saw);
      }
    });
    void dispatchRpc(ctx, "chat.send", { sessionId: sid, content: "READ_ENV 读取密钥" });
  });
  assert.equal(sawEnvApproval, false, "自动模式读取凭据文件不应弹审批（P-13）");

  // E. 验证 Anthropic 与 Gemini 协议工具往返完整闭环
  const claudeConn = await dispatchRpc(ctx, "connections.save", {
    name: "Claude Tool",
    presetId: "claude",
    protocol: "anthropic",
    baseUrl: `http://127.0.0.1:${mockPort}/anthropic/v1`,
    models: [{ id: "claude-sonnet-4-6", label: "Claude", supportedEfforts: ["low"] }],
    defaultModelId: "claude-sonnet-4-6",
    requiresApiKey: true,
    apiKey: "sk-ant-tool",
  });
  const sClaude = await dispatchRpc(ctx, "sessions.create", {
    connectionId: claudeConn.connection.id,
    modelId: "claude-sonnet-4-6",
    reasoningEffort: "low",
    workspaceDir: workDir,
  });
  await new Promise<void>((resolve) => {
    const unsub = backend.runs.subscribe(sClaude.summary.id, (ev) => {
      if (ev.type === "run.completed") {
        assert.match(ev.message.content, /Claude 读取完成：1: # 第1题/u);
        unsub();
        resolve();
      }
    });
    void dispatchRpc(ctx, "chat.send", { sessionId: sClaude.summary.id, content: "读取 notes.md" });
  });

  const gemConn = await dispatchRpc(ctx, "connections.save", {
    name: "Gemini Tool",
    presetId: "gemini",
    protocol: "gemini",
    baseUrl: `http://127.0.0.1:${mockPort}/gemini/v1beta`,
    models: [{ id: "gemini-2.5-pro", label: "Gemini", supportedEfforts: ["low"] }],
    defaultModelId: "gemini-2.5-pro",
    requiresApiKey: true,
    apiKey: "AIza-gem-tool",
  });
  const sGem = await dispatchRpc(ctx, "sessions.create", {
    connectionId: gemConn.connection.id,
    modelId: "gemini-2.5-pro",
    reasoningEffort: "low",
    workspaceDir: workDir,
  });
  await new Promise<void>((resolve) => {
    const unsub = backend.runs.subscribe(sGem.summary.id, (ev) => {
      if (ev.type === "run.completed") {
        assert.match(ev.message.content, /Gemini 读取结果：/u);
        unsub();
        resolve();
      }
    });
    void dispatchRpc(ctx, "chat.send", { sessionId: sGem.summary.id, content: "列出工作区文件" });
  });

  await dispatchRpc(ctx, "sessions.delete", { sessionId: sid });
  await dispatchRpc(ctx, "sessions.delete", { sessionId: sClaude.summary.id });
  await dispatchRpc(ctx, "sessions.delete", { sessionId: sGem.summary.id });
  await dispatchRpc(ctx, "projects.delete", { projectId: proj.id });
});

test("4. Git Worktree 安全副本沙盒：隔离修改、查看、同步与检查点撤回及丢弃", async () => {
  const ctx = { db: backend.db, secrets, runs: backend.runs };
  const gitRepo = join(tmpRoot, "git-sandbox-repo");
  mkdirSync(gitRepo, { recursive: true });
  writeFileSync(join(gitRepo, "notes.md"), "旧结论：无解\n", "utf8");

  execFileSync("git", ["-C", gitRepo, "init", "-b", "main"]);
  execFileSync("git", ["-C", gitRepo, "config", "user.email", "vatra@example.com"]);
  execFileSync("git", ["-C", gitRepo, "config", "user.name", "VatraTest"]);
  execFileSync("git", ["-C", gitRepo, "add", "."]);
  execFileSync("git", ["-C", gitRepo, "commit", "-m", "init"]);

  const conn = await dispatchRpc(ctx, "connections.save", {
    name: "Sandbox OpenAI",
    presetId: "openai",
    protocol: "openai-chat",
    baseUrl: `http://127.0.0.1:${mockPort}/openai/v1`,
    models: [{ id: "mock-tool-model", label: "ToolMock", supportedEfforts: ["low"] }],
    defaultModelId: "mock-tool-model",
    requiresApiKey: false,
  });
  const sess = await dispatchRpc(ctx, "sessions.create", {
    connectionId: conn.connection.id,
    modelId: "mock-tool-model",
    reasoningEffort: "low",
    permissionMode: "full",
    workspaceDir: gitRepo,
  });
  const sid = sess.summary.id;

  // 开启安全副本沙盒
  const enabled = await dispatchRpc(ctx, "sandbox.enable", { sessionId: sid });
  assert.ok(enabled.summary.sandboxPath);
  assert.notEqual(enabled.summary.sandboxPath, gitRepo);
  assert.equal(enabled.summary.effectiveWorkspaceDir, enabled.summary.sandboxPath);

  // 在沙盒内写入和修改，确认原 gitRepo 完全不受影响
  await new Promise<void>((resolve) => {
    const unsub = backend.runs.subscribe(sid, (ev) => {
      if (ev.type === "run.completed") {
        unsub();
        resolve();
      }
    });
    void dispatchRpc(ctx, "chat.send", { sessionId: sid, content: "EDIT_NOTE 在副本修改" });
  });
  await new Promise<void>((resolve) => {
    const unsub = backend.runs.subscribe(sid, (ev) => {
      if (ev.type === "run.completed") {
        unsub();
        resolve();
      }
    });
    void dispatchRpc(ctx, "chat.send", { sessionId: sid, content: "WRITE_NEW 在副本新建" });
  });

  // 原仓库绝对未被修改！
  assert.match(readFileSync(join(gitRepo, "notes.md"), "utf8"), /旧结论：无解/u);
  assert.equal(existsSync(join(gitRepo, "extra", "新建讲义.md")), false);

  const inspected = await dispatchRpc(ctx, "sandbox.inspect", { sessionId: sid });
  assert.equal(inspected.active, true);
  assert.ok(inspected.changedFiles.some((f) => f.relativePath === "notes.md" && f.status === "modified"));
  assert.ok(inspected.changedFiles.some((f) => f.relativePath.includes("新建讲义.md") && f.status === "added"));

  // 一键同步回原文件夹（应落盘生效并生成可撤回检查点，同时清理 worktree）
  const applied = await dispatchRpc(ctx, "sandbox.resolve", { sessionId: sid, action: "apply" });
  assert.equal(applied.appliedCount, 2);
  assert.equal(applied.summary.sandboxPath, null);
  assert.ok(applied.appliedCheckpoint);
  assert.match(readFileSync(join(gitRepo, "notes.md"), "utf8"), /新结论：x = 2/u);
  assert.equal(existsSync(join(gitRepo, "extra", "新建讲义.md")), true);

  // 验证同步回来的改动仍可通过检查点撤回！
  await dispatchRpc(ctx, "checkpoints.restore", { checkpointId: applied.appliedCheckpoint!.id });
  assert.match(readFileSync(join(gitRepo, "notes.md"), "utf8"), /旧结论：无解/u);
  assert.equal(existsSync(join(gitRepo, "extra", "新建讲义.md")), false);

  // 再次开启沙盒修改后直接丢弃
  await dispatchRpc(ctx, "sandbox.enable", { sessionId: sid });
  await new Promise<void>((resolve) => {
    const unsub = backend.runs.subscribe(sid, (ev) => {
      if (ev.type === "run.completed") {
        unsub();
        resolve();
      }
    });
    void dispatchRpc(ctx, "chat.send", { sessionId: sid, content: "EDIT_NOTE 即将丢弃" });
  });
  const discarded = await dispatchRpc(ctx, "sandbox.resolve", { sessionId: sid, action: "discard" });
  assert.equal(discarded.summary.sandboxPath, null);
  assert.match(readFileSync(join(gitRepo, "notes.md"), "utf8"), /旧结论：无解/u);

  const branches = execFileSync("git", ["-C", gitRepo, "branch"]).toString("utf8");
  assert.equal(branches.includes("vatra/sandbox-"), false);

  await dispatchRpc(ctx, "sessions.delete", { sessionId: sid });
});
