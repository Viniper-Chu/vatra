import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, powerSaveBlocker, shell, type MenuItemConstructorOptions } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDataDir, VATRA_APP_NAME } from "../backend/data-dir";
import { hydrateMacGuiPath } from "../backend/macos-env";
import { isWebUrl } from "../shared/browser-url";
import { installBrowserGuestGuards } from "./browser-guest";
import { VATRA_APP_VERSION, type ChatStreamEvent, type RpcMethod, type ThemeMode } from "../shared/protocol";

interface BackendConnectionInfo {
  port: number;
  token: string;
}

let mainWindow: BrowserWindow | null = null;
let backgroundedOnce = false;
let quitting = false;
let backendProc: ChildProcess | null = null;
let backendInfo: BackendConnectionInfo | null = null;
let powerSaveBlockerId: number | null = null;
const streamRequests = new Map<string, http.ClientRequest>();

function appRootDir(): string {
  // compiled file lives at dist/main/main.js
  return resolve(__dirname, "..", "..");
}

function resolveAppIconPath(): string {
  return join(appRootDir(), "dist", "icons", "vatra-icon.png");
}

function rendererHtmlPath(): string {
  return join(appRootDir(), "dist", "renderer", "index.html");
}

/** 主窗口只允许显示 Vatra 自身的渲染页（忽略锚点与查询串）；其余地址一律不得加载，更不得获得 RPC 桥。 */
function isAppRendererUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return url.protocol === "file:" && resolve(fileURLToPath(url)) === resolve(rendererHtmlPath());
  } catch {
    return false;
  }
}

function isMainFrame(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  return (
    event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame &&
    isAppRendererUrl(event.senderFrame.url)
  );
}

