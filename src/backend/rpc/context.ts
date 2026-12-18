import type { RpcMethod, SessionSummary, VatraRpcMap } from "../../shared/protocol";
import type { VatraDatabase } from "../db";
import type { SecretStore } from "../keychain";
import type { RunManager } from "../run-manager";

/** 每次 RPC 调用可用的后端能力（由 server.ts 组装，测试可直接构造）。 */
export interface RpcContext {
  db: VatraDatabase;
  secrets: SecretStore;
  runs: RunManager;
  onThemeChange?: (mode: "light" | "dark" | "system") => void;
}

export type RpcHandler<M extends RpcMethod> = (
  ctx: RpcContext,
  params: VatraRpcMap[M]["params"],
) => VatraRpcMap[M]["result"] | Promise<VatraRpcMap[M]["result"]>;

/** 契约 `RPC_METHODS` 中每个方法恰好一个处理器：漏写或多写都是编译错误。 */
export type RpcHandlerTable = { [M in RpcMethod]: RpcHandler<M> };

/** 读取会话摘要，不存在即抛出统一的「会话不存在」错误（RPC 层唯一写法）。 */
export function requireSessionSummary(
  ctx: RpcContext,
  sessionId: string,
  runningIds: ReadonlySet<string> = ctx.runs.runningSessionIds(),
): SessionSummary {
  const summary = ctx.db.getSessionSummary(sessionId, runningIds);
  if (!summary) throw new Error("会话不存在。");
  return summary;
}
