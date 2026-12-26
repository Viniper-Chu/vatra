import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBlockedPrivateUrl } from "./net-policy";
import type { ToolSchemaDef } from "./providers/types";
import { resolveWorkspaceTarget } from "./workspace-tools";
import { clampIntArg, type IntArgSpec } from "./tools/int-arg";
import { toolAction, toolPathArg } from "../shared/tool-taxonomy";

const BROWSER_WAIT_ARG = { def: 300, min: 0, max: 10000 } satisfies IntArgSpec;

export const BROWSER_AUTOMATE_TOOL_DEF: ToolSchemaDef = {
  name: "browser_automate",
  description:
    "内置无头 Chrome DevTools 浏览器控制工具：支持导航网页/本地前端页面（navigate）、提取带 data-vatra-ref 编号的交互元素快照与控制台报错（snapshot）、点击（click）、表单输入（fill）、按键（press）、下拉选择（select）、滚动（scroll）、执行页面脚本（evaluate）、全页/视口截图并推入工作台预览（screenshot）及关闭会话浏览器（close）。",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["navigate", "snapshot", "click", "fill", "press", "select", "scroll", "evaluate", "screenshot", "close"],
        description: "浏览器操作类型",
      },
      url: { type: "string", description: "navigate 用：目标 http:// 或 https:// 地址（含本地 localhost 测试页）" },
      ref: { type: "integer", description: "click/fill/select 用：来自 snapshot 的元素编号（如 1、2）" },
      selector: { type: "string", description: "可选 CSS 选择器（与 ref 二选一）" },
      value: { type: "string", description: "fill/select 用：输入或选择的文本值" },
      submit: { type: "boolean", description: "fill 后是否自动按 Enter 提交" },
      key: { type: "string", description: "press 用：按键名称（如 Enter、Escape、Tab）" },
      direction: { type: "string", enum: ["down", "up", "top", "bottom"], description: "scroll 用：滚动方向" },
      pixels: { type: "integer", description: "scroll 用：滚动像素" },
      expression: { type: "string", description: "evaluate 用：在页面上下文执行并返回的 JS 表达式" },
      fullPage: { type: "boolean", description: "screenshot 用：是否截取整页" },
      outputPath: { type: "string", description: "screenshot 用：可选截图 PNG 保存路径" },
      waitMs: { type: "integer", description: `动作后额外等待毫秒数（${BROWSER_WAIT_ARG.min}-${BROWSER_WAIT_ARG.max}）` },
    },
    required: ["action"],
  },
};

