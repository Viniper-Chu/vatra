/**
 * 工具整数参数的唯一规格与夹取：默认值、上下限只在规格中声明一次，
 * 工具 schema 的描述文字与执行器的夹取都引用同一规格。
 */
export interface IntArgSpec {
  readonly def: number;
  readonly min: number;
  readonly max: number;
}

/** 缺省、0 或非数值取默认值，再夹到 [min, max] 并取整。 */
export function clampIntArg(raw: unknown, spec: IntArgSpec): number {
  const n = Number(raw ?? spec.def) || spec.def;
  return Math.floor(Math.min(spec.max, Math.max(spec.min, n)));
}
