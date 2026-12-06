import { randomBytes } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { RPC_METHODS, type ChatStreamEvent, type RpcMethod } from "../shared/protocol";
import { defaultDataDir, VatraDatabase } from "./db";
import { createMacKeychainStore, type SecretStore } from "./keychain";
import { dispatchRpc } from "./rpc-router";
import { RunManager } from "./run-manager";

export interface BackendServerOptions {
  dataDir?: string;
  dbPath?: string;
  secrets?: SecretStore;
  token?: string;
  port?: number;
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

function migrateLegacyVatreStorage(dataDir: string, dbPath: string, useHostFallback: boolean): void {
  if (!existsSync(dbPath)) {
    const legacyDbCandidates = [join(dataDir, "vatre.sqlite")];
    if (useHostFallback) {
      legacyDbCandidates.push(join(defaultDataDir("Vatre"), "vatre.sqlite"));
    }
    for (const cand of legacyDbCandidates) {
      if (cand !== dbPath && existsSync(cand)) {
        mkdirSync(dirname(dbPath), { recursive: true });
        copyFileSync(cand, dbPath);
        for (const suffix of ["-wal", "-shm"]) {
          if (existsSync(`${cand}${suffix}`)) {
            copyFileSync(`${cand}${suffix}`, `${dbPath}${suffix}`);
          }
        }
        break;
      }
    }
  }
  if (useHostFallback) {
    const home = homedir();
    if (home) {
      const legacyDot = join(home, ".vatre");
      const targetDot = join(home, ".vatra");
      if (existsSync(legacyDot) && !existsSync(targetDot)) {
        cpSync(legacyDot, targetDot, { recursive: true });
      }
    }
  }
}

export async function startVatraBackend(options: BackendServerOptions = {}): Promise<StartedBackendServer> {
  const useHostFallback =
    !options.dataDir &&
    !options.dbPath &&
    !process.env.VATRA_DATA_DIR &&
    !process.env.VATRE_DATA_DIR;
  const dataDir =
    options.dataDir ??
    process.env.VATRA_DATA_DIR ??
    process.env.VATRE_DATA_DIR ??
    defaultDataDir("Vatra");
  const dbPath = options.dbPath ?? join(dataDir, "vatra.sqlite");
  migrateLegacyVatreStorage(dataDir, dbPath, useHostFallback);
  const db = new VatraDatabase({ dbPath });
  const secrets = options.secrets ?? createMacKeychainStore("app.vatra.credentials");
  const runs = new RunManager(db, secrets);
  const token = options.token ?? randomBytes(24).toString("hex");

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const authHeader = req.headers.authorization;
    const queryToken = reqUrl.searchParams.get("token");
    const authorized = authHeader === `Bearer ${token}` || queryToken === token;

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
        const message = error instanceof Error ? error.message : String(error);
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: message }));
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
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    },
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > 8 * 1024 * 1024) {
        reject(new Error("RPC 请求体过大。"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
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
