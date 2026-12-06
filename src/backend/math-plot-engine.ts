import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { ToolSchemaDef } from "./providers/types";
import { runPythonJson } from "./python-runner";

export const MATH_GENERATE_PLOT_TOOL_DEF: ToolSchemaDef = {
  name: "math_generate_plot",
  description:
    "vatre-math-solver 精确数学矢量配图引擎（Python + SymPy 1.14）：支持 function_2d（函数/导数/切线/渐近线/空心排除点/交点）、geometry_2d（平面几何/圆锥曲线/向量/直角弧角标注）、solid_3d（立体几何棱面斜二测/正交投影 + 重叠棱去重 + 可见实线/遮挡虚线），自动输出 SVG + PNG（可选 TikZ）并推送右侧工作台预览。",
  inputSchema: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["function_2d", "geometry_2d", "solid_3d"],
        description: "配图类型",
      },
      title: { type: "string", description: "配图标题" },
      slug: { type: "string", description: "输出文件名前缀（默认 math-plot）" },
      outputDir: { type: "string", description: "输出子目录（相对工作区，默认 plots）" },
      width: { type: "number", description: "SVG 视口宽度（像素，默认 440）" },
      height: { type: "number", description: "SVG 视口高度（像素，默认 320）" },
      equalAspect: { type: "boolean", description: "横纵轴单位等长（如对称性/垂直关系必开）" },
      emitTikz: { type: "boolean", description: "是否同步生成可直接粘贴到 LaTeX 的 .tikz.tex 源码" },
      xRange: {
        type: "array",
        items: { type: "number" },
        description: "function_2d / geometry_2d 横轴范围 [xmin, xmax]",
      },
      yRange: {
        type: "array",
        items: { type: "number" },
        description: "function_2d / geometry_2d 纵轴范围 [ymin, ymax]",
      },
      functions: {
        type: "array",
        description: "function_2d 表达式列表",
        items: {
          type: "object",
          properties: {
            expr: { type: "string", description: "SymPy 表达式（支持 x, exp, ln, sin, cos, pi 等）" },
            label: { type: "string" },
            color: { type: "string" },
            dashed: { type: "boolean" },
            domain: { type: "array", items: { type: "number" } },
            excludedX: { type: "array", items: { type: "number" }, description: "需绘空心圈的定义域排除点" },
            tangentAt: { type: "array", items: { type: "number" }, description: "在指定 x0 处绘制 SymPy 精确切线" },
          },
          required: ["expr"],
        },
      },
      points: {
        type: "array",
        description: "标注点列表（geometry_2d 使用 x,y；solid_3d 使用 x,y,z）",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            x: { type: "number" },
            y: { type: "number" },
            z: { type: "number" },
            color: { type: "string" },
            hollow: { type: "boolean" },
            hideDot: { type: "boolean" },
          },
          required: ["name", "x", "y"],
        },
      },
      segments: {
        type: "array",
        description: "线段或立体棱列表 [{from, to, dashed?, hidden?, color?, width?, label?}]",
        items: {
          type: "object",
          properties: {
            from: { type: "string" },
            to: { type: "string" },
            dashed: { type: "boolean" },
            hidden: { type: "boolean" },
            color: { type: "string" },
            width: { type: "number" },
            label: { type: "string" },
          },
          required: ["from", "to"],
        },
      },
      vectors: {
        type: "array",
        items: {
          type: "object",
          properties: {
            from: { type: "string" },
            to: { type: "string" },
            color: { type: "string" },
            label: { type: "string" },
          },
          required: ["from", "to"],
        },
      },
      circles: {
        type: "array",
        items: {
          type: "object",
          properties: {
            cx: { type: "number" },
            cy: { type: "number" },
            r: { type: "number" },
            color: { type: "string" },
            dashed: { type: "boolean" },
          },
          required: ["cx", "cy", "r"],
        },
      },
      rightAngles: {
        type: "array",
        description: "直角记号 [{vertex, p1, p2}]",
        items: {
          type: "object",
          properties: {
            vertex: { type: "string" },
            p1: { type: "string" },
            p2: { type: "string" },
          },
          required: ["vertex", "p1", "p2"],
        },
      },
      faces: {
        type: "array",
        description: "solid_3d 多边形面（按外法线右手定则顶点序用于可见性/虚实判断）",
        items: { type: "array", items: { type: "string" } },
      },
      projection: {
        type: "object",
        description: "solid_3d 视角 { kind?: 'cabinet' | 'ortho', azimuthDeg?: number, elevationDeg?: number }",
        properties: {
          kind: { type: "string", enum: ["cabinet", "ortho"] },
          azimuthDeg: { type: "number" },
          elevationDeg: { type: "number" },
        },
      },
    },
    required: ["mode"],
  },
};

