import type { ToolSchemaDef } from "./providers/types";
import { runPythonJson } from "./python-runner";

export type MathSympyOperation =
  | "simplify"
  | "solve"
  | "derivative"
  | "extrema"
  | "limit"
  | "integral"
  | "check_equivalence"
  | "evaluate";

export const MATH_SYMPY_SOLVE_TOOL_DEF: ToolSchemaDef = {
  name: "math_sympy_solve",
  description:
    "调用内置 vatre-math-solver（Python 3.14 + SymPy 1.14）进行确定性符号数学验算：化简、求导、单调区间与极值点、解方程/不等式、极限、定/不定积分、数值近似与代数等价性判定。遇到复杂计算或复核结论时优先调用。",
  inputSchema: {
    type: "object",
    properties: {
      operation: {
        type: "string",
        enum: [
          "simplify",
          "solve",
          "derivative",
          "extrema",
          "limit",
          "integral",
          "check_equivalence",
          "evaluate",
        ],
        description: "符号验算操作类型",
      },
      expression: {
        type: "string",
        description: "数学表达式或等式（支持 SymPy 语法与常见 LaTeX，如 2*ln(x)+exp(x)-7*x+4 或 x^2-1=0）",
      },
      targetExpression: {
        type: "string",
        description: "当 operation 为 check_equivalence 时用于比对等价性的第二个表达式",
      },
      variable: {
        type: "string",
        description: "主自变量名，默认 x",
      },
      order: {
        type: "integer",
        description: "求导阶数（默认 1）",
      },
      point: {
        type: "string",
        description: "极限趋近点或代入求值点（如 0、oo、1、e）",
      },
      lower: {
        type: "string",
        description: "定积分下限或区间下界（如 0、-oo）",
      },
      upper: {
        type: "string",
        description: "定积分上限或区间上界（如 pi、oo）",
      },
      domain: {
        type: "string",
        enum: ["reals", "complex", "positive"],
        description: "求解域（实数 reals / 正实数 positive / 复数 complex），默认 reals",
      },
    },
    required: ["operation", "expression"],
  },
};

