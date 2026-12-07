const pathLockTails = new Map<string, Promise<void>>();

/**
 * 对单个或多个规范化文件路径加字典序异步互斥锁，避免并发写入竞争或跨文件死锁。
 */
export async function withWorkspaceWriteLock<T>(
  targetKeys: string | string[],
  fn: () => Promise<T>,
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
    await prev.catch(() => undefined);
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