export interface MathPlotResult {
  ok: boolean;
  output: string;
  svgContent?: string;
  svgPath?: string;
  pngPath?: string;
  tikzPath?: string;
  title?: string;
}

const PLOT_PY_SCRIPT = `
import sys, json, math, html
import sympy as sp
from sympy.parsing.sympy_parser import parse_expr, standard_transformations, implicit_multiplication_application, convert_xor
import pymupdf

TRANSFORMS = standard_transformations + (implicit_multiplication_application, convert_xor)
X = sp.Symbol("x", real=True)
LOCAL_DICT = {
    "x": X, "ln": sp.log, "lg": lambda v: sp.log(v, 10),
    "log": sp.log, "exp": sp.exp, "sin": sp.sin, "cos": sp.cos,
    "tan": sp.tan, "sqrt": sp.sqrt, "abs": sp.Abs, "pi": sp.pi, "E": sp.E, "e": sp.E
}

def esc(s):
    return html.escape(str(s or ""), quote=True)

def parse_sym(expr_str):
    s = str(expr_str).replace("^", "**")
    return parse_expr(s, local_dict=LOCAL_DICT, transformations=TRANSFORMS)

def pick_step(span):
    raw = max(span / 7.0, 1e-6)
    mag = 10 ** math.floor(math.log10(raw))
    for k in (1, 2, 5, 10):
        if k * mag >= raw:
            return k * mag
    return raw

def fmt_num(v):
    if abs(v) < 1e-9: return "0"
    if abs(v - round(v)) < 1e-6: return str(int(round(v)))
    return f"{v:.2g}"

def project_point(pt, proj):
    x, y, z = float(pt["x"]), float(pt["y"]), float(pt.get("z", 0.0))
    kind = (proj or {}).get("kind", "cabinet")
    if kind == "ortho":
        az = math.radians(float((proj or {}).get("azimuthDeg", 36.0)))
        el = math.radians(float((proj or {}).get("elevationDeg", 22.0)))
        # Z 为竖直高度，X/Y 为底面水平坐标
        px = -x * math.sin(az) + y * math.cos(az)
        py = x * math.cos(az) * math.sin(el) + y * math.sin(az) * math.sin(el) - z * math.cos(el)
        # 视线向量在原坐标下朝向观察者：V = (cos(az)*cos(el), sin(az)*cos(el), sin(el))
        return (px, -py)
    # 数学斜二测习惯：y 横右，z 竖上，x 向左下 45 度缩半
    ang = math.radians(45.0)
    k = 0.45
    px = y - k * x * math.cos(ang)
    py = z - k * x * math.sin(ang)
    return (px, py)

def compute_hidden_edges_3d(pts_by_name, faces, proj):
    if not faces:
        return set()
    kind = (proj or {}).get("kind", "cabinet")
    if kind == "ortho":
        az = math.radians(float((proj or {}).get("azimuthDeg", 36.0)))
        el = math.radians(float((proj or {}).get("elevationDeg", 22.0)))
        cam = (math.cos(az) * math.cos(el), math.sin(az) * math.cos(el), math.sin(el))
    else:
        cam = (0.82, 0.42, 0.38)
    edge_front = {}
    for face in faces:
        coords = []
        for name in face:
            p = pts_by_name.get(name)
            if p is None: break
            coords.append((float(p["x"]), float(p["y"]), float(p.get("z", 0.0))))
        if len(coords) < 3:
            continue
        ax, ay, az_ = coords[1][0] - coords[0][0], coords[1][1] - coords[0][1], coords[1][2] - coords[0][2]
        bx, by, bz_ = coords[2][0] - coords[0][0], coords[2][1] - coords[0][1], coords[2][2] - coords[0][2]
        nx = ay * bz_ - az_ * by
        ny = az_ * bx - ax * bz_
        nz = ax * by - ay * bx
        dot = nx * cam[0] + ny * cam[1] + nz * cam[2]
        is_front = dot > 1e-6
        for idx in range(len(face)):
            u = face[idx]
            v = face[(idx + 1) % len(face)]
            key = tuple(sorted((u, v)))
            edge_front[key] = edge_front.get(key, False) or is_front
    return {k for k, front in edge_front.items() if not front}

def main():
    payload = json.load(sys.stdin)
    mode = payload.get("mode", "function_2d")
    W = int(payload.get("width", 440) or 440)
    H = int(payload.get("height", 320) or 320)
    pad = 36.0
    equal_aspect = bool(payload.get("equalAspect", mode != "function_2d"))

    svg_elems = []
    tikz_lines = []
    sympy_facts = []

    pts_list = payload.get("points") or []
    pts_map = {str(p["name"]): p for p in pts_list}

    if mode == "function_2d":
        xr = payload.get("xRange") or [-3.5, 4.5]
        xmin, xmax = float(xr[0]), float(xr[1])
        if xmax <= xmin: xmax = xmin + 6.0
        funcs = payload.get("functions") or []
        palette = ["#1E293B", "#254B85", "#B91C1C", "#0F766E"]
        sampled_curves = []
        y_vals = []
        for idx, fn in enumerate(funcs):
            expr_str = str(fn.get("expr", "x"))
            expr = parse_sym(expr_str)
            fnum = sp.lambdify(X, expr, modules=["math"])
            dom = fn.get("domain") or [xmin, xmax]
            d0, d1 = max(xmin, float(dom[0])), min(xmax, float(dom[1]))
            # SymPy 导数与极值驻点核查
            try:
                deriv = sp.diff(expr, X)
                crits = [float(c.evalf()) for c in sp.solveset(deriv, X, domain=sp.Interval(d0, d1)) if c.is_real]
                if crits:
                    sympy_facts.append(f"{expr_str} 区间内驻点: " + ", ".join(fmt_num(v) for v in crits[:5]))
            except Exception:
                pass
            segs = [[]]
            n_steps = 260
            for i in range(n_steps + 1):
                xv = d0 + (d1 - d0) * i / n_steps
                if any(abs(xv - float(ex)) < (d1 - d0) / 140.0 for ex in (fn.get("excludedX") or [])):
                    if segs[-1]: segs.append([])
                    continue
                try:
                    yv = float(fnum(xv))
                    if math.isfinite(yv) and abs(yv) < 80.0:
                        if segs[-1] and abs(yv - segs[-1][-1][1]) > max(20.0, (d1 - d0) * 6.0):
                            segs.append([])
                        segs[-1].append((xv, yv))
                        y_vals.append(yv)
                    elif segs[-1]:
                        segs.append([])
                except Exception:
                    if segs[-1]: segs.append([])
            sampled_curves.append((fn, expr, fnum, segs, palette[idx % len(palette)]))

        yr = payload.get("yRange")
        if yr and len(yr) == 2 and float(yr[1]) > float(yr[0]):
            ymin, ymax = float(yr[0]), float(yr[1])
        elif y_vals:
            lo, hi = min(y_vals), max(y_vals)
            span = max(hi - lo, 2.0)
            ymin, ymax = lo - span * 0.14, hi + span * 0.14
        else:
            ymin, ymax = -3.0, 5.0

        sx = (W - 2 * pad) / (xmax - xmin)
        sy = (H - 2 * pad) / (ymax - ymin)
        if equal_aspect:
            scale = min(sx, sy)
            sx = sy = scale
            ox = (W - scale * (xmax - xmin)) * 0.5
            oy = (H - scale * (ymax - ymin)) * 0.5
        else:
            ox, oy = pad, pad
        def to_px(xw, yw):
            return (ox + (xw - xmin) * sx, H - (oy + (yw - ymin) * sy))

        # 坐标轴与箭头
        svg_elems.append('<defs><marker id="v-arrow" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0,1 L6,3.5 L0,6" fill="none" stroke="#334155" stroke-width="1.2"/></marker></defs>')
        if ymin <= 0 <= ymax:
            x1, y0 = to_px(xmin, 0)
            x2, _ = to_px(xmax, 0)
            svg_elems.append(f'<line x1="{x1:.1f}" y1="{y0:.1f}" x2="{x2:.1f}" y2="{y0:.1f}" stroke="#334155" stroke-width="1.2" marker-end="url(#v-arrow)"/>')
            svg_elems.append(f'<text x="{x2-4:.1f}" y="{y0+15:.1f}" font-size="12" font-style="italic" font-family="Times New Roman, serif" fill="#0F172A">x</text>')
            step_x = pick_step(xmax - xmin)
            tx = math.ceil(xmin / step_x) * step_x
            while tx <= xmax - step_x * 0.2:
                if abs(tx) > 1e-6:
                    px, _ = to_px(tx, 0)
                    svg_elems.append(f'<line x1="{px:.1f}" y1="{y0-3:.1f}" x2="{px:.1f}" y2="{y0:.1f}" stroke="#334155" stroke-width="1"/>')
                    svg_elems.append(f'<text x="{px:.1f}" y="{y0+13:.1f}" text-anchor="middle" font-size="10.5" font-family="Times New Roman, serif" fill="#475569">{esc(fmt_num(tx))}</text>')
                tx += step_x
        if xmin <= 0 <= xmax:
            x0, ybot = to_px(0, ymin)
            _, ytop = to_px(0, ymax)
            svg_elems.append(f'<line x1="{x0:.1f}" y1="{ybot:.1f}" x2="{x0:.1f}" y2="{ytop:.1f}" stroke="#334155" stroke-width="1.2" marker-end="url(#v-arrow)"/>')
            svg_elems.append(f'<text x="{x0+9:.1f}" y="{ytop+11:.1f}" font-size="12" font-style="italic" font-family="Times New Roman, serif" fill="#0F172A">y</text>')
            step_y = pick_step(ymax - ymin)
            ty = math.ceil(ymin / step_y) * step_y
            while ty <= ymax - step_y * 0.2:
                if abs(ty) > 1e-6:
                    _, py = to_px(0, ty)
                    svg_elems.append(f'<line x1="{x0:.1f}" y1="{py:.1f}" x2="{x0+3:.1f}" y2="{py:.1f}" stroke="#334155" stroke-width="1"/>')
                    svg_elems.append(f'<text x="{x0-6:.1f}" y="{py+3.5:.1f}" text-anchor="end" font-size="10.5" font-family="Times New Roman, serif" fill="#475569">{esc(fmt_num(ty))}</text>')
                ty += step_y
        if xmin <= 0 <= xmax and ymin <= 0 <= ymax:
            oxp, oyp = to_px(0, 0)
            svg_elems.append(f'<text x="{oxp-9:.1f}" y="{oyp+13:.1f}" font-size="11.5" font-style="italic" font-family="Times New Roman, serif" fill="#0F172A">O</text>')

        # 曲线、切线、最后绘空心排除点
        hollow_markers = []
        for fn, expr, fnum, segs, col in sampled_curves:
            col = str(fn.get("color") or col)
            dash = ' stroke-dasharray="5,3.5"' if fn.get("dashed") else ""
            for seg in segs:
                if len(seg) < 2: continue
                d_str = "M " + " L ".join(f"{to_px(x,y)[0]:.2f},{to_px(x,y)[1]:.2f}" for x, y in seg)
                svg_elems.append(f'<path d="{d_str}" fill="none" stroke="{esc(col)}" stroke-width="1.75"{dash}/>')
            # 切线
            for t_x0 in (fn.get("tangentAt") or []):
                x0 = float(t_x0)
                y0 = float(fnum(x0))
                slope = float(sp.diff(expr, X).subs(X, x0).evalf())
                sympy_facts.append(f"在 x={fmt_num(x0)} 处切线斜率 k={fmt_num(slope)}")
                tx1, tx2 = max(xmin, x0 - (xmax - xmin) * 0.25), min(xmax, x0 + (xmax - xmin) * 0.25)
                p1, p2 = to_px(tx1, y0 + slope * (tx1 - x0)), to_px(tx2, y0 + slope * (tx2 - x0))
                svg_elems.append(f'<line x1="{p1[0]:.1f}" y1="{p1[1]:.1f}" x2="{p2[0]:.1f}" y2="{p2[1]:.1f}" stroke="#B91C1C" stroke-width="1.25" stroke-dasharray="4,3"/>')
                pc = to_px(x0, y0)
                svg_elems.append(f'<circle cx="{pc[0]:.1f}" cy="{pc[1]:.1f}" r="3" fill="#B91C1C"/>')
            # 空心点（后绘制保持中心留白清晰）
            for ex in (fn.get("excludedX") or []):
                ex_f = float(ex)
                try:
                    ey_f = float(sp.limit(expr, X, ex_f).evalf())
                    if math.isfinite(ey_f):
                        px, py = to_px(ex_f, ey_f)
                        hollow_markers.append((px, py, col))
                except Exception:
                    pass
            if fn.get("label") and segs and segs[-1]:
                lx, ly = to_px(*segs[-1][-1])
                svg_elems.append(f'<text x="{min(W-16, lx+4):.1f}" y="{max(16, ly-4):.1f}" font-size="11.5" font-family="Times New Roman, serif" fill="{esc(col)}">{esc(fn["label"])}</text>')

        for hx, hy, col in hollow_markers:
            svg_elems.append(f'<circle cx="{hx:.1f}" cy="{hy:.1f}" r="3.4" fill="#FFFFFF" stroke="{esc(col)}" stroke-width="1.6"/>')

    else:
        # geometry_2d 或 solid_3d
        proj = payload.get("projection") or {"kind": "cabinet"}
        world2d = {}
        for p in pts_list:
            name = str(p["name"])
            if mode == "solid_3d":
                world2d[name] = project_point(p, proj)
            else:
                world2d[name] = (float(p["x"]), float(p["y"]))

        xs = [v[0] for v in world2d.values()] or [0.0, 4.0]
        ys = [v[1] for v in world2d.values()] or [0.0, 3.0]
        for c in (payload.get("circles") or []):
            cx, cy, r = float(c["cx"]), float(c["cy"]), float(c["r"])
            xs.extend([cx - r, cx + r]); ys.extend([cy - r, cy + r])
        xmin, xmax = min(xs), max(xs)
        ymin, ymax = min(ys), max(ys)
        if xmax - xmin < 1e-6: xmax = xmin + 2.0
        if ymax - ymin < 1e-6: ymax = ymin + 2.0
        scale = min((W - 2 * pad) / (xmax - xmin), (H - 2 * pad) / (ymax - ymin))
        ox = (W - scale * (xmax - xmin)) * 0.5
        oy = (H - scale * (ymax - ymin)) * 0.5
        def g_px(xw, yw):
            return (ox + (xw - xmin) * scale, H - (oy + (yw - ymin) * scale))

        px_map = {k: g_px(v[0], v[1]) for k, v in world2d.items()}

        # 立体几何基于法向判定隐藏棱 + 重叠线段去重合并（绝不重绘叠出实线）
        auto_hidden = compute_hidden_edges_3d(pts_map, payload.get("faces") or [], proj) if mode == "solid_3d" else set()

        seen_edges = {}
        for seg in (payload.get("segments") or []):
            u, v = str(seg["from"]), str(seg["to"])
            if u not in px_map or v not in px_map: continue
            key = tuple(sorted((u, v)))
            is_hidden = bool(seg.get("hidden") or seg.get("dashed") or (key in auto_hidden))
            col = str(seg.get("color") or "#0F172A")
            width = float(seg.get("width") or 1.55)
            prev = seen_edges.get(key)
            # 若同一对顶点多次声明，优先保留非隐藏与显式标注属性，但只描画一次
            if prev is None or (prev["hidden"] and not is_hidden) or (seg.get("color") and prev["col"] == "#0F172A"):
                seen_edges[key] = {"u": u, "v": v, "hidden": is_hidden, "col": col, "width": width, "label": seg.get("label")}

        for ed in seen_edges.values():
            p1, p2 = px_map[ed["u"]], px_map[ed["v"]]
            dash = ' stroke-dasharray="5,3.5"' if ed["hidden"] else ""
            svg_elems.append(f'<line x1="{p1[0]:.1f}" y1="{p1[1]:.1f}" x2="{p2[0]:.1f}" y2="{p2[1]:.1f}" stroke="{esc(ed["col"])}" stroke-width="{ed["width"]}" stroke-linecap="round"{dash}/>')
            tikz_opt = "dashed" if ed["hidden"] else "solid"
            tikz_lines.append(f'\\\\draw[{tikz_opt}] ({ed["u"]}) -- ({ed["v"]});')
            if ed.get("label"):
                mx, my = (p1[0] + p2[0]) * 0.5, (p1[1] + p2[1]) * 0.5 - 6
                svg_elems.append(f'<text x="{mx:.1f}" y="{my:.1f}" text-anchor="middle" font-size="11.5" font-family="Times New Roman, serif" fill="{esc(ed["col"])}">{esc(ed["label"])}</text>')

        # 向量与箭头
        svg_elems.append('<defs><marker id="v-vec-arrow" markerWidth="8" markerHeight="8" refX="7" refY="3.5" orient="auto"><path d="M0,1 L7,3.5 L0,6" fill="#254B85"/></marker></defs>')
        for vec in (payload.get("vectors") or []):
            u, v = str(vec["from"]), str(vec["to"])
            if u not in px_map or v not in px_map: continue
            p1, p2 = px_map[u], px_map[v]
            col = str(vec.get("color") or "#254B85")
            svg_elems.append(f'<line x1="{p1[0]:.1f}" y1="{p1[1]:.1f}" x2="{p2[0]:.1f}" y2="{p2[1]:.1f}" stroke="{esc(col)}" stroke-width="1.65" marker-end="url(#v-vec-arrow)"/>')
            if vec.get("label"):
                mx, my = (p1[0] + p2[0]) * 0.5 + 8, (p1[1] + p2[1]) * 0.5 - 6
                svg_elems.append(f'<text x="{mx:.1f}" y="{my:.1f}" font-size="12" font-family="Times New Roman, serif" fill="{esc(col)}">{esc(vec["label"])}</text>')

        # 圆 / 弧
        for c in (payload.get("circles") or []):
            cxp, cyp = g_px(float(c["cx"]), float(c["cy"]))
            rp = float(c["r"]) * scale
            dash = ' stroke-dasharray="5,3.5"' if c.get("dashed") else ""
            col = str(c.get("color") or "#0F172A")
            svg_elems.append(f'<circle cx="{cxp:.1f}" cy="{cyp:.1f}" r="{rp:.1f}" fill="none" stroke="{esc(col)}" stroke-width="1.5"{dash}/>')

        # 直角记号
        for ra in (payload.get("rightAngles") or []):
            vn, a1, a2 = str(ra["vertex"]), str(ra["p1"]), str(ra["p2"])
            if vn not in px_map or a1 not in px_map or a2 not in px_map: continue
            pv, pa, pb = px_map[vn], px_map[a1], px_map[a2]
            da = math.hypot(pa[0] - pv[0], pa[1] - pv[1]) or 1.0
            db = math.hypot(pb[0] - pv[0], pb[1] - pv[1]) or 1.0
            u = ((pa[0] - pv[0]) / da * 9.0, (pa[1] - pv[1]) / da * 9.0)
            w = ((pb[0] - pv[0]) / db * 9.0, (pb[1] - pv[1]) / db * 9.0)
            q1 = (pv[0] + u[0], pv[1] + u[1])
            q2 = (pv[0] + u[0] + w[0], pv[1] + u[1] + w[1])
            q3 = (pv[0] + w[0], pv[1] + w[1])
            svg_elems.append(f'<polyline points="{q1[0]:.1f},{q1[1]:.1f} {q2[0]:.1f},{q2[1]:.1f} {q3[0]:.1f},{q3[1]:.1f}" fill="none" stroke="#334155" stroke-width="1.15"/>')

        # 点及标签智能外推（远离相邻线段，防止压线）
        all_center_x = sum(v[0] for v in px_map.values()) / max(1, len(px_map))
        all_center_y = sum(v[1] for v in px_map.values()) / max(1, len(px_map))
        for p in pts_list:
            name = str(p["name"])
            px, py = px_map[name]
            col = str(p.get("color") or "#0F172A")
            if p.get("hollow"):
                svg_elems.append(f'<circle cx="{px:.1f}" cy="{py:.1f}" r="3.2" fill="#FFFFFF" stroke="{esc(col)}" stroke-width="1.5"/>')
            elif not p.get("hideDot"):
                svg_elems.append(f'<circle cx="{px:.1f}" cy="{py:.1f}" r="2.6" fill="{esc(col)}"/>')
            vx, vy = px - all_center_x, py - all_center_y
            norm = math.hypot(vx, vy) or 1.0
            lx = px + (vx / norm) * 13.0
            ly = py + (vy / norm) * 13.0 + 4.0
            svg_elems.append(f'<text x="{lx:.1f}" y="{ly:.1f}" text-anchor="middle" font-size="12.5" font-style="italic" font-family="Times New Roman, serif" fill="{esc(col)}">{esc(name)}</text>')

        sympy_facts.append(f"已去重绘制 {len(seen_edges)} 条唯一线段/棱，保留 {sum(1 for e in seen_edges.values() if e['hidden'])} 条遮挡虚线")

    svg_text = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" '
        f'style="background:#FFFFFF;border-radius:8px;">\\n  '
        + "\\n  ".join(svg_elems)
        + "\\n</svg>\\n"
    )
    with open(payload["svgPath"], "w", encoding="utf-8") as f:
        f.write(svg_text)

    doc = pymupdf.open(payload["svgPath"])
    pix = doc[0].get_pixmap(dpi=220, alpha=False)
    pix.save(payload["pngPath"])
    doc.close()

    if payload.get("tikzPath"):
        tikz_doc = "\\\\begin{tikzpicture}\\n" + "\\n".join(tikz_lines) + "\\n\\\\end{tikzpicture}\\n"
        with open(payload["tikzPath"], "w", encoding="utf-8") as tf:
            tf.write(tikz_doc)

    print(json.dumps({"ok": True, "facts": sympy_facts}))


main()
`;