const SYMPY_WORKER_SCRIPT = String.raw`
import json, re, sys
import sympy as sp
from sympy.parsing.sympy_parser import (
    parse_expr,
    standard_transformations,
    implicit_multiplication_application,
    convert_xor,
)

raw = json.load(sys.stdin)
op = str(raw.get("operation", "simplify")).strip()
expr_str = str(raw.get("expression", "")).strip()
target_str = str(raw.get("targetExpression", "")).strip()
var_name = str(raw.get("variable", "x")).strip() or "x"
domain_kind = str(raw.get("domain", "reals")).strip() or "reals"

if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,12}", var_name):
    var_name = "x"

FORBIDDEN = re.compile(r"(__|import\b|open\b|eval\b|exec\b|os\.|sys\.|subprocess|socket|lambda\b)")
for s in (expr_str, target_str, str(raw.get("point", "")), str(raw.get("lower", "")), str(raw.get("upper", ""))):
    if FORBIDDEN.search(s):
        print(json.dumps({"ok": False, "error": "检测到非法关键字，拒绝执行。"}, ensure_ascii=False))
        sys.exit(0)

def normalize_math_text(s: str) -> str:
    s = s.strip()
    if s.startswith("$$") and s.endswith("$$"):
        s = s[2:-2].strip()
    elif s.startswith("$") and s.endswith("$"):
        s = s[1:-1].strip()
    # Replace common LaTeX constructs cleanly
    for _ in range(4):
        s = re.sub(r"\\d?frac\s*\{([^{}]+)\}\s*\{([^{}]+)\}", r"((\1)/(\2))", s)
        s = re.sub(r"\\sqrt\s*\{([^{}]+)\}", r"sqrt(\1)", s)
    s = s.replace("\\mathrm{e}", "E").replace("\\mathrm{i}", "I")
    s = s.replace("\\ln", "log").replace("\\log", "log")
    s = s.replace("\\sin", "sin").replace("\\cos", "cos").replace("\\tan", "tan")
    s = s.replace("\\exp", "exp").replace("\\pi", "pi").replace("\\infty", "oo")
    s = s.replace("\\cdot", "*").replace("\\times", "*")
    s = s.replace("\\left", "").replace("\\right", "")
    s = s.replace("{", "(").replace("}", ")")
    s = s.replace("^", "**")
    s = re.sub(r"\be\*\*", "E**", s)
    return s.strip()

sym_domain_kwargs = {"real": True} if domain_kind != "complex" else {}
if domain_kind == "positive":
    sym_domain_kwargs = {"positive": True}

var_sym = sp.Symbol(var_name, **sym_domain_kwargs)
local_ns = {
    var_name: var_sym,
    "x": var_sym if var_name == "x" else sp.Symbol("x", real=True),
    "y": sp.Symbol("y", real=True),
    "t": sp.Symbol("t", real=True),
    "a": sp.Symbol("a", real=True),
    "b": sp.Symbol("b", real=True),
    "k": sp.Symbol("k", real=True),
    "n": sp.Symbol("n", integer=True),
    "ln": sp.log,
    "log": sp.log,
    "exp": sp.exp,
    "sin": sp.sin,
    "cos": sp.cos,
    "tan": sp.tan,
    "sqrt": sp.sqrt,
    "abs": sp.Abs,
    "Abs": sp.Abs,
    "pi": sp.pi,
    "E": sp.E,
    "I": sp.I,
    "oo": sp.oo,
    "Eq": sp.Eq,
}

TRANSFORMS = standard_transformations + (implicit_multiplication_application, convert_xor)

def parse_safe(txt: str):
    cleaned = normalize_math_text(txt)
    if "=" in cleaned and not any(k in cleaned for k in ("<=", ">=", "==", "!=")):
        lhs, rhs = cleaned.split("=", 1)
        return sp.Eq(
            parse_expr(lhs, local_dict=local_ns, transformations=TRANSFORMS, evaluate=True),
            parse_expr(rhs, local_dict=local_ns, transformations=TRANSFORMS, evaluate=True),
        )
    return parse_expr(cleaned, local_dict=local_ns, transformations=TRANSFORMS, evaluate=True)

try:
    obj = parse_safe(expr_str)
    out = {"ok": True, "operation": op, "inputLatex": sp.latex(obj)}

    if op == "simplify":
        sim = sp.simplify(obj)
        out["result"] = str(sim)
        out["latex"] = sp.latex(sim)
        out["factored"] = str(sp.factor(sim))

    elif op == "derivative":
        order = max(1, min(6, int(raw.get("order", 1) or 1)))
        expr_body = obj.lhs - obj.rhs if isinstance(obj, sp.Equality) else obj
        d_expr = sp.simplify(sp.diff(expr_body, var_sym, order))
        out["order"] = order
        out["result"] = str(d_expr)
        out["latex"] = sp.latex(d_expr)

    elif op == "extrema":
        expr_body = obj.lhs - obj.rhs if isinstance(obj, sp.Equality) else obj
        d1 = sp.simplify(sp.diff(expr_body, var_sym))
        d2 = sp.simplify(sp.diff(d1, var_sym))
        dom = sp.S.Reals if domain_kind != "complex" else sp.S.Complexes
        if domain_kind == "positive":
            dom = sp.Interval.open(0, sp.oo)
        elif raw.get("lower") is not None and raw.get("upper") is not None:
            lo = parse_safe(str(raw["lower"]))
            hi = parse_safe(str(raw["upper"]))
            dom = sp.Interval(lo, hi)

        crit_raw = []
        try:
            sol_set = sp.solveset(d1, var_sym, domain=dom)
            if isinstance(sol_set, sp.FiniteSet):
                crit_raw = list(sol_set)
            else:
                crit_raw = sp.solve(d1, var_sym)
        except Exception:
            crit_raw = []

        if not crit_raw and domain_kind in ("reals", "positive"):
            # Fallback numeric root probing on sample points
            lo_num = 0.05 if domain_kind == "positive" else -6.0
            hi_num = 6.0
            pts_scan = [lo_num + (hi_num - lo_num) * i / 40.0 for i in range(41)]
            f_d1 = sp.lambdify(var_sym, d1, "math")
            prev_x, prev_y = None, None
            for px in pts_scan:
                try:
                    py = float(f_d1(px))
                    if prev_y is not None and py == py and prev_y == prev_y and py * prev_y <= 0:
                        root = sp.nsolve(d1, var_sym, (prev_x + px) / 2.0)
                        if all(abs(float(root - r)) > 1e-5 for r in crit_raw if r.is_number):
                            crit_raw.append(sp.nsimplify(root, rational=False) if abs(float(root) - round(float(root))) < 1e-6 else root)
                    prev_x, prev_y = px, py
                except Exception:
                    prev_x, prev_y = None, None

        points_info = []
        for c in crit_raw[:12]:
            try:
                val = sp.simplify(expr_body.subs(var_sym, c))
                sec = sp.simplify(d2.subs(var_sym, c))
                c_num = float(sp.N(c)) if c.is_real is not False else None
                val_num = float(sp.N(val)) if val.is_real is not False else None
                sec_num = float(sp.N(sec)) if sec.is_real is not False else None
                nature = "极小值点" if sec_num is not None and sec_num > 1e-9 else ("极大值点" if sec_num is not None and sec_num < -1e-9 else "驻点")
                points_info.append({
                    "x": str(c),
                    "xLatex": sp.latex(c),
                    "xApprox": round(c_num, 6) if c_num is not None else None,
                    "value": str(val),
                    "valueLatex": sp.latex(val),
                    "valueApprox": round(val_num, 6) if val_num is not None else None,
                    "kind": nature,
                })
            except Exception:
                points_info.append({"x": str(c), "kind": "临界点"})

        out["derivativeLatex"] = sp.latex(d1)
        out["derivative"] = str(d1)
        out["secondDerivativeLatex"] = sp.latex(d2)
        out["criticalPoints"] = points_info
        out["result"] = f"f'({var_name}) = {d1}; 驻点 {len(points_info)} 个"
        out["latex"] = sp.latex(d1)

    elif op == "solve":
        expr_eq = obj if isinstance(obj, sp.Equality) else obj
        dom = sp.S.Complexes if domain_kind == "complex" else (sp.Interval.open(0, sp.oo) if domain_kind == "positive" else sp.S.Reals)
        sol_set = sp.solveset(expr_eq, var_sym, domain=dom)
        sol_str = str(sol_set)
        sol_latex = sp.latex(sol_set)
        approx = []
        if isinstance(sol_set, sp.FiniteSet):
            for s_item in list(sol_set)[:12]:
                try:
                    approx.append(round(float(sp.N(s_item)), 6))
                except Exception:
                    pass
        out["result"] = sol_str
        out["latex"] = sol_latex
        if approx:
            out["approx"] = approx

    elif op == "limit":
        pt_raw = str(raw.get("point", "0")).strip() or "0"
        pt_obj = parse_safe(pt_raw)
        expr_body = obj.lhs - obj.rhs if isinstance(obj, sp.Equality) else obj
        lim = sp.limit(expr_body, var_sym, pt_obj)
        out["result"] = str(lim)
        out["latex"] = sp.latex(lim)

    elif op == "integral":
        expr_body = obj.lhs - obj.rhs if isinstance(obj, sp.Equality) else obj
        if raw.get("lower") is not None and raw.get("upper") is not None:
            lo = parse_safe(str(raw["lower"]))
            hi = parse_safe(str(raw["upper"]))
            integ = sp.integrate(expr_body, (var_sym, lo, hi))
        else:
            integ = sp.integrate(expr_body, var_sym)
        out["result"] = str(integ)
        out["latex"] = sp.latex(integ)

    elif op == "check_equivalence":
        if not target_str:
            out = {"ok": False, "error": "check_equivalence 需要提供 targetExpression。"}
        else:
            obj2 = parse_safe(target_str)
            diff = sp.simplify(obj - obj2)
            eq_flag = bool(diff == 0)
            if not eq_flag:
                try:
                    eq_flag = bool(sp.trigsimp(diff) == 0 or sp.expand(diff) == 0)
                except Exception:
                    pass
            out["equivalent"] = eq_flag
            out["difference"] = str(diff)
            out["result"] = "两个表达式数学等价" if eq_flag else f"不等价，差值为 {diff}"
            out["latex"] = sp.latex(diff)

    elif op == "evaluate":
        expr_body = obj.lhs - obj.rhs if isinstance(obj, sp.Equality) else obj
        pt_raw = str(raw.get("point", "")).strip()
        val_expr = expr_body.subs(var_sym, parse_safe(pt_raw)) if pt_raw else expr_body
        sim_val = sp.simplify(val_expr)
        out["result"] = str(sim_val)
        out["latex"] = sp.latex(sim_val)
        try:
            out["approx"] = round(float(sp.N(sim_val)), 8)
        except Exception:
            pass

    else:
        out = {"ok": False, "error": f"不支持的运算类型：{op}"}

    print(json.dumps(out, ensure_ascii=False))
except Exception as exc:
    print(json.dumps({"ok": False, "error": f"SymPy 解析或计算异常：{exc}"}, ensure_ascii=False))
`;

