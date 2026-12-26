import { session, type BrowserWindow } from "electron";
import { BROWSER_PARTITION, isAllowedBrowserUrl, isWebUrl } from "../shared/browser-url";

const GRANTED_PERMISSIONS = new Set(["fullscreen", "clipboard-sanitized-write"]);
const configuredSessions = new WeakSet<Electron.Session>();

/**
 * 内置浏览器面板（<webview>）的唯一安全边界：访客页无预加载脚本、无 Node、独立会话分区，
 * 只能加载允许的地址；新窗口在面板内打开，摄像头 / 定位 / 静默下载等权限一律拒绝。
 */
export function installBrowserGuestGuards(win: BrowserWindow): void {
  const guestSession = session.fromPartition(BROWSER_PARTITION);
  if (!configuredSessions.has(guestSession)) {
    configuredSessions.add(guestSession);
    guestSession.setPermissionRequestHandler((_wc, permission, done) => done(GRANTED_PERMISSIONS.has(permission)));
    guestSession.setPermissionCheckHandler((_wc, permission) => GRANTED_PERMISSIONS.has(permission));
    guestSession.on("will-download", (_event, item) => {
      item.cancel();
    });
  }

  win.webContents.on("will-attach-webview", (event, prefs, params) => {
    delete prefs.preload;
    delete (prefs as unknown as Record<string, unknown>).preloadURL;
    prefs.nodeIntegration = false;
    prefs.nodeIntegrationInSubFrames = false;
    prefs.contextIsolation = true;
    prefs.sandbox = true;
    prefs.webSecurity = true;
    prefs.allowRunningInsecureContent = false;
    (prefs as unknown as Record<string, unknown>).navigateOnDragDrop = false;
    if (params.partition !== BROWSER_PARTITION || !isAllowedBrowserUrl(params.src ?? "")) event.preventDefault();
  });

  win.webContents.on("did-attach-webview", (_event, guest) => {
    const guard = (event: { preventDefault(): void; url: string }) => {
      if (!isAllowedBrowserUrl(event.url)) event.preventDefault();
    };
    guest.on("will-navigate", guard);
    guest.on("will-frame-navigate", guard);
    guest.on("will-redirect", guard);
    guest.setWindowOpenHandler(({ url }) => {
      if (isWebUrl(url)) void guest.loadURL(url).catch(() => undefined);
      return { action: "deny" };
    });
  });
}