interface PendingRpc {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class SimpleCdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  readonly consoleErrors: string[] = [];
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id === "number") {
          const slot = this.pending.get(msg.id);
          if (slot) {
            clearTimeout(slot.timer);
            this.pending.delete(msg.id);
            if (msg.error) {
              slot.reject(new Error(msg.error.message || "CDP 调用失败"));
            } else {
              slot.resolve(msg.result);
            }
          }
          return;
        }
        if (msg.method === "Runtime.consoleAPICalled") {
          const typ = String(msg.params?.type ?? "");
          if (typ === "error" || typ === "assert") {
            const args = Array.isArray(msg.params?.args) ? msg.params!.args : [];
            const txt = args.map((a: Record<string, unknown>) => String(a?.value ?? a?.description ?? "")).filter(Boolean).join(" ");
            if (txt) this.pushConsoleError(`[console.${typ}] ${txt.slice(0, 300)}`);
          }
        } else if (msg.method === "Runtime.exceptionThrown") {
          const det = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
          const desc = det?.exception?.description || det?.text || "Uncaught exception";
          this.pushConsoleError(`[exception] ${desc.slice(0, 300)}`);
        }
      } catch {
        // ignore malformed frame
      }
    });
    ws.addEventListener("close", () => {
      this.closed = true;
      for (const slot of this.pending.values()) {
        clearTimeout(slot.timer);
        slot.reject(new Error("浏览器 DevTools 连接已关闭"));
      }
      this.pending.clear();
    });
  }

  private pushConsoleError(msg: string): void {
    this.consoleErrors.push(msg);
    if (this.consoleErrors.length > 20) {
      this.consoleErrors.shift();
    }
  }

  static connect(wsUrl: string, signal?: AbortSignal): Promise<SimpleCdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("连接 Chrome DevTools WebSocket 超时"));
      }, 8000);
      timer.unref?.();
      const onAbort = () => {
        clearTimeout(timer);
        ws.close();
        reject(new DOMException("Aborted", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(new SimpleCdpClient(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error("无法连接 Chrome DevTools WebSocket"));
      });
    });
  }

  call<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, cdpSessionId?: string, timeoutMs = 15000): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error("浏览器 DevTools 连接已断开"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 命令超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      this.ws.send(
        JSON.stringify({
          id,
          method,
          ...(params ? { params } : {}),
          ...(cdpSessionId ? { sessionId: cdpSessionId } : {}),
        }),
      );
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

interface BrowserSessionState {
  sessionId: string;
  child: ChildProcess;
  profileDir: string;
  client: SimpleCdpClient;
  cdpSessionId: string;
  tailLock: Promise<unknown>;
  idleTimer: ReturnType<typeof setTimeout>;
}

const sessions = new Map<string, BrowserSessionState>();

export function resolveChromeBinary(): string | null {
  const candidates = [
    process.env.VATRA_CHROME_PATH?.trim() || "",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function validateBrowserUrl(rawUrl: string, excludedLocalPorts?: ReadonlySet<number>): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`仅允许访问 http:// 或 https:// 页面，已拒绝协议：${parsed.protocol}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    if (excludedLocalPorts?.has(port)) {
      throw new Error(`禁止 browser_automate 访问 Vatra 内部服务端口（${port}）。`);
    }
    return parsed;
  }
  if (isBlockedPrivateUrl(parsed)) {
    throw new Error(`安全策略拦截了内网或受限地址：${parsed.toString()}`);
  }
  return parsed;
}

async function launchSessionBrowser(
  sessionId: string,
  signal: AbortSignal,
  excludedLocalPorts?: ReadonlySet<number>,
): Promise<BrowserSessionState> {
  const existing = sessions.get(sessionId);
  if (existing && existing.child.exitCode === null && !existing.child.killed) {
    refreshIdleTimer(existing);
    return existing;
  }
  if (existing) {
    closeBrowserSession(sessionId);
  }

  const bin = resolveChromeBinary();
  if (!bin) {
    throw new Error("未检测到 Google Chrome 或 Chromium，无法启动内置无头浏览器（可设置 VATRA_CHROME_PATH）。");
  }
  const profileDir = mkdtempSync(join(tmpdir(), "vatra-chrome-"));
  const child = spawn(
    bin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--window-size=1280,860",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      env: process.env,
    },
  );

  const wsUrl = await new Promise<string>((resolveWs, rejectWs) => {
    let buf = "";
    const timer = setTimeout(() => rejectWs(new Error("启动无头 Chrome 等待 DevTools 端口超时")), 12000);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      rejectWs(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const onChunk = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/u.exec(buf);
      if (m?.[1]) {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        child.stderr?.off("data", onChunk);
        child.stderr?.resume();
        resolveWs(m[1]);
      }
    };
    child.stderr?.on("data", onChunk);
    child.once("exit", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      rejectWs(new Error(`无头 Chrome 提前退出（exit=${code ?? "null"}）：${buf.slice(-300)}`));
    });
  }).catch((err) => {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    rmSync(profileDir, { recursive: true, force: true });
    throw err;
  });

  let client: SimpleCdpClient | undefined;
  try {
    client = await SimpleCdpClient.connect(wsUrl, signal);
    const targetsRes = await client.call<{ targetInfos?: Array<{ targetId: string; type: string }> }>("Target.getTargets");
    let pageId = targetsRes.targetInfos?.find((t) => t.type === "page")?.targetId;
    if (!pageId) {
      const created = await client.call<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      pageId = created.targetId;
    }
    const attached = await client.call<{ sessionId: string }>("Target.attachToTarget", {
      targetId: pageId,
      flatten: true,
    });
    const cdpSessionId = attached.sessionId;
    await client.call("Page.enable", {}, cdpSessionId);
    await client.call("Runtime.enable", {}, cdpSessionId);
    await client.call("Network.enable", {}, cdpSessionId);
    const blockedUrls = ["file://*"];
    for (const port of excludedLocalPorts ?? []) {
      blockedUrls.push(
        `http://127.0.0.1:${port}/*`, `http://localhost:${port}/*`, `http://[::1]:${port}/*`, `http://0.0.0.0:${port}/*`,
        `https://127.0.0.1:${port}/*`, `https://localhost:${port}/*`, `https://[::1]:${port}/*`, `https://0.0.0.0:${port}/*`,
        `ws://127.0.0.1:${port}/*`, `ws://localhost:${port}/*`, `ws://[::1]:${port}/*`, `ws://0.0.0.0:${port}/*`,
        `wss://127.0.0.1:${port}/*`, `wss://localhost:${port}/*`, `wss://[::1]:${port}/*`, `wss://0.0.0.0:${port}/*`,
      );
    }
    await client.call("Network.setBlockedURLs", { urls: blockedUrls }, cdpSessionId);
    await client.call("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 860,
      deviceScaleFactor: 2,
      mobile: false,
    }, cdpSessionId);

    const state: BrowserSessionState = {
      sessionId,
      child,
      profileDir,
      client,
      cdpSessionId,
      tailLock: Promise.resolve(),
      idleTimer: setTimeout(() => closeBrowserSession(sessionId), 10 * 60_000),
    };
    state.idleTimer.unref?.();
    sessions.set(sessionId, state);
    return state;
  } catch (err) {
    client?.close();
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    rmSync(profileDir, { recursive: true, force: true });
    throw err;
  }
}

