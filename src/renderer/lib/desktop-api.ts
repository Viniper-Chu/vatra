import type { ChatStreamEvent, RpcMethod, ThemeMode, VatraDesktopApi, VatraRpcMap } from "../../shared/protocol";

declare global {
  interface Window {
    vatraDesktop: VatraDesktopApi;
  }
}

function getApi(): VatraDesktopApi {
  if (!window.vatraDesktop) {
    throw new Error("未检测到 Vatra 桌面桥接接口。");
  }
  return window.vatraDesktop;
}

export function callRpc<M extends RpcMethod>(
  method: M,
  params: VatraRpcMap[M]["params"],
): Promise<VatraRpcMap[M]["result"]> {
  return getApi().rpc(method, params);
}

export function subscribeSessionStream(
  sessionId: string,
  onEvent: (event: ChatStreamEvent) => void,
): () => void {
  return getApi().subscribeStream(sessionId, onEvent);
}

export function setDesktopTheme(mode: ThemeMode): Promise<void> {
  return getApi().setNativeTheme(mode);
}

export function pickProjectDirectory(): Promise<string | null> {
  return getApi().pickDirectory();
}
