import type { ChatStreamEvent, RpcMethod, ThemeMode, VatreDesktopApi, VatreRpcMap } from "../../shared/protocol";

declare global {
  interface Window {
    vatreDesktop: VatreDesktopApi;
  }
}

function getApi(): VatreDesktopApi {
  if (!window.vatreDesktop) {
    throw new Error("未检测到 Vatre 桌面桥接接口。");
  }
  return window.vatreDesktop;
}

export function callRpc<M extends RpcMethod>(
  method: M,
  params: VatreRpcMap[M]["params"],
): Promise<VatreRpcMap[M]["result"]> {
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
