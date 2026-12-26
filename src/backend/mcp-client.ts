import { spawn, type ChildProcess } from "node:child_process";
import { VATRA_APP_VERSION, type McpServerConfig } from "../shared/protocol";
import { hydrateMacGuiPath } from "./macos-env";
import { assertSafeExternalFetchUrl } from "./net-policy";
import type { ToolSchemaDef } from "./providers/types";
import { resolveXelatexBinary, runPythonJson } from "./python-runner";
import { DEFAULT_SHUYANQIAO_ENDPOINT, probeShuyanqiaoHealth } from "./shuyanqiao-bridge";
import { BUILTIN_VATRA_APP_BUILTIN_ID, SESSION_MCP_ALL_TOOL_DEFS } from "./session-mcp-defs";
import { errorMessage } from "../shared/errors";

interface McpToolSchemaSummary {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export const MCP_CALL_TOOL_DEF: ToolSchemaDef = {
  name: "mcp_call_tool",
  description:
    "调用已在「技能与插件 -> MCP 工具服务」中启用且探测就绪的外部 MCP 工具（stdio 或 http 协议）。stdio MCP 采用常驻长连接以跨步保持内部快照状态（如 cua-driver 无障碍元素树与窗口状态）；调用前如不确定参数名或类型，可设 inspectSchema: true 仅查参而不实际执行。",
  inputSchema: {
    type: "object",
    properties: {
      serverId: {
        type: "string",
        description: "目标 MCP 服务 ID（见系统提示词中的已就绪外部 MCP 清单）",
      },
      toolName: {
        type: "string",
        description: "目标 MCP 服务暴露的工具名称（inspectSchema 为 true 时可用 '*' 查看全部工具）",
      },
      arguments: {
        type: "object",
        description: "传给该 MCP 工具的参数对象",
      },
      inspectSchema: {
        type: "boolean",
        description: "设为 true 时仅读取该工具或全部工具('*')的完整参数 JSON Schema 与说明，不执行实际操作",
      },
    },
    required: ["serverId", "toolName"],
  },
};


export function isReadOnlyExternalMcpTool(toolName: string, inspectSchema = false): boolean {
  if (inspectSchema) return true;
  return /^(?:list_|read_|get_|verify_|check_|health_|clipboard_read|parse_visual|zoom|page$)/iu.test(
    toolName.trim(),
  );
}

interface JsonRpcResponse {
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

function formatMcpContent(result: Record<string, unknown> | undefined): string {
  if (!result) return "（MCP 返回空结果）";
  const content = result.content;
  if (Array.isArray(content)) {
    const texts = content
      .map((item) => {
        if (!item || typeof item !== "object") return String(item);
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === "string") return rec.text;
        return JSON.stringify(rec);
      })
      .filter(Boolean);
    if (texts.length > 0) return texts.join("\n");
  }
  return JSON.stringify(result, null, 2);
}

interface PooledPendingReq {
  resolve: (resp: JsonRpcResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PooledStdioSession {
  serverId: string;
  key: string;
  child: ChildProcess;
  nextId: number;
  pending: Map<number, PooledPendingReq>;
  tools: McpToolSchemaSummary[];
  initPromise: Promise<void>;
  buffer: string;
  stderrTail: string;
  lastUsedAt: number;
  closed: boolean;
}

class StdioMcpSessionPool {
  private readonly sessions = new Map<string, PooledStdioSession>();
  private readonly reaper: ReturnType<typeof setInterval>;

  constructor() {
    this.reaper = setInterval(() => {
      const cutoff = Date.now() - 5 * 60 * 1000;
      for (const [id, sess] of this.sessions.entries()) {
        if (sess.lastUsedAt < cutoff && sess.pending.size === 0) {
          this.close(id);
        }
      }
    }, 60 * 1000);
    this.reaper.unref?.();
  }

  private keyFor(server: McpServerConfig): string {
    return `${server.id}\u0000${server.command?.trim() ?? ""}\u0000${JSON.stringify(server.args ?? [])}`;
  }

  private sendRawRequest(
    sess: PooledStdioSession,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<JsonRpcResponse> {
    if (sess.closed || sess.child.exitCode !== null) {
      return Promise.reject(new Error(`MCP stdio 进程（${sess.serverId}）已关闭。`));
    }
    const id = sess.nextId++;
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        sess.pending.delete(id);
        cleanup();
        reject(new Error("MCP stdio 调用已中断。"));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        sess.pending.delete(id);
        cleanup();
        reject(
          new Error(
            `MCP stdio 服务响应超时（>${timeoutMs}ms）${sess.stderrTail ? `：${sess.stderrTail.slice(-240)}` : ""}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      sess.pending.set(id, {
        resolve: (resp) => {
          cleanup();
          resolve(resp);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
      });

      try {
        sess.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        sess.pending.delete(id);
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async ensureSession(server: McpServerConfig, signal?: AbortSignal): Promise<PooledStdioSession> {
    const command = server.command?.trim() ?? "";
    if (!command) {
      throw new Error("stdio 命令路径不能为空。");
    }
    const key = this.keyFor(server);
    const existing = this.sessions.get(server.id);
    if (existing && !existing.closed && existing.key === key && existing.child.exitCode === null && !existing.child.killed) {
      await existing.initPromise;
      existing.lastUsedAt = Date.now();
      return existing;
    }
    if (existing) {
      this.close(server.id);
    }

    const child = spawn(command, server.args ?? [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PATH: hydrateMacGuiPath(process.env) },
    });
    child.stdin?.on("error", () => undefined);

    const sess: PooledStdioSession = {
      serverId: server.id,
      key,
      child,
      nextId: 1,
      pending: new Map(),
      tools: [],
      initPromise: Promise.resolve(),
      buffer: "",
      stderrTail: "",
      lastUsedAt: Date.now(),
      closed: false,
    };

    const failAllPending = (reason: string) => {
      if (sess.closed) return;
      sess.closed = true;
      if (this.sessions.get(server.id) === sess) {
        this.sessions.delete(server.id);
      }
      for (const [reqId, p] of sess.pending.entries()) {
        clearTimeout(p.timer);
        sess.pending.delete(reqId);
        p.reject(new Error(reason));
      }
    };

    child.stderr?.on("data", (chunk: Buffer) => {
      sess.stderrTail = (sess.stderrTail + chunk.toString("utf8")).slice(-1200);
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      sess.buffer += chunk.toString("utf8");
      const lines = sess.buffer.split(/\r?\n/u);
      sess.buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as JsonRpcResponse;
          if (parsed.id != null) {
            const numId = Number(parsed.id);
            const hit = sess.pending.get(numId);
            if (hit) {
              sess.pending.delete(numId);
              hit.resolve(parsed);
            }
          }
        } catch {
          // 忽略非 JSON 标准输出
        }
      }
    });

    child.on("error", (err) => {
      failAllPending(`无法启动 MCP 命令 ${command}: ${err.message}`);
    });

    child.on("close", (code) => {
      failAllPending(
        `MCP 进程已退出（退出码 ${code ?? "null"}）${sess.stderrTail ? `：${sess.stderrTail.slice(-240)}` : ""}`,
      );
    });

    this.sessions.set(server.id, sess);

    sess.initPromise = (async () => {
      const initResp = await this.sendRawRequest(
        sess,
        "initialize",
        {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "Vatra", version: VATRA_APP_VERSION },
        },
        10000,
        signal,
      );
      if (initResp.error) {
        throw new Error(initResp.error.message || "MCP initialize 返回错误");
      }
      sess.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
      const listResp = await this.sendRawRequest(sess, "tools/list", {}, 10000, signal);
      if (listResp.error) {
        throw new Error(listResp.error.message || "MCP tools/list 返回错误");
      }
      const rawTools = Array.isArray(listResp.result?.tools)
        ? (listResp.result!.tools as Array<{ name?: string; description?: string; inputSchema?: Record<string, unknown> }>)
        : [];
      sess.tools = rawTools
        .filter((t) => typeof t?.name === "string" && t.name.trim().length > 0)
        .map((t) => ({
          name: String(t.name).trim(),
          ...(typeof t.description === "string" ? { description: t.description } : {}),
          ...(t.inputSchema && typeof t.inputSchema === "object" ? { inputSchema: t.inputSchema } : {}),
        }));
      sess.lastUsedAt = Date.now();
    })().catch((err) => {
      this.close(server.id);
      throw err;
    });

    await sess.initPromise;
    return sess;
  }

  async callTool(
    server: McpServerConfig,
    toolName: string,
    toolArgs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ output: string; isError?: boolean }> {
    const sess = await this.ensureSession(server, signal);
    sess.lastUsedAt = Date.now();
    const resp = await this.sendRawRequest(
      sess,
      "tools/call",
      { name: toolName, arguments: toolArgs },
      20000,
      signal,
    );
    sess.lastUsedAt = Date.now();
    const schemaHint = () => {
      const meta = sess.tools.find((t) => t.name === toolName);
      return meta?.inputSchema
        ? `\n\n[工具 ${toolName} 参数 Schema 参考]\n${JSON.stringify(meta.inputSchema, null, 2)}`
        : "";
    };
    if (resp.error) {
      return {
        output: `${resp.error.message || "MCP tools/call 返回错误。"}${schemaHint()}`,
        isError: true,
      };
    }
    const isErr = Boolean(resp.result?.isError);
    return {
      output: `${formatMcpContent(resp.result)}${isErr ? schemaHint() : ""}`,
      ...(isErr ? { isError: true } : {}),
    };
  }

  close(serverId?: string): void {
    const targetIds = serverId ? [serverId] : [...this.sessions.keys()];
    for (const id of targetIds) {
      const sess = this.sessions.get(id);
      if (!sess) continue;
      this.sessions.delete(id);
      sess.closed = true;
      for (const [reqId, p] of sess.pending.entries()) {
        clearTimeout(p.timer);
        sess.pending.delete(reqId);
        p.reject(new Error(`MCP stdio 会话 ${id} 已关闭。`));
      }
      try {
        sess.child.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          try {
            sess.child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 1200);
        killTimer.unref?.();
        sess.child.once("exit", () => clearTimeout(killTimer));
      } catch {
        // ignore
      }
    }
  }
}

const stdioSessionPool = new StdioMcpSessionPool();

export function closeStdioMcpSession(serverId?: string): void {
  stdioSessionPool.close(serverId);
}

async function runHttpJsonRpc(
  url: string,
  method: string,
  params: Record<string, unknown>,
  id: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; response?: JsonRpcResponse; error?: string }> {
  if (signal?.aborted) {
    return { ok: false, error: "HTTP MCP 调用已中断。" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    assertSafeExternalFetchUrl(url, { requireHttps: false, allowLoopback: true });
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 200)}` };
    }
    const contentType = res.headers.get("content-type") || "";
    if (contentType.includes("text/event-stream") || text.includes("\ndata:")) {
      const dataLines = text
        .split(/\r?\n/u)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .filter((l) => l && l !== "[DONE]");
      for (const frame of dataLines.reverse()) {
        try {
          const parsed = JSON.parse(frame) as JsonRpcResponse;
          return { ok: true, response: parsed };
        } catch {
          // continue
        }
      }
    }
    const parsed = JSON.parse(text) as JsonRpcResponse;
    return { ok: true, response: parsed };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function probeMcpServer(
  server: McpServerConfig,
  contextDirs: { workspaceDir?: string | null; questionBankDirs: string[] },
): Promise<{ ok: boolean; toolNames: string[]; message: string }> {
  if (server.transport === "builtin") {
    if (server.builtinId === "vatra-math-solver") {
      const res = await runPythonJson<{ version?: string }>(
        `import json, sympy\nprint(json.dumps({"ok": True, "version": sympy.__version__}))`,
        {},
        6000,
      );
      if (!res.ok) {
        return {
          ok: false,
          toolNames: ["math_sympy_solve", "math_generate_plot"],
          message: res.error || "Python SymPy 探测失败",
        };
      }
      return {
        ok: true,
        toolNames: ["math_sympy_solve", "math_generate_plot"],
        message: `Python SymPy ${res.data?.version ?? "1.14"} 符号计算与矢量配图就绪`,
      };
    }

    if (server.builtinId === "vatra-math-doc") {
      const texBin = resolveXelatexBinary();
      const pyRes = await runPythonJson<{ pymupdf?: boolean }>(
        `import json\ntry:\n import pymupdf\n print(json.dumps({"ok": True, "pymupdf": True}))\nexcept Exception:\n print(json.dumps({"ok": True, "pymupdf": False}))`,
        {},
        6000,
      );
      const hasPdf = Boolean(pyRes.ok && pyRes.data?.pymupdf);
      // 办公文档工具独立于讲义引擎、恒可用（P-12 决定），不列入本引擎工具清单。
      const tools = ["math_doc_manage"];
      if (!texBin) {
        return {
          ok: true,
          toolNames: tools,
          message: `未检测到 XeLaTeX，排版规整与 DOCX 局部编辑可用${hasPdf ? "（PyMuPDF 就绪）" : ""}`,
        };
      }
      return {
        ok: true,
        toolNames: tools,
        message: `XeLaTeX + ${hasPdf ? "PyMuPDF 150 DPI 预览" : "OOXML"} 师生双版引擎就绪`,
      };
    }

    if (server.builtinId === "vatra-shuyanqiao") {
      const h = await probeShuyanqiaoHealth(server.url || DEFAULT_SHUYANQIAO_ENDPOINT);
      return {
        ok: true,
        toolNames: ["shuyanqiao_ocr_repair"],
        message: h.message,
      };
    }
    if (server.builtinId === BUILTIN_VATRA_APP_BUILTIN_ID) {
      return {
        ok: true,
        toolNames: SESSION_MCP_ALL_TOOL_DEFS.map((t) => t.name),
        message: "Vatra 内置跨会话编排与模型调控 MCP 已就绪",
      };
    }

    const totalDirs = [
      ...contextDirs.questionBankDirs,
      ...(contextDirs.workspaceDir ? [contextDirs.workspaceDir] : []),
    ].length;
    return {
      ok: true,
      toolNames: ["search_question_bank"],
      message: `题库检索与查重引擎就绪（当前关联目录 ${totalDirs} 个）`,
    };
  }

  if (server.transport === "stdio") {
    try {
      const sess = await stdioSessionPool.ensureSession(server);
      const toolNames = sess.tools.map((t) => t.name);
      return {
        ok: true,
        toolNames,
        message: `stdio 常驻会话就绪，发现 ${toolNames.length} 个工具`,
      };
    } catch (err) {
      return {
        ok: false,
        toolNames: [],
        message: errorMessage(err, "stdio MCP 探测失败。"),
      };
    }
  }

  if (!server.url?.trim()) {
    return { ok: false, toolNames: [], message: "HTTP MCP 端点 URL 不能为空。" };
  }
  const initRes = await runHttpJsonRpc(
    server.url.trim(),
    "initialize",
    {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "Vatra", version: VATRA_APP_VERSION },
    },
    1,
  );
  if (!initRes.ok) {
    return { ok: false, toolNames: [], message: initRes.error || "HTTP MCP 初始化失败。" };
  }
  const listRes = await runHttpJsonRpc(server.url.trim(), "tools/list", {}, 2);
  if (!listRes.ok || listRes.response?.error) {
    return {
      ok: false,
      toolNames: [],
      message: listRes.response?.error?.message || listRes.error || "HTTP tools/list 失败。",
    };
  }
  const rawTools = Array.isArray(listRes.response?.result?.tools)
    ? (listRes.response!.result!.tools as Array<{ name?: string }>)
    : [];
  const toolNames = rawTools.map((t) => String(t.name ?? "").trim()).filter(Boolean);
  return {
    ok: true,
    toolNames,
    message: `HTTP 探测成功，发现 ${toolNames.length} 个工具`,
  };
}

async function inspectExternalMcpSchema(
  server: McpServerConfig,
  toolName: string,
  signal?: AbortSignal,
): Promise<{ output: string; isError?: boolean }> {
  let tools: McpToolSchemaSummary[] = [];
  try {
    if (server.transport === "stdio") {
      const sess = await stdioSessionPool.ensureSession(server, signal);
      tools = sess.tools;
    } else if (server.transport === "http") {
      if (!server.url?.trim()) {
        return { output: `MCP 服务「${server.name}」未配置 URL。`, isError: true };
      }
      await runHttpJsonRpc(
        server.url.trim(),
        "initialize",
        {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "Vatra", version: VATRA_APP_VERSION },
        },
        1,
        signal,
      );
      const listRes = await runHttpJsonRpc(server.url.trim(), "tools/list", {}, 2, signal);
      if (!listRes.ok || listRes.response?.error) {
        return {
          output: listRes.response?.error?.message || listRes.error || "获取 HTTP MCP tools/list 失败。",
          isError: true,
        };
      }
      const rawTools = Array.isArray(listRes.response?.result?.tools)
        ? (listRes.response!.result!.tools as McpToolSchemaSummary[])
        : [];
      tools = rawTools.filter((t) => typeof t?.name === "string");
    } else {
      return { output: `请直接查看内置工具定义（${server.name}）。`, isError: true };
    }
  } catch (err) {
    return { output: errorMessage(err), isError: true };
  }

  const targetName = toolName.trim();
  if (!targetName || targetName === "*") {
    return {
      output: JSON.stringify(
        tools.map((t) => ({
          name: t.name,
          description: t.description?.slice(0, 160),
          required: Array.isArray((t.inputSchema as { required?: unknown })?.required)
            ? (t.inputSchema as { required: string[] }).required
            : [],
          properties: Object.keys(((t.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {})),
        })),
        null,
        2,
      ),
    };
  }
  const hit = tools.find((t) => t.name === targetName);
  if (!hit) {
    return {
      output: `未在服务「${server.name}」找到工具「${targetName}」。可用工具：${tools.map((t) => t.name).join("、")}`,
      isError: true,
    };
  }
  return { output: JSON.stringify(hit, null, 2) };
}

export async function callExternalMcpTool(
  server: McpServerConfig,
  toolName: string,
  toolArgs: Record<string, unknown>,
  signal?: AbortSignal,
  inspectSchema = false,
): Promise<{ output: string; isError?: boolean }> {
  if (inspectSchema) {
    return inspectExternalMcpSchema(server, toolName, signal);
  }
  if (server.transport === "stdio") {
    try {
      return await stdioSessionPool.callTool(server, toolName, toolArgs, signal);
    } catch (err) {
      return {
        output: errorMessage(err, "MCP stdio 调用失败。"),
        isError: true,
      };
    }
  }

  if (server.transport === "http") {
    if (!server.url?.trim()) {
      return { output: `MCP 服务「${server.name}」未配置 URL。`, isError: true };
    }
    const callRes = await runHttpJsonRpc(
      server.url.trim(),
      "tools/call",
      { name: toolName, arguments: toolArgs },
      1,
      signal,
    );
    if (!callRes.ok || callRes.response?.error) {
      return {
        output: callRes.response?.error?.message || callRes.error || "MCP HTTP 调用失败。",
        isError: true,
      };
    }
    const isErr = Boolean(callRes.response?.result?.isError);
    return {
      output: formatMcpContent(callRes.response?.result),
      ...(isErr ? { isError: true } : {}),
    };
  }

  return { output: `请直接调用对应内置工具名称（当前服务为 builtin：${server.name}）。`, isError: true };
}
