import { session, type BrowserWindow } from "electron";
import { BROWSER_PARTITION, isAllowedBrowserUrl, isWebUrl } from "../shared/browser-url";

const GRANTED_PERMISSIONS = new Set(["fullscreen", "clipboard-sanitized-write"]);

/**
 * 内置浏览器面板（<webview>）的唯一安全边界：访客页无预加载脚本、无 Node、独立会话分区，
 * 只能加载允许的地址；新窗口在面板内打开，摄像头 / 定位等权限一律拒绝。
 */
export function installBrowserGuestGuards(win: BrowserWindow): void {
  const guestSession = session.fromPartition(BROWSER_PARTITION);
  guestSession.setPermissionRequestHandler((_wc, permission, done) => done(GRANTED_PERMISSIONS.has(permission)));
  guestSession.setPermissionCheckHandler((_wc, permission) => GRANTED_PERMISSIONS.has(permission));

  win.webContents.on("will-attach-webview", (event, prefs, params) => {
    delete prefs.preload;
    prefs.nodeIntegration = false;
    prefs.nodeIntegrationInSubFrames = false;
    prefs.contextIsolation = true;
    prefs.sandbox = true;
    prefs.webSecurity = true;
    if (params.partition !== BROWSER_PARTITION || !isAllowedBrowserUrl(params.src ?? "")) event.preventDefault();
  });

  win.webContents.on("did-attach-webview", (_event, guest) => {
    const guard = (event: { preventDefault(): void; url: string }) => {
      if (!isAllowedBrowserUrl(event.url)) event.preventDefault();
    };
    guest.on("will-navigate", guard);
    guest.on("will-redirect", guard);
    guest.setWindowOpenHandler(({ url }) => {
      if (isWebUrl(url)) void guest.loadURL(url).catch(() => undefined);
      return { action: "deny" };
    });
  });
}
