/**
 * SymPy 表达式执行前的唯一安全闸（Python 源码，嵌入各 SymPy 工作脚本）。
 * parse_expr 底层是 eval：必须在全部文本归一化之后、每次 parse_expr 之前对最终文本检查，
 * 否则归一化（如去掉 \left）可拼出被预检漏掉的 __ / import 等片段。
 * 先做 NFKC 归一化并只放行 ASCII（Python 标识符按 NFKC 解析，全角字符可拼出 __）；拒绝：双下划线、属性访问、引号 / 下标 / 反斜杠 / 分号 / 冒号 / 反引号、lambda，以及会求值字符串或触达运行时的函数名。
 * 剩余能力只有调用数学函数与运算，无法构造任意代码。
 */
export const PY_SAFE_MATH_GUARD = String.raw`
import unicodedata
_UNSAFE_MATH_TEXT = re.compile(r"__|['\"\[\]\\;:` + "`" + String.raw`@#$]|[A-Za-z_)\]]\s*\.|\.\s*[A-Za-z_]|\blambda\b")
_UNSAFE_MATH_NAMES = {
    "sympify", "S", "parse_expr", "lambdify", "srepr", "latex", "Lambda", "Function", "var", "symbols",
    "eval", "exec", "compile", "getattr", "setattr", "delattr", "globals", "locals", "vars", "dir",
    "open", "input", "breakpoint", "exit", "quit", "help", "type", "object", "super", "print",
    "str", "repr", "chr", "ord", "bytes", "bytearray", "format", "import", "os", "sys",
    "subprocess", "socket", "init_printing", "preview", "plot",
}

# 白名单兜底：凡能解析到 SymPy 命名空间或 Python 内建对象的名字，必须是下列数学函数 / 常量；
# 其余未知名字会被 parse_expr 当作普通符号，不触达任何对象。
import builtins as _builtins_mod
try:
    import sympy as _sympy_mod  # 工作脚本在此之前已导入 sympy；仅脱离工作脚本单测时可能缺失
    _RESOLVABLE_NAMES = set(dir(_sympy_mod)) | set(dir(_builtins_mod))
except ImportError:
    _RESOLVABLE_NAMES = set(dir(_builtins_mod))
_ALLOWED_MATH_NAMES = {
    "sin", "cos", "tan", "cot", "sec", "csc", "asin", "acos", "atan", "atan2", "acot",
    "sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "exp", "log", "ln", "sqrt", "root", "cbrt",
    "Abs", "abs", "sign", "floor", "ceiling", "factorial", "binomial", "gamma", "Min", "Max", "min", "max",
    "pi", "E", "I", "oo", "zoo", "nan", "Eq", "Ne", "Lt", "Le", "Gt", "Ge", "Rational", "Integer", "Float",
    "Piecewise", "True", "False", "And", "Or", "Not", "Mod", "gcd", "lcm", "re", "im", "arg", "conjugate",
    "diff", "integrate", "limit", "Sum", "Product", "Derivative", "Integral", "Limit",
    "simplify", "expand", "factor", "Interval", "Union", "pow", "round",
}

_MATH_SYMBOLS_TO_ASCII = {
    "π": "pi", "×": "*", "·": "*", "÷": "/", "−": "-", "≤": "<=", "≥": ">=", "≠": "!=", "√": "sqrt", "∞": "oo",
}

def assert_safe_math(text):
    # Python 的分词器会对标识符做 NFKC 归一化（全角 ＿＿ / ｘ 会变成 __ / x），
    # 因此先归一化再检查，且只放行 ASCII；返回值即交给 parse_expr 的文本（检查与执行同一份）。
    s = unicodedata.normalize("NFKC", str(text))
    for k, v in _MATH_SYMBOLS_TO_ASCII.items():
        s = s.replace(k, v)
    if not s.isascii():
        raise ValueError("表达式含不支持的非 ASCII 字符，已拒绝执行。")
    if len(s) > 2000 or _UNSAFE_MATH_TEXT.search(s):
        raise ValueError("表达式含不允许的字符或结构，已拒绝执行。")
    for name in re.findall(r"[A-Za-z_][A-Za-z0-9_]*", s):
        if name in _UNSAFE_MATH_NAMES or (name in _RESOLVABLE_NAMES and name not in _ALLOWED_MATH_NAMES):
            raise ValueError("表达式含不允许的名称「" + name + "」，已拒绝执行。")
    return s
`;
