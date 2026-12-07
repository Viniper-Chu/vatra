export interface SseFrame {
  event?: string;
  data: string;
}

export async function* readSseFrames(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  idleTimeoutMs = 150_000,
): AsyncIterable<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const abortListener = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abortListener, { once: true });

  const readNextChunk = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (!(idleTimeoutMs > 0 && Number.isFinite(idleTimeoutMs))) {
      return reader.read();
    }
    return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        void reader.cancel().catch(() => {});
        reject(
          new Error(
            `模型流式生成无响应超时（超过 ${Math.max(1, Math.round(idleTimeoutMs / 1000))}s 未收到新数据），已自动解除卡死状态。`,
          ),
        );
      }, idleTimeoutMs);
      timer.unref?.();
      reader.read().then(
        (res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(res);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  };

  const flush = (): SseFrame | undefined => {
    if (dataLines.length === 0 && !currentEvent) return undefined;
    const frame: SseFrame = {
      ...(currentEvent ? { event: currentEvent } : {}),
      data: dataLines.join("\n"),
    };
    currentEvent = undefined;
    dataLines = [];
    return frame;
  };

  try {
    while (true) {
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const { value, done } = await readNextChunk();
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIndex: number;
      while ((nlIndex = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, nlIndex);
        buffer = buffer.slice(nlIndex + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);

        if (line === "") {
          const frame = flush();
          if (frame) yield frame;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon >= 0 ? line.slice(0, colon) : line;
        let val = colon >= 0 ? line.slice(colon + 1) : "";
        if (val.startsWith(" ")) val = val.slice(1);

        if (field === "event") currentEvent = val;
        else if (field === "data") dataLines.push(val);
      }
    }

    buffer += decoder.decode();
    if (signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/u)) {
        if (!rawLine || rawLine.startsWith(":")) continue;
        if (rawLine.startsWith("data:")) {
          const v = rawLine.slice(5);
          dataLines.push(v.startsWith(" ") ? v.slice(1) : v);
        }
      }
    }
    const tail = flush();
    if (tail) yield tail;
  } finally {
    signal.removeEventListener("abort", abortListener);
    try {
      reader.releaseLock();
    } catch {
      // 忽略已释放的 reader
    }
  }
}
