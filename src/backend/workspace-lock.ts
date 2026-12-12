const pathLockTails = new Map<string, Promise<void>>();

/**
 * 对单个或多个规范化文件路径加字典序异步互斥锁，避免并发写入竞争或跨文件死锁。
 */
export async function withWorkspaceWriteLock<T>(
  targetKeys: string | string[],
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const rawList = Array.isArray(targetKeys) ? targetKeys : [targetKeys];
  const uniqueSorted = [...new Set(rawList.map((k) => k.trim()).filter(Boolean))].sort();
  if (uniqueSorted.length === 0) {
    return fn();
  }

  const acquireOne = async (key: string): Promise<() => void> => {
    const prev = pathLockTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next, () => next);
    pathLockTails.set(key, chained);
    if (signal) {
      // A cancelled waiter must not unlock the operation ahead of it.
      let onAbort: () => void = () => {};
      try {
        signal.throwIfAborted();
        await Promise.race([prev, new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        })]);
      } catch (error) {
        release();
        void chained.then(() => {
          if (pathLockTails.get(key) === chained) pathLockTails.delete(key);
        });
        throw error;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    } else {
      await prev.catch(() => undefined);
    }
    return () => {
      release();
      if (pathLockTails.get(key) === chained) {
        pathLockTails.delete(key);
      }
    };
  };

  const releasers: Array<() => void> = [];
  try {
    for (const key of uniqueSorted) {
      releasers.push(await acquireOne(key));
    }
    return await fn();
  } finally {
    for (let i = releasers.length - 1; i >= 0; i--) {
      releasers[i]?.();
    }
  }
}