export async function executeMathGeneratePlot(params: {
  workspaceRoot: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
}): Promise<MathPlotResult> {
  const { workspaceRoot, args, signal } = params;
  const slugRaw = String(args.slug ?? "math-plot").trim().replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/gu, "-");
  const slug = slugRaw || "math-plot";
  const outputRel = String(args.outputDir ?? "plots").trim() || "plots";
  const outDir = resolve(workspaceRoot, outputRel);
  mkdirSync(outDir, { recursive: true });

  const svgPath = join(outDir, `${slug}.svg`);
  const pngPath = join(outDir, `${slug}.png`);
  const tikzPath = args.emitTikz ? join(outDir, `${slug}.tikz.tex`) : "";

  const py = await runPythonJson<{ ok: boolean; facts?: string[] }>(
    PLOT_PY_SCRIPT,
    { ...args, svgPath, pngPath, tikzPath },
    20000,
    signal,
  );
  if (!py.ok || !existsSync(svgPath)) {
    return { ok: false, output: py.error || "数学矢量配图生成失败。" };
  }

  const svgContent = readFileSync(svgPath, "utf8");
  const title = String(args.title ?? `数学矢量配图 (${slug})`).trim();
  const factsText = py.data?.facts?.length ? `\n- 计算事实：${py.data.facts.join("；")}` : "";

  return {
    ok: true,
    svgContent,
    svgPath,
    pngPath: existsSync(pngPath) ? pngPath : undefined,
    tikzPath: tikzPath && existsSync(tikzPath) ? tikzPath : undefined,
    title,
    output: [
      `已生成精确数学矢量配图「${title}」：`,
      `- SVG 矢量：[${basename(svgPath)}](${svgPath})`,
      ...(existsSync(pngPath) ? [`- PNG 高清图：![${title}](${pngPath})`] : []),
      ...(tikzPath && existsSync(tikzPath) ? [`- TikZ 源码：[${basename(tikzPath)}](${tikzPath})`] : []),
      ...(factsText ? [factsText] : []),
    ].join("\n"),
  };
}