export async function executeMathSympySolve(
  parsedArgs: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ output: string; isError?: boolean; data?: Record<string, unknown> }> {
  const op = String(parsedArgs.operation ?? "simplify").trim();
  const expr = String(parsedArgs.expression ?? "").trim();
  if (!expr) {
    return { output: "math_sympy_solve 需要非空的 expression 参数。", isError: true };
  }

  const res = await runPythonJson<Record<string, unknown>>(
    SYMPY_WORKER_SCRIPT,
    {
      operation: op,
      expression: expr,
      ...(parsedArgs.targetExpression ? { targetExpression: String(parsedArgs.targetExpression) } : {}),
      ...(parsedArgs.variable ? { variable: String(parsedArgs.variable) } : {}),
      ...(parsedArgs.order != null ? { order: Number(parsedArgs.order) } : {}),
      ...(parsedArgs.point != null ? { point: String(parsedArgs.point) } : {}),
      ...(parsedArgs.lower != null ? { lower: String(parsedArgs.lower) } : {}),
      ...(parsedArgs.upper != null ? { upper: String(parsedArgs.upper) } : {}),
      ...(parsedArgs.domain ? { domain: String(parsedArgs.domain) } : {}),
    },
    12000,
    signal,
  );

  if (!res.ok || !res.data) {
    return { output: res.error || "SymPy 符号求解失败。", isError: true };
  }

  return {
    output: JSON.stringify(res.data, null, 2),
    data: res.data,
  };
}
