const TEX_SPECIALS: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
  "%": "\\%",
  $: "\\$",
  "&": "\\&",
  "#": "\\#",
  _: "\\_",
  "{": "\\{",
  "}": "\\}",
};

/**
 * 纯文本转义为 LaTeX 正文（唯一实现）。单遍替换，避免先替换反斜杠再转义其 `{}` 的连锁错误。
 */
export function escapeTexSpecialChars(plain: string): string {
  return plain.replace(/[\\~^%$&#_{}]/gu, (ch) => TEX_SPECIALS[ch]!);
}

/**
 * 模型给出的数学片段允许出现的命令（白名单）。数学片段原样进入 XeLaTeX，而 TeX 能以原语直接嵌入任意本机文件
 * （`\XeTeXpdffile`、`\XeTeXpicfile`、`\special`），还能经 `\csname`、`\begin{…}`、`\scantokens`、`\UseName`
 * 等间接拼出命令名——黑名单无法穷尽，因此只放行常用数学排版命令，其余命令一律降级为可见文本。
 */
const SAFE_MATH_COMMANDS = new Set(
  `
alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi omicron pi varpi rho varrho
sigma varsigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega
frac dfrac tfrac cfrac sqrt binom dbinom tbinom tbinom over choose
left right big Big bigg Bigg bigl bigr Bigl Bigr biggl biggr Biggl Biggr middle
sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth ln log lg exp lim limsup liminf sup inf max min
arg deg det dim gcd hom ker Pr mod bmod pmod operatorname
sum prod coprod int iint iiint oint bigcup bigcap bigoplus bigotimes bigvee bigwedge
cdot cdots ldots dots dotsb dotsc vdots ddots times div pm mp ast star circ bullet oplus ominus otimes oslash odot
cap cup setminus wedge vee land lor lnot neg
le leq ge geq leqslant geqslant ne neq approx sim simeq cong equiv propto ll gg prec succ preceq succeq doteq
in notin ni subset supset subseteq supseteq subsetneq supsetneq varsubsetneq nsubseteq emptyset varnothing
forall exists nexists therefore because mid nmid parallel nparallel perp angle measuredangle triangle square
Box lozenge infty partial nabla prime backprime hbar ell Re Im aleph wp imath jmath
to gets rightarrow leftarrow Rightarrow Leftarrow leftrightarrow Leftrightarrow longrightarrow longleftarrow
Longrightarrow Longleftarrow iff implies impliedby mapsto uparrow downarrow updownarrow Uparrow Downarrow nearrow searrow
swarrow nwarrow rightleftharpoons xrightarrow xleftarrow
hat widehat tilde widetilde bar overline underline vec overrightarrow overleftarrow overleftrightarrow dot ddot acute grave
check breve mathring overbrace underbrace overset underset stackrel boxed
mathrm mathbf mathit mathsf mathtt mathcal mathbb mathfrak mathscr boldsymbol bm symbf symup symit text textrm textbf textit mbox
displaystyle textstyle scriptstyle scriptscriptstyle limits nolimits
quad qquad enspace thinspace hspace hfill phantom hphantom vphantom
langle rangle lfloor rfloor lceil rceil lbrace rbrace vert Vert lvert rvert lVert rVert backslash
circledcirc degree celsius percent
not ldotp cdotp colon
mathrel mathbin mathop mathord mathpunct complement subsetneqq supsetneqq nsupseteq nsubset nsupset
nRightarrow nLeftarrow nLeftrightarrow nrightarrow nleftarrow nleq ngeq nless ngtr leqq geqq lneq gneq lneqq gneqq
hline cline bot top frown smile overparen wideparen tag notag xlongequal intercal nolimits
Longleftrightarrow longleftrightarrow backsim rm bf it textcircled pmb bigtriangleup bigtriangledown nleqslant ngeqslant multicolumn mkern
`.split(/\s+/u).filter(Boolean),
);

/** `\begin{…}` / `\end{…}` 允许的数学环境。 */
const SAFE_MATH_ENVIRONMENTS = new Set([
  "cases", "dcases", "rcases", "matrix", "pmatrix", "bmatrix", "Bmatrix", "vmatrix", "Vmatrix", "smallmatrix",
  "array", "aligned", "alignedat", "gathered", "split", "subarray",
]);

/** 允许的控制符号（反斜杠 + 单个非字母字符）。 */
const SAFE_CONTROL_SYMBOLS = new Set([..."\\,;:!> {}|%$&#_()[]"]);

/**
 * 模型数学片段的唯一净化入口（create_pdf 与讲义共用）：白名单内的命令与环境原样保留，
 * 其余命令改为可见的 `\backslash\mathrm{名}`；`^^` 字符码记法拆开，杜绝以字符码拼出反斜杠。
 */
export function sanitizeModelTexMath(math: string): string {
  return math
    .replace(/\^\^/gu, "^{}^")
    // 裸 % 是 TeX 注释，裸 # 在数学模式下是宏参数符，均需安全转义（成对扫描，\\% / \\# 原样保留）
    .replace(/\\[\s\S]|[%#]/gu, (m) => (m === "%" ? "\\%" : m === "#" ? "\\#" : m))
    .replace(/\\(begin|end)\s*\{([^{}]*)\}|\\([A-Za-z]+)|\\([^A-Za-z])|\\$/gu, (whole, beginEnd, env, name, symbol) => {
      if (beginEnd) {
        return SAFE_MATH_ENVIRONMENTS.has(String(env).trim()) ? whole : `\\backslash\\mathrm{${beginEnd}}`;
      }
      if (name) return SAFE_MATH_COMMANDS.has(name) ? whole : `\\backslash\\mathrm{${name}}`;
      if (symbol !== undefined) return SAFE_CONTROL_SYMBOLS.has(symbol) ? whole : `\\backslash ${symbol}`;
      return "\\backslash";
    });
}
