import { errorMessage } from "../../shared/errors";
const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const TRANSIENT_NETWORK_RE = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR_SOCKET|fetch failed|socket hang up/iu;

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfterMs(res: Response, fallbackMs: number): number {
  const raw = res.headers.get("retry-after")?.trim();
  if (!raw) return fallbackMs;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(4500, Math.max(200, Math.round(secs * 1000)));
  }
  return fallbackMs;
}

function hasConnRefused(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  if (rec.code === "ECONNREFUSED") return true;
  if (typeof rec.message === "string" && /ECONNREFUSED/iu.test(rec.message)) return true;
  if (Array.isArray(rec.errors) && rec.errors.some((e) => hasConnRefused(e))) return true;
  return hasConnRefused(rec.cause);
}

export async function fetchWithTransientRetry(
  url: string,
  init: RequestInit,
  opts: {
    signal: AbortSignal;
    isLocal?: boolean;
    maxRetries?: number;
    headerTimeoutMs?: number;
  },
): Promise<Response> {
  const { signal, isLocal = false } = opts;
  const maxRetries = Math.max(0, opts.maxRetries ?? 3);
  const headerTimeoutMs = opts.headerTimeoutMs ?? 300_000;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const backoff = attempt === 0 ? 900 : attempt === 1 ? 2200 : 4500;
    const attemptController = new AbortController();
    let timedOut = false;
    const onOuterAbort = () => attemptController.abort();
    if (signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    signal.addEventListener("abort", onOuterAbort, { once: true });
    const headerTimer =
      headerTimeoutMs > 0 && Number.isFinite(headerTimeoutMs)
        ? setTimeout(() => {
            timedOut = true;
            attemptController.abort();
          }, headerTimeoutMs)
        : null;
    headerTimer?.unref?.();

    try {
      const res = await fetch(url, { ...init, signal: attemptController.signal });
      if (RETRYABLE_HTTP_STATUS.has(res.status) && attempt < maxRetries) {
        const waitMs = parseRetryAfterMs(res, backoff);
        await res.body?.cancel().catch(() => undefined);
        await waitAbortable(waitMs, signal);
        continue;
      }
      return res;
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
      if (timedOut) {
        if (attempt < maxRetries) {
          await waitAbortable(backoff, signal);
          continue;
        }
        throw new Error(
          `模型连接响应超时（>${Math.max(1, Math.round(headerTimeoutMs / 1000))}s 未收到响应头），请检查模型服务或网络状态。`,
        );
      }
      if (error instanceof Error && error.name === "AbortError") {
        throw error;
      }
      const msg = errorMessage(error);
      const causeCode = (error as { cause?: { code?: string } } | undefined)?.cause?.code ?? "";
      if (isLocal && hasConnRefused(error)) {
        throw error;
      }
      const isTransient = TRANSIENT_NETWORK_RE.test(`${msg} ${causeCode}`);
      if (attempt < maxRetries && isTransient) {
        await waitAbortable(backoff, signal);
        continue;
      }
      throw error;
    } finally {
      if (headerTimer) clearTimeout(headerTimer);
      signal.removeEventListener("abort", onOuterAbort);
    }
  }

  return fetch(url, { ...init, signal });
}
