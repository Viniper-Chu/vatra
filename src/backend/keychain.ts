import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface SecretStore {
  get(accountId: string): Promise<string | undefined>;
  set(accountId: string, secret: string): Promise<void>;
  delete(accountId: string): Promise<void>;
}

export function createMemorySecretStore(initial?: Record<string, string>): SecretStore {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    async get(accountId: string) {
      return store.get(accountId);
    },
    async set(accountId: string, secret: string) {
      store.set(accountId, secret);
    },
    async delete(accountId: string) {
      store.delete(accountId);
    },
  };
}

function sanitizeIdentifier(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/gu, "_");
  if (!cleaned) throw new Error("无效的钥匙串凭据标识。");
  return cleaned;
}

function escapeInteractiveArg(secret: string): string {
  if (/[\r\n\0]/u.test(secret)) {
    throw new Error("API Key 不能包含换行或控制字符。");
  }
  return `"${secret.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

export function createMacKeychainStore(serviceName = "app.vatra.credentials"): SecretStore {
  const safeService = sanitizeIdentifier(serviceName);
  const readGenericPassword = async (svc: string, account: string): Promise<string | undefined> => {
    try {
      const { stdout } = await execFileAsync("/usr/bin/security", [
        "find-generic-password",
        "-s",
        svc,
        "-a",
        account,
        "-w",
      ]);
      const value = stdout.replace(/\r?\n$/u, "");
      return value || undefined;
    } catch {
      return undefined;
    }
  };
  return {
    async get(accountId: string): Promise<string | undefined> {
      const account = sanitizeIdentifier(accountId);
      const current = await readGenericPassword(safeService, account);
      if (current !== undefined) return current;
      if (safeService === "app.vatra.credentials") {
        return readGenericPassword("app.vatre.credentials", account);
      }
      return undefined;
    },

    async set(accountId: string, secret: string): Promise<void> {
      const account = sanitizeIdentifier(accountId);
      const trimmed = secret.trim();
      if (!trimmed) {
        await this.delete(account);
        return;
      }
      // 通过标准输入管道写入钥匙串，确保命令行进程列表不暴露明文密钥
      const command = `add-generic-password -U -s ${safeService} -a ${account} -w ${escapeInteractiveArg(trimmed)}\n`;
      await new Promise<void>((resolve, reject) => {
        const child = spawn("/usr/bin/security", ["-i"], { stdio: ["pipe", "pipe", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(stderr.trim() || `macOS 钥匙串写入失败（退出码 ${code ?? "unknown"}）。`));
        });
        child.stdin.end(command);
      });
    },

    async delete(accountId: string): Promise<void> {
      const account = sanitizeIdentifier(accountId);
      try {
        await execFileAsync("/usr/bin/security", [
          "delete-generic-password",
          "-s",
          safeService,
          "-a",
          account,
        ]);
      } catch {
        // 条目本不存在时视为已清理
      }
    },
  };
}
