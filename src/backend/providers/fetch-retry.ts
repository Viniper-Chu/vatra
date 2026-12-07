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
    return Math.min(4000, Math.max(200, Math.round(secs * 1000)));
  }
  return fallbackMs;
}

export async function fetchWithTransientRetry(
  url: string,
  init: RequestInit,
  opts: {
    signal: AbortSignal;
    isLocal?: boolean;
    maxRetries?: number;
  },
): Promise<Response> {
  const { signal, isLocal = false } = opts;
  const maxRetries = isLocal ? 0 : Math.max(0, opts.maxRetries ?? 2);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const backoff = attempt === 0 ? 700 : 1800;
    try {
      const res = await fetch(url, { ...init, signal });
      if (RETRYABLE_HTTP_STATUS.has(res.status) && attempt < maxRetries) {
        const waitMs = parseRetryAfterMs(res, backoff);
        await res.body?.cancel().catch(() => undefined);
        await waitAbortable(waitMs, signal);
        continue;
      }
      return res;
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      const causeCode = (error as { cause?: { code?: string } } | undefined)?.cause?.code ?? "";
      const isTransient = TRANSIENT_NETWORK_RE.test(`${msg} ${causeCode}`);
      if (attempt < maxRetries && isTransient) {
        await waitAbortable(backoff, signal);
        continue;
      }
      throw error;
    }
  }

  return fetch(url, { ...init, signal });
}
