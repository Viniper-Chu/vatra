// 零 eval 确定性初等数学表达式解析器与导数 / 求根工具

type Token =
  | { type: "num"; value: number }
  | { type: "id"; name: string }
  | { type: "op"; op: "+" | "-" | "*" | "/" | "^" }
  | { type: "lparen" }
  | { type: "rparen" }
  | { type: "comma" };

const CONSTANTS: Record<string, number> = {
  e: Math.E,
  pi: Math.PI,
  π: Math.PI,
};

const FUNCTIONS: Record<string, (x: number) => number> = {
  ln: Math.log,
  log: Math.log,
  lg: Math.log10,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  exp: Math.exp,
  sqrt: Math.sqrt,
  abs: Math.abs,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  floor: Math.floor,
  ceil: Math.ceil,
};

function tokenize(raw: string): Token[] {
  const s = raw.replace(/\s+/gu, "");
  const out: Token[] = [];
  let i = 0;

  while (i < s.length) {
    const ch = s[i];
    if ((ch >= "0" && ch <= "9") || ch === ".") {
      let j = i;
      let dotCount = 0;
      while (j < s.length && ((s[j] >= "0" && s[j] <= "9") || (s[j] === "." && dotCount === 0))) {
        if (s[j] === ".") dotCount++;
        j++;
      }
      const val = Number(s.slice(i, j));
      if (!Number.isFinite(val)) throw new Error(`无效数字字面量：${s.slice(i, j)}`);
      out.push({ type: "num", value: val });
      i = j;
      continue;
    }

    if (/[A-Za-z_π]/u.test(ch)) {
      let j = i + 1;
      while (j < s.length && /[A-Za-z_0-9]/u.test(s[j])) {
        j++;
      }
      const word = s.slice(i, j);
      const lower = word.toLowerCase();
      if (FUNCTIONS[lower] || CONSTANTS[lower] !== undefined || lower.length === 1) {
        out.push({ type: "id", name: word });
      } else {
        // 拆解隐式单字母乘法或带函数的后缀，如 kx、lnx
        let cursor = 0;
        while (cursor < word.length) {
          const rest = word.slice(cursor).toLowerCase();
          const fnMatch = Object.keys(FUNCTIONS)
            .sort((a, b) => b.length - a.length)
            .find((fn) => rest.startsWith(fn));
          if (fnMatch) {
            out.push({ type: "id", name: fnMatch });
            cursor += fnMatch.length;
          } else {
            out.push({ type: "id", name: word[cursor] });
            cursor++;
          }
        }
      }
      i = j;
      continue;
    }

    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^") {
      out.push({ type: "op", op: ch });
      i++;
      continue;
    }
    if (ch === "(") {
      out.push({ type: "lparen" });
      i++;
      continue;
    }
    if (ch === ")") {
      out.push({ type: "rparen" });
      i++;
      continue;
    }
    if (ch === ",") {
      out.push({ type: "comma" });
      i++;
      continue;
    }
    throw new Error(`不支持的字符：${ch}`);
  }

  // 插入隐式乘法：2x、2(x+1)、x(x-1)、)(、2sin(x)
  const expanded: Token[] = [];
  const isValueEnd = (t: Token) =>
    t.type === "num" ||
    t.type === "rparen" ||
    (t.type === "id" && !FUNCTIONS[t.name.toLowerCase()]);
  const isValueStart = (t: Token) => t.type === "num" || t.type === "lparen" || t.type === "id";

  for (let idx = 0; idx < out.length; idx++) {
    const cur = out[idx];
    const prev = expanded.at(-1);
    if (prev && isValueEnd(prev) && isValueStart(cur)) {
      expanded.push({ type: "op", op: "*" });
    }
    expanded.push(cur);
  }
  return expanded;
}

export type CompiledMathFn = (x: number, param?: number, paramName?: string) => number;

