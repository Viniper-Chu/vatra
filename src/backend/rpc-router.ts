import type { RpcMethod, VatraRpcMap } from "../shared/protocol";
import { chatHandlers } from "./rpc/chat-handlers";
import { configHandlers } from "./rpc/config-handlers";
import type { RpcContext, RpcHandler, RpcHandlerTable } from "./rpc/context";
import { extensionHandlers } from "./rpc/extension-handlers";
import { sessionHandlers } from "./rpc/session-handlers";
import { workspaceHandlers } from "./rpc/workspace-handlers";

const DOMAIN_TABLES: ReadonlyArray<Partial<RpcHandlerTable>> = [
  configHandlers,
  sessionHandlers,
  chatHandlers,
  extensionHandlers,
  workspaceHandlers,
];

function assertDisjointDomains(tables: ReadonlyArray<Partial<RpcHandlerTable>>): void {
  const seen = new Set<string>();
  for (const table of tables) {
    for (const method of Object.keys(table)) {
      if (seen.has(method)) throw new Error(`RPC 方法 ${method} 在多个领域处理表中重复注册。`);
      seen.add(method);
    }
  }
}
assertDisjointDomains(DOMAIN_TABLES);

/**
 * 契约 → 实现的唯一映射。类型 `RpcHandlerTable` 保证与 `RPC_METHODS` 一一对应；
 * 新增 RPC 方法只需在 `shared/protocol/rpc-contract.ts` 声明并在对应领域 `rpc/*-handlers.ts` 实现。
 */
export const RPC_HANDLERS: RpcHandlerTable = {
  ...configHandlers,
  ...sessionHandlers,
  ...chatHandlers,
  ...extensionHandlers,
  ...workspaceHandlers,
};

export async function dispatchRpc<M extends RpcMethod>(
  ctx: RpcContext,
  method: M,
  params: VatraRpcMap[M]["params"],
): Promise<VatraRpcMap[M]["result"]> {
  const handler = RPC_HANDLERS[method] as RpcHandler<M> | undefined;
  if (!handler) throw new Error(`未知 RPC 方法: ${String(method)}`);
  return handler(ctx, params);
}