function refreshIdleTimer(state: BrowserSessionState): void {
  clearTimeout(state.idleTimer);
  state.idleTimer = setTimeout(() => closeBrowserSession(state.sessionId), 10 * 60_000);
  state.idleTimer.unref?.();
}

export function closeBrowserSession(sessionId: string): void {
  const st = sessions.get(sessionId);
  if (!st) return;
  sessions.delete(sessionId);
  clearTimeout(st.idleTimer);
  st.client.close();
  try {
    st.child.kill("SIGTERM");
    setTimeout(() => {
      try {
        if (st.child.exitCode === null) st.child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 800).unref?.();
  } catch {
    // ignore
  }
  try {
    rmSync(st.profileDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

export function closeAllBrowserSessions(): void {
  for (const sid of [...sessions.keys()]) {
    closeBrowserSession(sid);
  }
}

async function capturePageSnapshot(st: BrowserSessionState): Promise<string> {
  const expr = `(() => {
    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    document.querySelectorAll("[data-vatra-ref]").forEach((el) => el.removeAttribute("data-vatra-ref"));
    const candidates = [...document.querySelectorAll('a[href], button, input, textarea, select, [role="button"], [onclick]')].filter(isVisible).slice(0, 60);
    const refs = candidates.map((el, i) => {
      const ref = i + 1;
      el.setAttribute("data-vatra-ref", String(ref));
      const tag = el.tagName.toLowerCase();
      const type = el.getAttribute("type") || "";
      const label = (el.getAttribute("aria-label") || el.innerText || el.getAttribute("placeholder") || el.getAttribute("value") || "").replace(/\\s+/g, " ").trim().slice(0, 60);
      const val = (tag === "input" || tag === "textarea" || tag === "select") ? String(el.value ?? "").slice(0, 50) : "";
      return "[" + ref + "] <" + tag + (type ? " " + type : "") + "> " + (label ? JSON.stringify(label) : "") + (val ? " value=" + JSON.stringify(val) : "");
    });
    const text = (document.body?.innerText || "").replace(/\\n{3,}/g, "\\n\\n").trim().slice(0, 3200);
    return { title: document.title || "", url: location.href, refs, text };
  })()`;

  const res = await st.client.call<{ result?: { value?: { title: string; url: string; refs: string[]; text: string } } }>(
    "Runtime.evaluate",
    { expression: expr, returnByValue: true },
    st.cdpSessionId,
  );
  const val = res.result?.value ?? { title: "", url: "", refs: [], text: "" };
  const errTail = st.client.consoleErrors.slice(-5);
  return [
    `页面标题：${val.title || "（无标题）"}`,
    `当前 URL：${val.url}`,
    "",
    `可交互元素（共 ${val.refs.length} 项，使用 click/fill/select 时传 ref）：`,
    val.refs.length > 0 ? val.refs.join("\n") : "（无可见交互控件）",
    "",
    "页面正文摘要：",
    val.text || "（空白页面）",
    ...(errTail.length > 0 ? ["", "控制台错误：", ...errTail] : []),
  ].join("\n");
}

function targetLocatorJs(args: Record<string, unknown>): string {
  if (typeof args.ref === "number" && Number.isFinite(args.ref)) {
    return `document.querySelector('[data-vatra-ref="${Math.trunc(args.ref)}"]')`;
  }
  const sel = String(args.selector ?? "").trim();
  if (!sel) {
    throw new Error("请提供 ref（元素编号）或 selector（CSS 选择器）。");
  }
  return `document.querySelector(${JSON.stringify(sel)})`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function executeBrowserAutomateTool(opts: {
  sessionId: string;
  workspaceRoot: string;
  excludedLocalPorts?: ReadonlySet<number>;
  args: Record<string, unknown>;
  signal: AbortSignal;
}): Promise<{ output: string; isError?: boolean; screenshotPath?: string }> {
  const { sessionId, workspaceRoot, excludedLocalPorts, args, signal } = opts;
  const action = toolAction("browser_automate", args);
  if (action === "close") {
    closeBrowserSession(sessionId);
    return { output: "已关闭当前会话的无头 Chrome 实例并清理临时配置目录。" };
  }

  const st = await launchSessionBrowser(sessionId, signal, excludedLocalPorts);
  const runTask = st.tailLock.then(async () => {
    refreshIdleTimer(st);
    const waitMs = clampIntArg(args.waitMs, BROWSER_WAIT_ARG);

    if (action === "navigate") {
      const rawUrl = String(args.url ?? "").trim();
      if (!rawUrl) return { output: "navigate 需要提供目标 url。", isError: true };
      const validUrl = validateBrowserUrl(rawUrl, excludedLocalPorts);
      st.client.consoleErrors.length = 0;
      await st.client.call("Page.navigate", { url: validUrl.toString() }, st.cdpSessionId);
      await sleep(Math.max(400, waitMs));
      return { output: await capturePageSnapshot(st) };
    }

    if (action === "snapshot") {
      return { output: await capturePageSnapshot(st) };
    }

    if (action === "click") {
      const locator = targetLocatorJs(args);
      const boxRes = await st.client.call<{ result?: { value?: { found: boolean; x: number; y: number } } }>(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const el = ${locator};
            if (!el) return { found: false, x: 0, y: 0 };
            el.scrollIntoView({ block: "center", inline: "center" });
            const r = el.getBoundingClientRect();
            return { found: true, x: r.left + r.width / 2, y: r.top + r.height / 2 };
          })()`,
          returnByValue: true,
        },
        st.cdpSessionId,
      );
      const info = boxRes.result?.value;
      if (!info?.found) {
        return { output: "未找到要点击的元素（请先确认 ref 或 CSS 选择器）。", isError: true };
      }
      if (info.x > 0 && info.y > 0) {
        await st.client.call("Input.dispatchMouseEvent", { type: "mousePressed", x: info.x, y: info.y, button: "left", clickCount: 1 }, st.cdpSessionId);
        await st.client.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: info.x, y: info.y, button: "left", clickCount: 1 }, st.cdpSessionId);
      } else {
        await st.client.call("Runtime.evaluate", { expression: `${locator}?.click()` }, st.cdpSessionId);
      }
      await sleep(waitMs);
      return { output: await capturePageSnapshot(st) };
    }

    if (action === "fill") {
      const locator = targetLocatorJs(args);
      const val = String(args.value ?? "");
      const submit = Boolean(args.submit);
      const fillRes = await st.client.call<{ result?: { value?: { ok: boolean } } }>(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const el = ${locator};
            if (!el) return { ok: false };
            el.scrollIntoView({ block: "center" });
            el.focus();
            const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            if (setter) setter.call(el, ${JSON.stringify(val)});
            else el.value = ${JSON.stringify(val)};
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return { ok: true };
          })()`,
          returnByValue: true,
        },
        st.cdpSessionId,
      );
      if (!fillRes.result?.value?.ok) {
        return { output: "未找到待填充的输入控件。", isError: true };
      }
      if (submit) {
        await st.client.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, st.cdpSessionId);
        await st.client.call("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }, st.cdpSessionId);
      }
      await sleep(waitMs);
      return { output: await capturePageSnapshot(st) };
    }

    if (action === "select") {
      const locator = targetLocatorJs(args);
      const val = String(args.value ?? "");
      const selRes = await st.client.call<{ result?: { value?: { ok: boolean } } }>(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const el = ${locator};
            if (!el) return { ok: false };
            el.value = ${JSON.stringify(val)};
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return { ok: true };
          })()`,
          returnByValue: true,
        },
        st.cdpSessionId,
      );
      if (!selRes.result?.value?.ok) return { output: "未找到下拉选择控件。", isError: true };
      await sleep(waitMs);
      return { output: await capturePageSnapshot(st) };
    }

    if (action === "press") {
      const key = String(args.key ?? "Enter").trim() || "Enter";
      const codeMap: Record<string, number> = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowDown: 40, ArrowUp: 38 };
      const vk = codeMap[key] ?? 0;
      await st.client.call("Input.dispatchKeyEvent", { type: "keyDown", key, ...(vk ? { windowsVirtualKeyCode: vk } : {}) }, st.cdpSessionId);
      await st.client.call("Input.dispatchKeyEvent", { type: "keyUp", key, ...(vk ? { windowsVirtualKeyCode: vk } : {}) }, st.cdpSessionId);
      await sleep(waitMs);
      return { output: await capturePageSnapshot(st) };
    }

    if (action === "scroll") {
      const dir = String(args.direction ?? "down");
      const px = Math.max(50, Math.min(5000, Number(args.pixels ?? 560) || 560));
      const expr =
        dir === "top"
          ? "window.scrollTo(0, 0)"
          : dir === "bottom"
            ? "window.scrollTo(0, document.body.scrollHeight)"
            : `window.scrollBy(0, ${dir === "up" ? -px : px})`;
      await st.client.call("Runtime.evaluate", { expression: expr }, st.cdpSessionId);
      await sleep(200);
      return { output: await capturePageSnapshot(st) };
    }

    if (action === "evaluate") {
      const expression = String(args.expression ?? "").trim();
      if (!expression) return { output: "evaluate 需要提供 JS expression。", isError: true };
      const evalRes = await st.client.call<{ result?: { value?: unknown; description?: string }; exceptionDetails?: { text?: string } }>(
        "Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true },
        st.cdpSessionId,
      );
      if (evalRes.exceptionDetails) {
        return { output: `脚本执行异常：${evalRes.exceptionDetails.text ?? "Error"}`, isError: true };
      }
      const val = evalRes.result?.value !== undefined ? JSON.stringify(evalRes.result.value, null, 2) : evalRes.result?.description ?? "undefined";
      return { output: val };
    }

    if (action === "screenshot") {
      const shotRes = await st.client.call<{ data: string }>(
        "Page.captureScreenshot",
        { format: "png", captureBeyondViewport: Boolean(args.fullPage) },
        st.cdpSessionId,
      );
      const rawOut = toolPathArg(args.outputPath) || join(".vatra-browser", `shot-${Date.now()}.png`);
      const target = resolveWorkspaceTarget(workspaceRoot, rawOut);
      mkdirSync(join(target.absPath, ".."), { recursive: true });
      writeFileSync(target.absPath, Buffer.from(shotRes.data, "base64"));
      const display = target.displayPath;
      return {
        output: `已保存浏览器页面截图：${display}`,
        screenshotPath: target.absPath,
      };
    }

    return { output: `未知的 browser_automate 操作：${action}`, isError: true };
  });

  st.tailLock = runTask.catch(() => undefined);
  return runTask;
}
