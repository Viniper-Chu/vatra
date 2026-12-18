import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 本机运行端点契约（后端写、独立 stdio MCP 读）的唯一定义：
 * 端点记录文件位置与形状，以及跨进程调用使用的请求头名。
 */
export interface RuntimeEndpointRecord {
  port: number;
  pid?: number;
  token: string;
  mcpUrl: string;
  dataDir?: string;
  updatedAt?: number;
}

/** 调用方会话 id 请求头。 */
export const SESSION_ID_HEADER = "x-vatra-session-id";
/** 跨会话调用深度请求头（外部客户端可选携带）。 */
export const CROSS_SESSION_DEPTH_HEADER = "x-vatra-cross-session-depth";

export function runtimeEndpointPath(dataDir: string): string {
  return join(dataDir, "runtime-endpoint.json");
}

/** 读取在线后端的端点记录；文件缺失、损坏或指向非本机地址时返回 null。 */
export function readLiveRuntimeEndpoint(dataDir: string): RuntimeEndpointRecord | null {
  const endpointPath = runtimeEndpointPath(dataDir);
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
