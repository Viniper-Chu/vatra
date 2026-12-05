import { contextBridge, ipcRenderer } from "electron";
import type { ChatStreamEvent, RpcMethod, ThemeMode, VatreDesktopApi, VatreRpcMap } from "../shared/protocol";

const api: VatreDesktopApi = {
  rpc<M extends RpcMethod>(method: M, params: VatreRpcMap[M]["params"]) {
    return ipcRenderer.invoke("vatre:rpc", method, params) as Promise<VatreRpcMap[M]["result"]>;
  },

  subscribeStream(sessionId: string, onEvent: (event: ChatStreamEvent) => void): () => void {
    const subId = `${sessionId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const handler = (_ipcEvent: Electron.IpcRendererEvent, payload: { subId: string; event: ChatStreamEvent }) => {
      if (payload?.subId === subId && payload.event) {
        onEvent(payload.event);
      }
    };
    ipcRenderer.on("vatre:stream-event", handler);
    ipcRenderer.send("vatre:stream-open", { subId, sessionId });

    return () => {
      ipcRenderer.removeListener("vatre:stream-event", handler);
      ipcRenderer.send("vatre:stream-close", { subId });
    };
  },

  setNativeTheme(mode: ThemeMode) {
    return ipcRenderer.invoke("vatre:set-native-theme", mode) as Promise<void>;
  },

  pickDirectory() {
    return ipcRenderer.invoke("vatre:pick-directory") as Promise<string | null>;
  },
};

contextBridge.exposeInMainWorld("vatreDesktop", api);
