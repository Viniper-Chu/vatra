import type { RunManager } from "../../src/backend/run-manager";
import type { ChatStreamEvent } from "../../src/shared/protocol";

const isTerminal = (ev: ChatStreamEvent) =>
  ev.type === "run.completed" || ev.type === "run.error" || ev.type === "run.stopped";

/**
 * 订阅会话事件直到本轮运行结束（completed / error / stopped）。
 * 先订阅再执行 `action`（若给出），避免错过快速结束的事件；`events` 收集期间全部事件；超时则拒绝。
 */
export function waitRunTerminal(
  runs: Pick<RunManager, "subscribe">,
  sessionId: string,
  opts: { action?: () => Promise<unknown>; events?: ChatStreamEvent[]; timeoutMs?: number } = {},
): Promise<ChatStreamEvent> {
  const { action, events, timeoutMs = 30_000 } = opts;
  const done = new Promise<ChatStreamEvent>((resolveDone, rejectDone) => {
    const off = runs.subscribe(sessionId, (ev: ChatStreamEvent) => {
      events?.push(ev);
      if (isTerminal(ev)) {
        clearTimeout(timer);
        off();
        resolveDone(ev);
      }
    });
    const timer = setTimeout(() => {
      off();
      rejectDone(new Error(`waitRunTerminal timeout (${sessionId})`));
    }, timeoutMs);
    timer.unref();
  });
  if (!action) return done;
  // action 失败或超时先于 action 结束时，避免 done 的拒绝成为未处理的 Promise 拒绝
  done.catch(() => {});
  return action().then(() => done);
}
