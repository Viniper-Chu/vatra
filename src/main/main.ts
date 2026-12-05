import { app, BrowserWindow, dialog, ipcMain, nativeImage, nativeTheme, shell } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";
import type { ChatStreamEvent, RpcMethod, ThemeMode } from "../shared/protocol";

interface BackendConnectionInfo {
  port: number;
  token: string;
}

let mainWindow: BrowserWindow | null = null;
let backendProc: ChildProcess | null = null;
let backendInfo: BackendConnectionInfo | null = null;
const streamRequests = new Map<string, http.ClientRequest>();

function appRootDir(): string {
  // compiled file lives at dist/main/main.js
  return resolve(__dirname, "..", "..");
}

function resolveAppIconPath(): string {
  return join(appRootDir(), "dist", "icons", "vatre-icon.png");
}

function isMainFrame(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  return event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame;
}

async function startBackendProcess(): Promise<BackendConnectionInfo> {
  const root = appRootDir();
  const serverEntry = join(root, "dist", "backend", "server.js");
  const dataDir = process.env.VATRE_DATA_DIR || app.getPath("userData");

  return new Promise((resolveReady, rejectReady) => {
    const child = spawn(process.execPath, [serverEntry], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        VATRE_DATA_DIR: dataDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    backendProc = child;

    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectReady(new Error(`后端服务启动超时：${stderrBuf}`));
    }, 15000);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as { ready?: boolean; port?: number; token?: string };
          if (msg.ready && typeof msg.port === "number" && typeof msg.token === "string") {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolveReady({ port: msg.port, token: msg.token });
            }
          }
        } catch {
          // 忽略非 JSON 标准输出
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });

    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectReady(new Error(`后端服务异常退出（code ${code ?? "null"}）：${stderrBuf}`));
      }
    });
  });
}

async function callBackendRpc(method: RpcMethod, params: unknown): Promise<unknown> {
  if (!backendInfo) throw new Error("后端服务尚未就绪。");
  const res = await fetch(`http://127.0.0.1:${backendInfo.port}/rpc`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${backendInfo.token}`,
    },
    body: JSON.stringify({ method, params }),
  });
  const payload = (await res.json()) as { ok: boolean; result?: unknown; error?: string };
  if (!res.ok || !payload.ok) {
    throw new Error(payload.error || `请求失败（HTTP ${res.status}）`);
  }
  return payload.result;
}

function openBackendStream(subId: string, sessionId: string, webContents: Electron.WebContents): void {
  if (!backendInfo) return;
  closeBackendStream(subId);

  const req = http.get(
    `http://127.0.0.1:${backendInfo.port}/events?sessionId=${encodeURIComponent(sessionId)}`,
    {
      headers: {
        Authorization: `Bearer ${backendInfo.token}`,
      },
    },
    (res) => {
      res.setEncoding("utf8");
      let buf = "";
      res.on("data", (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLines: string[] = [];
          for (const line of block.split(/\r?\n/u)) {
            if (line.startsWith("data:")) {
              const raw = line.slice(5);
              dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
            }
          }
          if (dataLines.length > 0 && !webContents.isDestroyed()) {
            try {
              const ev = JSON.parse(dataLines.join("\n")) as ChatStreamEvent;
              webContents.send("vatre:stream-event", { subId, event: ev });
            } catch {
              // 忽略畸形帧
            }
          }
        }
      });
    },
  );
  req.on("error", () => {
    streamRequests.delete(subId);
  });
  streamRequests.set(subId, req);
}

function closeBackendStream(subId: string): void {
  const existing = streamRequests.get(subId);
  if (existing) {
    existing.destroy();
    streamRequests.delete(subId);
  }
}

function applyNativeTheme(mode: ThemeMode): void {
  nativeTheme.themeSource = mode;
}

function registerIpc(): void {
  ipcMain.handle("vatre:rpc", async (event, method: RpcMethod, params: unknown) => {
    if (!isMainFrame(event)) {
      throw new Error("未授权的渲染帧请求。");
    }
    const result = await callBackendRpc(method, params);
    if (method === "bootstrap.load" && result && typeof result === "object" && "settings" in result) {
      const themeMode = (result as { settings?: { themeMode?: ThemeMode } }).settings?.themeMode;
      if (themeMode) applyNativeTheme(themeMode);
    } else if (method === "settings.update" && result && typeof result === "object" && "themeMode" in result) {
      applyNativeTheme((result as { themeMode: ThemeMode }).themeMode);
    }
    return result;
  });

  ipcMain.handle("vatre:set-native-theme", async (event, mode: ThemeMode) => {
    if (!isMainFrame(event)) return;
    applyNativeTheme(mode);
  });

  ipcMain.handle("vatre:pick-directory", async (event) => {
    if (!isMainFrame(event) || !mainWindow || mainWindow.isDestroyed()) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "选择项目目录",
      properties: ["openDirectory", "createDirectory"],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.on("vatre:stream-open", (event, payload: { subId: string; sessionId: string }) => {
    if (!isMainFrame(event)) return;
    if (payload?.subId && payload?.sessionId) {
      openBackendStream(payload.subId, payload.sessionId, event.sender);
    }
  });

  ipcMain.on("vatre:stream-close", (event, payload: { subId: string }) => {
    if (!isMainFrame(event)) return;
    if (payload?.subId) closeBackendStream(payload.subId);
  });
}

async function createMainWindow(): Promise<void> {
  const iconPath = resolveAppIconPath();
  if (process.platform === "darwin" && existsSync(iconPath)) {
    const img = nativeImage.createFromPath(iconPath);
    if (!img.isEmpty()) app.dock?.setIcon(img);
  }

  mainWindow = new BrowserWindow({
    width: 1160,
    height: 780,
    minWidth: 720,
    minHeight: 520,
    title: "Vatre",
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#12151E" : "#FAFBFD",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    ...(process.platform === "darwin" ? { trafficLightPosition: { x: 16, y: 16 } } : {}),
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//iu.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.once("ready-to-show", () => {
    if (process.env.VATRE_SHOW_INACTIVE === "1") {
      mainWindow?.showInactive();
    } else {
      mainWindow?.show();
    }
  });

  mainWindow.on("closed", () => {
    for (const subId of [...streamRequests.keys()]) {
      closeBackendStream(subId);
    }
    mainWindow = null;
  });

  const rendererHtml = join(appRootDir(), "dist", "renderer", "index.html");
  await mainWindow.loadFile(rendererHtml);
}

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
  app.quit();
} else {
  app.setName("Vatre");

  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    backendInfo = await startBackendProcess();
    registerIpc();
    await createMainWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createMainWindow();
      }
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  app.on("before-quit", () => {
    for (const subId of [...streamRequests.keys()]) {
      closeBackendStream(subId);
    }
    if (backendProc && !backendProc.killed) {
      backendProc.kill("SIGTERM");
    }
  });
}