export function compileMathExpression(raw: string): {
  fn: CompiledMathFn | null;
  error: string | null;
} {
  const source = raw.trim();
  if (!source) return { fn: null, error: "请输入函数表达式" };
  let tokens: Token[];
  try {
    tokens = tokenize(source);
  } catch (err) {
    return { fn: null, error: err instanceof Error ? err.message : String(err) };
  }
  if (tokens.length === 0) return { fn: null, error: "表达式为空" };

  let pos = 0;
  const peek = (): Token | undefined => tokens[pos];
  const consume = (): Token => tokens[pos++];

  const parseExpr = (): CompiledMathFn => {
    let left = parseTerm();
    while (true) {
      const t = peek();
      if (t?.type === "op" && (t.op === "+" || t.op === "-")) {
        consume();
        const right = parseTerm();
        const prevLeft = left;
        left =
          t.op === "+"
            ? (x, p, pn) => prevLeft(x, p, pn) + right(x, p, pn)
            : (x, p, pn) => prevLeft(x, p, pn) - right(x, p, pn);
      } else {
        break;
      }
    }
    return left;
  };

  const parseTerm = (): CompiledMathFn => {
    let left = parseUnary();
    while (true) {
      const t = peek();
      if (t?.type === "op" && (t.op === "*" || t.op === "/")) {
        consume();
        const right = parseUnary();
        const prevLeft = left;
        left =
          t.op === "*"
            ? (x, p, pn) => prevLeft(x, p, pn) * right(x, p, pn)
            : (x, p, pn) => prevLeft(x, p, pn) / right(x, p, pn);
      } else {
        break;
      }
    }
    return left;
  };

  const parseUnary = (): CompiledMathFn => {
    const t = peek();
    if (t?.type === "op" && (t.op === "+" || t.op === "-")) {
      consume();
      const inner = parseUnary();
      return t.op === "-" ? (x, p, pn) => -inner(x, p, pn) : inner;
    }
    return parsePower();
  };

  const parsePower = (): CompiledMathFn => {
    const base = parsePrimary();
    const t = peek();
    if (t?.type === "op" && t.op === "^") {
      consume();
      const exponent = parseUnary();
      return (x, p, pn) => Math.pow(base(x, p, pn), exponent(x, p, pn));
    }
    return base;
  };

  const parsePrimary = (): CompiledMathFn => {
    const t = consume();
    if (!t) throw new Error("表达式意外结束");

    if (t.type === "num") {
      const val = t.value;
      return () => val;
    }

    if (t.type === "lparen") {
      const inner = parseExpr();
      const closing = consume();
      if (!closing || closing.type !== "rparen") {
        throw new Error("缺少闭合右括号 )");
      }
      return inner;
    }

    if (t.type === "id") {
      const lower = t.name.toLowerCase();
      if (FUNCTIONS[lower]) {
        const mathFn = FUNCTIONS[lower];
        const next = peek();
        if (next?.type === "lparen") {
          consume();
          const arg = parseExpr();
          const closing = consume();
          if (!closing || closing.type !== "rparen") {
            throw new Error(`函数 ${t.name} 缺少闭合括号 )`);
          }
          return (x, p, pn) => mathFn(arg(x, p, pn));
        }
        const arg = parseUnary();
        return (x, p, pn) => mathFn(arg(x, p, pn));
      }
      if (CONSTANTS[lower] !== undefined) {
        const val = CONSTANTS[lower];
        return () => val;
      }
      if (lower === "x") {
        return (x) => x;
      }
      if (lower === "k" || lower === "a" || lower === "m" || lower === "t") {
        return (_x, p = 0, pn = "k") => (lower === pn.toLowerCase() ? p : p);
      }
      throw new Error(`未识别的变量或函数：${t.name}`);
    }

    throw new Error("表达式语法错误");
  };

  try {
    const fn = parseExpr();
    if (pos < tokens.length) {
      throw new Error("存在多余未解析片段");
    }
    return { fn, error: null };
  } catch (err) {
    return { fn: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export function numericDerivative(
  fn: CompiledMathFn,
  x: number,
  param = 0,
  paramName = "k",
): number {
  const h = 1e-4;
  const y1 = fn(x - h, param, paramName);
  const y2 = fn(x + h, param, paramName);
  if (!Number.isFinite(y1) || !Number.isFinite(y2)) return Number.NaN;
  return (y2 - y1) / (2 * h);
}

export function findLevelCrossings(
  fn: CompiledMathFn,
  xMin: number,
  xMax: number,
  levelY: number,
  param = 0,
  paramName = "k",
): number[] {
  const steps = 280;
  const dx = (xMax - xMin) / steps;
  if (!(dx > 0)) return [];
  const roots: number[] = [];

  const pushUnique = (val: number) => {
    if (!roots.some((r) => Math.abs(r - val) < 1e-3)) {
      roots.push(val);
    }
  };

  let prevX = xMin;
  let prevVal = fn(prevX, param, paramName) - levelY;
  for (let i = 1; i <= steps; i++) {
    const curX = xMin + i * dx;
    const curVal = fn(curX, param, paramName) - levelY;
    if (Number.isFinite(prevVal) && Number.isFinite(curVal) && Math.abs(curVal - prevVal) < 80) {
      if (Math.abs(prevVal) < 1e-6) {
        pushUnique(prevX);
      } else if (prevVal * curVal < 0) {
        let a = prevX;
        let b = curX;
        let fa = prevVal;
        for (let iter = 0; iter < 36; iter++) {
          const mid = 0.5 * (a + b);
          const fm = fn(mid, param, paramName) - levelY;
          if (!Number.isFinite(fm)) break;
          if (fa * fm <= 0) {
            b = mid;
          } else {
            a = mid;
            fa = fm;
          }
        }
        pushUnique(0.5 * (a + b));
      }
    }
    prevX = curX;
    prevVal = curVal;
  }
  return roots;
}
