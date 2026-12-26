import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { RPC_METHODS, type ChatStreamEvent, type RpcMethod } from "../shared/protocol";
import { resolveDataDir } from "./data-dir";
import { VatraDatabase } from "./db";
import { createMacKeychainStore, type SecretStore } from "./keychain";
import { dispatchRpc } from "./rpc-router";
import { RunManager } from "./run-manager";
import { handleSessionMcpJsonRpc } from "./session-mcp";
import { errorMessage } from "../shared/errors";
import {
  CROSS_SESSION_DEPTH_HEADER,
  runtimeEndpointPath,
  SESSION_ID_HEADER,
  type RuntimeEndpointRecord,
} from "./runtime-endpoint";
import { MAX_RPC_BODY_BYTES } from "../shared/payload-limits";

interface BackendServerOptions {
  dataDir?: string;
  dbPath?: string;
  secrets?: SecretStore;
  token?: string;
  port?: number;
}

/** 常量时间比较令牌，避免按字节提前返回泄露前缀。 */
function tokenMatches(given: string | null | undefined, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface StartedBackendServer {
  port: number;
  token: string;
  url: string;
  db: VatraDatabase;
  runs: RunManager;
  close(): Promise<void>;
}

const VALID_METHODS = new Set<string>(RPC_METHODS);

export async function startVatraBackend(options: BackendServerOptions = {}): Promise<StartedBackendServer> {
  const dataDir = options.dataDir ?? resolveDataDir();
  const dbPath = options.dbPath ?? join(dataDir, "vatra.sqlite");
  const db = new VatraDatabase({ dbPath });
  const secrets = options.secrets ?? createMacKeychainStore("app.vatra.credentials");
  const runs = new RunManager(db, secrets);
  const token = options.token ?? randomBytes(24).toString("hex");

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const authHeader = req.headers.authorization;
    const queryToken = reqUrl.searchParams.get("token");
    const authorized = tokenMatches(authHeader, `Bearer ${token}`) || tokenMatches(queryToken, token);

    if (!authorized) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/events") {
      const sessionId = reqUrl.searchParams.get("sessionId") || "*";

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      res.write(": connected\n\n");

      const unsubscribe = runs.subscribe(sessionId, (event: ChatStreamEvent) => {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      });

      const heartbeat = setInterval(() => {
        res.write(": keepalive\n\n");
      }, 15000);

      req.on("close", () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/rpc") {
      try {
        const rawBody = await readBody(req);
        const parsed = JSON.parse(rawBody || "{}") as { method?: string; params?: unknown };
        if (!parsed.method || !VALID_METHODS.has(parsed.method)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: `Unsupported RPC method: ${parsed.method ?? ""}` }));
          return;
        }
        const result = await dispatchRpc(
          { db, secrets, runs },
          parsed.method as RpcMethod,
          (parsed.params ?? {}) as never,
        );
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (error) {
        const message = errorMessage(error);
        const destroyReq = Boolean((error as { destroyReq?: boolean } | undefined)?.destroyReq);
        res.writeHead(400, {
          "Content-Type": "application/json",
          ...(destroyReq ? { Connection: "close" } : {}),
        });
        res.end(JSON.stringify({ ok: false, error: message }), destroyReq ? () => req.destroy() : undefined);
      }
      return;
    }

    if (req.method === "POST" && (reqUrl.pathname === "/api/mcp" || reqUrl.pathname === "/mcp")) {
      try {
        const rawBody = await readBody(req);
        const parsed = JSON.parse(rawBody || "{}") as {
          jsonrpc?: string;
          id?: unknown;
          method?: string;
          params?: Record<string, unknown>;
        };
        const callerHeader = req.headers[SESSION_ID_HEADER];
        const callerSessionId =
          typeof callerHeader === "string" && callerHeader.trim() ? callerHeader.trim() : undefined;
        const depthHeader = req.headers[CROSS_SESSION_DEPTH_HEADER];
        const parsedDepth = typeof depthHeader === "string" ? Number(depthHeader) : NaN;
        const mcpRes = await handleSessionMcpJsonRpc(runs.sessionMcpHost, parsed, {
          callerSessionId,
          crossSessionDepth: Number.isFinite(parsedDepth) ? parsedDepth : undefined,
        });
        if (mcpRes.body === null) {
          res.writeHead(mcpRes.status);
          res.end();
        } else {
          res.writeHead(mcpRes.status, { "Content-Type": "application/json" });
          res.end(JSON.stringify(mcpRes.body));
        }
      } catch (error) {
        const message = errorMessage(error);
        const destroyReq = Boolean((error as { destroyReq?: boolean } | undefined)?.destroyReq);
        res.writeHead(400, {
          "Content-Type": "application/json",
          ...(destroyReq ? { Connection: "close" } : {}),
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message },
          }),
          destroyReq ? () => req.destroy() : undefined,
        );
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("无法绑定本地后端端口。");
  }
  runs.setExcludedLocalPorts([addr.port]);

  const endpointFile = runtimeEndpointPath(dataDir);
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      endpointFile,
      JSON.stringify(
        {
          port: addr.port,
          pid: process.pid,
          token,
          mcpUrl: `http://127.0.0.1:${addr.port}/api/mcp`,
          dataDir,
          updatedAt: Date.now(),
        } satisfies RuntimeEndpointRecord,
        null,
        2,
      ),
      { mode: 0o600 },
    );
  } catch {
    // non-fatal if directory is read-only in custom harnesses
  }

  // 启动时自动拉起上次未完成的任务（若对应连接在线且密钥就绪）
  void runs.autoResumeInterruptedSessions();

  return {
    port: addr.port,
    token,
    url: `http://127.0.0.1:${addr.port}`,
    db,
    runs,
    async close() {
      runs.dispose();
      try {
        rmSync(endpointFile, { force: true });
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    },
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_RPC_BODY_BYTES) {
        settled = true;
        req.pause();
        reject(Object.assign(new Error("RPC 请求体过大。"), { statusCode: 400, destroyReq: true }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

if (require.main === module) {
  startVatraBackend()
    .then((started) => {
      process.stdout.write(`${JSON.stringify({ ready: true, port: started.port, token: started.token })}\n`);
      const shutdown = () => {
        void started.close().finally(() => process.exit(0));
      };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
    })
    .catch((err) => {
      process.stderr.write(`Vatra backend startup error: ${err instanceof Error ? err.stack : String(err)}\n`);
      process.exit(1);
    });
}
