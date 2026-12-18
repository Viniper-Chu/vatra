import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as readline from "node:readline";
import { defaultDataDir, VatraDatabase } from "./db";
import { createMacKeychainStore } from "./keychain";
import { handleSessionMcpJsonRpc, type SessionMcpHost } from "./session-mcp";
import { errorMessage } from "../shared/errors";

interface RuntimeEndpointRecord {
  port: number;
  pid?: number;
  token: string;
  mcpUrl: string;
  dataDir?: string;
  updatedAt?: number;
}

function resolveVatraDataDir(): string {
  const envDir = process.env.VATRA_DATA_DIR?.trim();
  return envDir || defaultDataDir("Vatra");
}

function readLiveRuntimeEndpoint(dataDir: string): RuntimeEndpointRecord | null {
  const endpointPath = join(dataDir, "runtime-endpoint.json");
  if (!existsSync(endpointPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(endpointPath, "utf8")) as RuntimeEndpointRecord;
    if (
      parsed &&
      typeof parsed.mcpUrl === "string" &&
      parsed.mcpUrl.startsWith("http://127.0.0.1:") &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

async function tryProxyToLiveBackend(
  dataDir: string,
  rawLine: string,
): Promise<{ handled: boolean; responseText?: string }> {
  const endpoint = readLiveRuntimeEndpoint(dataDir);
  if (!endpoint) return { handled: false };
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${endpoint.token}`,
    };
    const callerSid = process.env.VATRA_SESSION_ID?.trim();
    if (callerSid) {
      headers["x-vatra-session-id"] = callerSid;
    }
    let timeoutMs = 5000;
    try {
      const parsedReq = JSON.parse(rawLine) as { method?: string };
      if (parsedReq?.method === "tools/call") {
        timeoutMs = 600_000;
      }
    } catch {
      // let backend report parse error
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const res = await fetch(endpoint.mcpUrl, {
      method: "POST",
      headers,
      body: rawLine,
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.status === 204) {
      return { handled: true };
    }
    if (res.status === 401) {
      return { handled: false };
    }
    const text = await res.text();
    return { handled: true, responseText: text };
  } catch {
    return { handled: false };
  }
}

function createOfflineSessionHost(db: VatraDatabase): SessionMcpHost {
  const secrets = createMacKeychainStore("app.vatra.credentials");
  return {
    db,
    secrets,
    runningSessionIds: () => new Set<string>(),
    resetToolApprovals: () => undefined, // Offline mode has no session approval cache.
    emit: () => undefined,
    isRunning: () => false,
    waitForSessionIdle: async () => true,
    enqueueMessage: async () => {
      throw new Error("Vatra 桌面后端当前未运行，无法加入运行队列；请先启动 Vatra 应用。");
    },
    steerRun: async () => {
      throw new Error("Vatra 桌面后端当前未运行，无法引导当前输出；请先启动 Vatra 应用。");
    },
    dispatchSessionRun: async () => {
      throw new Error(
        "Vatra 桌面后端当前未运行，无法向其他会话发送并执行消息。请先打开 Vatra 应用；离线状态仍支持 list_sessions / read_session / configure_session / create_session。",
      );
    },
    applySelfSessionOverride: () => undefined,
  };
}

async function runStdioServer(): Promise<void> {
  const dataDir = resolveVatraDataDir();
  let offlineDb: VatraDatabase | null = null;
  let offlineHost: SessionMcpHost | null = null;

  const ensureOfflineHost = (): SessionMcpHost => {
    if (!offlineDb) {
      offlineDb = new VatraDatabase({ dbPath: join(dataDir, "vatra.sqlite") });
      offlineHost = createOfflineSessionHost(offlineDb);
    }
    return offlineHost!;
  };

  const callerSessionId = process.env.VATRA_SESSION_ID?.trim() || undefined;
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  // Process sequentially so interleaved stdin frames keep JSON-RPC order
  let chain = Promise.resolve();

  const processLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let payload: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
    try {
      payload = JSON.parse(trimmed) as {
        jsonrpc?: string;
        id?: unknown;
        method?: string;
        params?: Record<string, unknown>;
      };
    } catch {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Invalid JSON" },
        })}\n`,
      );
      return;
    }

    const proxied = await tryProxyToLiveBackend(dataDir, trimmed);
    if (proxied.handled) {
      if (proxied.responseText && proxied.responseText.trim()) {
        process.stdout.write(`${proxied.responseText.trim()}\n`);
      }
      return;
    }

    const host = ensureOfflineHost();
    const res = await handleSessionMcpJsonRpc(host, payload, { callerSessionId });
    if (res.body !== null) {
      process.stdout.write(`${JSON.stringify(res.body)}\n`);
    }
  };

  rl.on("line", (line) => {
    chain = chain.then(() => processLine(line)).catch((err) => {
      const message = errorMessage(err);
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message },
        })}\n`,
      );
    });
  });

  await new Promise<void>((resolve) => {
    rl.once("close", () => {
      void chain.finally(() => {
        if (offlineDb) {
          offlineDb.close();
          offlineDb = null;
        }
        resolve();
      });
    });
  });
}

if (require.main === module) {
  void runStdioServer();
}
