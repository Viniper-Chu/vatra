import { contextBridge, ipcRenderer } from "electron";
import type { ChatStreamEvent, RpcMethod, ThemeMode, VatraDesktopApi, VatraRpcMap } from "../shared/protocol";

const api: VatraDesktopApi = {
  rpc<M extends RpcMethod>(method: M, params: VatraRpcMap[M]["params"]) {
    return ipcRenderer.invoke("vatra:rpc", method, params) as Promise<VatraRpcMap[M]["result"]>;
  },

  subscribeStream(sessionId: string, onEvent: (event: ChatStreamEvent) => void): () => void {
    const subId = `${sessionId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const handler = (_ipcEvent: Electron.IpcRendererEvent, payload: { subId: string; event: ChatStreamEvent }) => {
      if (payload?.subId === subId && payload.event) {
        onEvent(payload.event);
      }
    };
    ipcRenderer.on("vatra:stream-event", handler);
    ipcRenderer.send("vatra:stream-open", { subId, sessionId });

    return () => {
      ipcRenderer.removeListener("vatra:stream-event", handler);
      ipcRenderer.send("vatra:stream-close", { subId });
    };
  },

  setNativeTheme(mode: ThemeMode) {
    return ipcRenderer.invoke("vatra:set-native-theme", mode) as Promise<void>;
  },

  pickDirectory() {
    return ipcRenderer.invoke("vatra:pick-directory") as Promise<string | null>;
  },
};

contextBridge.exposeInMainWorld("vatraDesktop", api);
