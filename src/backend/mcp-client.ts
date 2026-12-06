import { spawn } from "node:child_process";
import type { McpServerConfig } from "../shared/protocol";
import type { ToolSchemaDef } from "./providers/types";
import { runPythonJson, resolveXelatexBinary } from "./python-runner";
import { DEFAULT_SHUYANQIAO_ENDPOINT, probeShuyanqiaoHealth } from "./shuyanqiao-bridge";

export const MCP_CALL_TOOL_DEF: ToolSchemaDef = {
  name: "mcp_call_tool",
  description:
    "调用已在「技能与插件 -> MCP 工具服务」中启用且探测就绪的外部 MCP 工具（stdio 或 http 协议）。",
  inputSchema: {
    type: "object",
    properties: {
      serverId: {
        type: "string",
        description: "目标 MCP 服务 ID（见系统提示词中的已就绪外部 MCP 清单）",
      },
      toolName: {
        type: "string",
        description: "目标 MCP 服务暴露的工具名称",
      },
      arguments: {
        type: "object",
        description: "传给该 MCP 工具的参数对象",
      },
    },
    required: ["serverId", "toolName"],
  },
};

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

async function runStdioRpcSequence(
  command: string,
  args: string[],
  requests: Array<{ id?: number; method: string; params?: Record<string, unknown> }>,
  timeoutMs = 10000,
  signal?: AbortSignal,
): Promise<{ ok: boolean; responses: Map<number, JsonRpcResponse>; error?: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });

    const expectedIds = requests.filter((r) => r.id != null).map((r) => r.id!);
    const responses = new Map<number, JsonRpcResponse>();
    let buffer = "";
    let stderrBuf = "";
    let settled = false;

    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      resolve({ ok, responses, ...(error ? { error } : {}) });
    };

    const onAbort = () => finish(false, "MCP stdio 调用已中断。");
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      finish(false, `MCP stdio 服务响应超时（>${timeoutMs}ms）${stderrBuf ? `：${stderrBuf.slice(0, 180)}` : ""}`);
    }, timeoutMs);

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        try {
          const parsed = JSON.parse(t) as JsonRpcResponse;
          if (parsed.id != null) {
            const numId = Number(parsed.id);
            responses.set(numId, parsed);
          }
        } catch {
          // 忽略非 JSON 日志行
        }
      }
      if (expectedIds.every((id) => responses.has(id))) {
        finish(true);
      }
    });

    child.on("error", (err) => finish(false, `无法启动 MCP 命令 ${command}: ${err.message}`));
    child.on("close", (code) => {
      if (!settled) {
        if (expectedIds.every((id) => responses.has(id))) {
          finish(true);
        } else {
          finish(false, `MCP 进程退出（退出码 ${code ?? "null"}）${stderrBuf ? `：${stderrBuf.slice(0, 200)}` : ""}`);
        }
      }
    });

    for (const req of requests) {
      const payload = {
        jsonrpc: "2.0",
        ...(req.id != null ? { id: req.id } : {}),
        method: req.method,
        ...(req.params ? { params: req.params } : {}),
      };
      child.stdin?.write(`${JSON.stringify(payload)}\n`);
    }
  });
}

async function runHttpJsonRpc(
  url: string,
  method: string,
  params: Record<string, unknown>,
  id: number,
  signal?: AbortSignal,
): Promise<{ ok: boolean; response?: JsonRpcResponse; error?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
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
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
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
    if (server.builtinId === "vatre-math-solver") {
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

    if (server.builtinId === "vatre-math-doc") {
      const texBin = resolveXelatexBinary();
      const pyRes = await runPythonJson<{ pymupdf?: boolean }>(
        `import json\ntry:\n import pymupdf\n print(json.dumps({"ok": True, "pymupdf": True}))\nexcept Exception:\n print(json.dumps({"ok": True, "pymupdf": False}))`,
        {},
        6000,
      );
      const hasPdf = Boolean(pyRes.ok && pyRes.data?.pymupdf);
      const tools = ["math_doc_manage", "office_document_tool"];
      if (!texBin) {
        return {
          ok: true,
          toolNames: tools,
          message: `未检测到 XeLaTeX，DOCX/Office 与排版规整可用${hasPdf ? "（PyMuPDF 就绪）" : ""}`,
        };
      }
      return {
        ok: true,
        toolNames: tools,
        message: `XeLaTeX + ${hasPdf ? "PyMuPDF 150 DPI 预览" : "OOXML"} 师生双版引擎就绪`,
      };
    }

    if (server.builtinId === "vatre-shuyanqiao") {
      const h = await probeShuyanqiaoHealth(server.url || DEFAULT_SHUYANQIAO_ENDPOINT);
      return {
        ok: true,
        toolNames: ["shuyanqiao_ocr_repair"],
        message: h.message,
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
    if (!server.command?.trim()) {
      return { ok: false, toolNames: [], message: "stdio 命令路径不能为空。" };
    }
    const seq = await runStdioRpcSequence(
      server.command.trim(),
      server.args ?? [],
      [
        {
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "Vatre", version: "1.0.0" },
          },
        },
        { method: "notifications/initialized", params: {} },
        { id: 2, method: "tools/list", params: {} },
      ],
      10000,
    );
    if (!seq.ok) {
      return { ok: false, toolNames: [], message: seq.error || "stdio MCP 探测失败。" };
    }
    const toolsResp = seq.responses.get(2);
    if (toolsResp?.error) {
      return { ok: false, toolNames: [], message: toolsResp.error.message || "tools/list 报错" };
    }
    const rawTools = Array.isArray(toolsResp?.result?.tools)
      ? (toolsResp!.result!.tools as Array<{ name?: string }>)
      : [];
    const toolNames = rawTools.map((t) => String(t.name ?? "").trim()).filter(Boolean);
    return {
      ok: true,
      toolNames,
      message: `stdio 探测成功，发现 ${toolNames.length} 个工具`,
    };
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
      clientInfo: { name: "Vatre", version: "1.0.0" },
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

export async function callExternalMcpTool(
  server: McpServerConfig,
  toolName: string,
  toolArgs: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ output: string; isError?: boolean }> {
  if (server.transport === "stdio") {
    if (!server.command?.trim()) {
      return { output: `MCP 服务「${server.name}」未配置有效命令。`, isError: true };
    }
    const seq = await runStdioRpcSequence(
      server.command.trim(),
      server.args ?? [],
      [
        {
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "Vatre", version: "1.0.0" },
          },
        },
        { method: "notifications/initialized", params: {} },
        {
          id: 2,
          method: "tools/call",
          params: { name: toolName, arguments: toolArgs },
        },
      ],
      15000,
      signal,
    );
    if (!seq.ok) {
      return { output: seq.error || "MCP stdio 调用失败。", isError: true };
    }
    const resp = seq.responses.get(2);
    if (resp?.error) {
      return { output: resp.error.message || "MCP tools/call 返回错误。", isError: true };
    }
    const isErr = Boolean(resp?.result?.isError);
    return { output: formatMcpContent(resp?.result), ...(isErr ? { isError: true } : {}) };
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
