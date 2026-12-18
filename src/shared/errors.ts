/**
 * 抛出值 → 可展示错误文案的唯一权威实现。
 *
 * `catch (err)` 拿到的是 `unknown`：Error 取其 message；其它值在给出 fallback 时用 fallback，
 * 否则退化为 `String(err)`。全仓禁止再手写 `x instanceof Error ? x.message : ...`
 * （由 tests/architecture-governance.test.ts 机检）。
 */
export function errorMessage(err: unknown, fallback?: string): string {
  if (err instanceof Error) return err.message;
  return fallback ?? String(err);
}
