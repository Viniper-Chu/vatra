import { useSyncExternalStore } from "react";

const CLOCK_TICK_MS = 30_000;
let currentNow = Date.now();
let timerId: number | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  currentNow = Date.now();
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (timerId === null) {
    currentNow = Date.now();
    timerId = window.setInterval(notifyListeners, CLOCK_TICK_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timerId !== null) {
      window.clearInterval(timerId);
      timerId = null;
    }
  };
}

function getSnapshot(): number {
  return currentNow;
}

/** 全局共享单一 30s 相对时间时钟；无订阅者时自动停表。 */
export function useRelativeClockNow(): number {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