async function startBackendProcess(): Promise<BackendConnectionInfo> {
  const root = appRootDir();
  const serverEntry = join(root, "dist", "backend", "server.js");
  const dataDir = resolveDataDir();
  const hydratedPath = hydrateMacGuiPath(process.env);
  process.env.PATH = hydratedPath;

  return new Promise((resolveReady, rejectReady) => {
    const child = spawn(process.execPath, [serverEntry], {
      env: {
        ...process.env,
        PATH: hydratedPath,
        ELECTRON_RUN_AS_NODE: "1",
        VATRA_DATA_DIR: dataDir,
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
              webContents.send("vatra:stream-event", { subId, event: ev });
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
  ipcMain.handle("vatra:rpc", async (event, method: RpcMethod, params: unknown) => {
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

  ipcMain.handle("vatra:set-native-theme", async (event, mode: ThemeMode) => {
    if (!isMainFrame(event)) return;
    applyNativeTheme(mode);
  });

  ipcMain.handle("vatra:pick-directory", async (event) => {
    if (!isMainFrame(event) || !mainWindow || mainWindow.isDestroyed()) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "选择项目目录",
      properties: ["openDirectory", "createDirectory"],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

  ipcMain.on("vatra:stream-open", (event, payload: { subId: string; sessionId: string }) => {
    if (!isMainFrame(event)) return;
    if (payload?.subId && payload?.sessionId) {
      openBackendStream(payload.subId, payload.sessionId, event.sender);
    }
  });

  ipcMain.on("vatra:stream-close", (event, payload: { subId: string }) => {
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
    title: "Vatra",
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#12151E" : "#FAFBFD",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    ...(process.platform === "darwin" ? { trafficLightPosition: { x: 16, y: 16 } } : {}),
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
    },
  });
  installBrowserGuestGuards(mainWindow);

  // 产物中的链接等不得把主窗口导航走：外链交给系统浏览器，其余一律拦截。
  const blockForeignNavigation = (event: { preventDefault(): void; url: string }) => {
    if (isAppRendererUrl(event.url)) return;
    event.preventDefault();
    if (isWebUrl(event.url)) void shell.openExternal(event.url);
  };
  mainWindow.webContents.on("will-navigate", blockForeignNavigation);
  mainWindow.webContents.on("will-frame-navigate", blockForeignNavigation);
  mainWindow.webContents.on("will-redirect", blockForeignNavigation);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.once("ready-to-show", () => {
    if (process.env.VATRA_SHOW_INACTIVE === "1") {
      mainWindow?.showInactive();
    } else {
      mainWindow?.show();
    }
  });

  mainWindow.on("close", (event) => {
    if (process.platform !== "darwin" || quitting || !mainWindow) return;
    if (!backgroundedOnce) {
      event.preventDefault();
      backgroundedOnce = true;
      mainWindow.hide();
    }
  });

  mainWindow.on("closed", () => {
    for (const subId of [...streamRequests.keys()]) {
      closeBackendStream(subId);
    }
    mainWindow = null;
  });

  mainWindow.webContents.on("context-menu", (_event, params) => {
    if (!params.isEditable) return;
    const editMenu = Menu.buildFromTemplate([
      { label: "撤销", role: "undo", enabled: params.editFlags.canUndo },
      { label: "重做", role: "redo", enabled: params.editFlags.canRedo },
      { type: "separator" },
      { label: "剪切", role: "cut", enabled: params.editFlags.canCut },
      { label: "复制", role: "copy", enabled: params.editFlags.canCopy },
      { label: "粘贴", role: "paste", enabled: params.editFlags.canPaste },
      { label: "全选", role: "selectAll", enabled: params.editFlags.canSelectAll },
    ]);
    if (mainWindow && !mainWindow.isDestroyed()) {
      editMenu.popup({ window: mainWindow });
    }
  });

  await mainWindow.loadFile(rendererHtmlPath());
}

async function dispatchRendererShortcut(key: string, meta = true): Promise<void> {
  if (!mainWindow || mainWindow.isDestroyed()) {
    await createMainWindow();
  }
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.focus();
  await win.webContents
    .executeJavaScript(
      `window.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, metaKey: ${Boolean(meta)}, bubbles: true }));`,
    )
    .catch(() => undefined);
}

function installApplicationMenu(): void {
  const isMac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: "Vatra",
            submenu: [
              { label: "关于 Vatra", role: "about" },
              { type: "separator" },
              {
                label: "设置…",
                accelerator: "CommandOrControl+,",
                click: () => {
                  void dispatchRendererShortcut(",");
                },
              },
              { type: "separator" },
              { label: "服务", role: "services" },
              { type: "separator" },
              { label: "隐藏 Vatra", role: "hide" },
              { label: "隐藏其他应用", role: "hideOthers" },
              { label: "显示全部", role: "unhide" },
              { type: "separator" },
              { label: "退出 Vatra", role: "quit" },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    {
      label: "文件",
      submenu: [
        {
          label: "新建对话",
          accelerator: "CommandOrControl+N",
          click: () => {
            void dispatchRendererShortcut("n");
          },
        },
        { type: "separator" },
        isMac ? { label: "关闭窗口", role: "close" } : { label: "退出", role: "quit" },
      ],
    },
    {
      label: "编辑",
      submenu: [
        { label: "撤销", role: "undo" },
        { label: "重做", role: "redo" },
        { type: "separator" },
        { label: "剪切", role: "cut" },
        { label: "复制", role: "copy" },
        { label: "粘贴", role: "paste" },
        { label: "全选", role: "selectAll" },
      ],
    },
    {
      label: "视图",
      submenu: [
        {
          label: "切换辅助工作台",
          accelerator: "CommandOrControl+B",
          click: () => {
            void dispatchRendererShortcut("b");
          },
        },
        { type: "separator" },
        { label: "重新加载", role: "reload" },
        { label: "强制重新加载", role: "forceReload" },
        { label: "开发者工具", role: "toggleDevTools" },
        { type: "separator" },
        { label: "实际大小", role: "resetZoom" },
        { label: "放大", role: "zoomIn" },
        { label: "缩小", role: "zoomOut" },
        { type: "separator" },
        { label: "切换全屏", role: "togglefullscreen" },
      ],
    },
    {
      label: "窗口",
      submenu: [
        { label: "最小化", role: "minimize" },
        { label: "缩放", role: "zoom" },
        ...(isMac ? [{ type: "separator" as const }, { label: "前置全部窗口", role: "front" as const }] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
  app.quit();
} else {
  app.setName(VATRA_APP_NAME);
  // 数据目录唯一由 data-dir 决定，固定 userData 使主进程、后端与外部 stdio MCP 一致（P-10）。
  app.setPath("userData", resolveDataDir());

  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    app.setAboutPanelOptions({
      applicationName: "Vatra",
      applicationVersion: VATRA_APP_VERSION,
      version: VATRA_APP_VERSION,
      copyright: "Vatra Desktop Workspace",
    });
    installApplicationMenu();
    backendInfo = await startBackendProcess();
    if (powerSaveBlockerId === null) {
      powerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    }
    registerIpc();
    await createMainWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createMainWindow();
      } else if (mainWindow && !mainWindow.isVisible()) {
        mainWindow.show();
      }
    });
  });

  app.on("window-all-closed", () => {
    if (!quitting && (process.platform !== "darwin" || backgroundedOnce)) {
      app.quit();
    }
  });

  app.on("before-quit", () => {
    quitting = true;
    if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlocker.stop(powerSaveBlockerId);
      powerSaveBlockerId = null;
    }
    for (const subId of [...streamRequests.keys()]) {
      closeBackendStream(subId);
    }
    if (backendProc && !backendProc.killed) {
      backendProc.kill("SIGTERM");
    }
  });
}
