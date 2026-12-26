import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ToolSchemaDef } from "./providers/types";
import { runPythonJson } from "./python-runner";
import { PY_SAFE_MATH_GUARD } from "./sympy-safety";
import { isCredentialSecretPath, resolveWorkspaceTarget } from "./workspace-tools";
import { toolPathArg } from "../shared/tool-taxonomy";

export const MATH_GENERATE_PLOT_TOOL_DEF: ToolSchemaDef = {
  name: "math_generate_plot",
  description:
    "vatra-math-solver 精确数学矢量配图引擎（Python + SymPy 1.14 + 矢量 PDF）：支持 function_2d、geometry_2d、solid_3d（按 faces 自动提取全部多面体棱、非退化投影视角择优、外法向与射线遮挡虚实判定、重叠棱去重，自动导出 SVG + 矢量 PDF + 高清 PNG）。注意：学生版题图必须保持纯黑白（不标彩色高亮、不画题目未给出的解答辅助线），解析辅助线单独生成教师版 teacherFigurePath。",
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
      width: { type: "number", description: "SVG 视口宽度（像素，2D/3D 几何默认 380，函数默认 420）" },
      height: { type: "number", description: "SVG 视口高度（像素，2D/3D 几何默认 270，函数默认 300）" },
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
        description: "补充线段或辅助线 [{from, to, dashed?, hidden?, solid?, color?, width?, label?}]；solid_3d 传入 faces 时会自动补齐所有面棱，segments 只需补充额外辅助线",
        items: {
          type: "object",
          properties: {
            from: { type: "string" },
            to: { type: "string" },
            dashed: { type: "boolean" },
            hidden: { type: "boolean" },
            solid: { type: "boolean" },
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
        description: "solid_3d 多边形面（支持顶点名如 ['A','B','C','D'] 或 0-based 顶点下标如 [0,1,2,3]，引擎自动补齐全部外棱并矫正法向判定遮挡）",
        items: {
          type: "array",
          items: { type: ["string", "integer"] },
        },
      },
      projection: {
        type: "object",
        description: "solid_3d 视角 { kind?: 'cabinet' | 'ortho', angleDeg?: number, foreshorten?: number, azimuthDeg?: number, elevationDeg?: number }",
        properties: {
          kind: { type: "string", enum: ["cabinet", "ortho"] },
          angleDeg: { type: "number" },
          foreshorten: { type: "number" },
          azimuthDeg: { type: "number" },
          elevationDeg: { type: "number" },
        },
      },
    },
    required: ["mode"],
  },
};

interface MathPlotResult {
  ok: boolean;
  output: string;
  svgContent?: string;
  svgPath?: string;
  pdfPath?: string;
  pngPath?: string;
  tikzPath?: string;
  title?: string;
}

const PLOT_PY_SCRIPT = `
import sys, json, math, html, re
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

${PY_SAFE_MATH_GUARD}

def parse_sym(expr_str):
    s = str(expr_str).replace("^", "**")
    return parse_expr(assert_safe_math(s), local_dict=LOCAL_DICT, transformations=TRANSFORMS)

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

def resolve_pt_name(ref, pts_list, pts_map):
    if isinstance(ref, int) and not isinstance(ref, bool):
        if 0 <= ref < len(pts_list):
            return str(pts_list[ref]["name"])
        return str(ref)
    s = str(ref)
    if s in pts_map:
        return s
    if s.isdigit():
        idx = int(s)
        if 0 <= idx < len(pts_list):
            return str(pts_list[idx]["name"])
    return s

def normalize_vec(v):
    n = math.sqrt(v[0]*v[0] + v[1]*v[1] + v[2]*v[2]) or 1.0
    return (v[0]/n, v[1]/n, v[2]/n)

def sub3(a, b):
    return (a[0]-b[0], a[1]-b[1], a[2]-b[2])

def dot3(a, b):
    return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]

def cross3(a, b):
    return (a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0])

def project_cabinet(pt3, angle_deg, foreshorten):
    x, y, z = pt3
    ang = math.radians(angle_deg)
    px = y - foreshorten * x * math.cos(ang)
    py = z - foreshorten * x * math.sin(ang)
    return (px, py)

def project_ortho(pt3, az_deg, el_deg):
    x, y, z = pt3
    az = math.radians(az_deg)
    el = math.radians(el_deg)
    px = -x * math.sin(az) + y * math.cos(az)
    py = -(x * math.cos(az) * math.sin(el) + y * math.sin(az) * math.sin(el) - z * math.cos(el))
    return (px, py)

def pt_to_seg_dist2d(p, a, b):
    abx, aby = b[0]-a[0], b[1]-a[1]
    apx, apy = p[0]-a[0], p[1]-a[1]
    den = abx*abx + aby*aby
    if den < 1e-12:
        return math.hypot(apx, apy)
    t = max(0.0, min(1.0, (apx*abx + apy*aby) / den))
    return math.hypot(p[0] - (a[0] + t*abx), p[1] - (a[1] + t*aby))

def poly2d_area_perim(poly):
    n = len(poly)
    if n < 3:
        return (0.0, 1.0)
    area = 0.0
    perim = 0.0
    for i in range(n):
        x1, y1 = poly[i]
        x2, y2 = poly[(i+1) % n]
        area += x1 * y2 - x2 * y1
        perim += math.hypot(x2 - x1, y2 - y1)
    return (0.5 * area, max(perim, 1e-9))

def evaluate_projection_quality(pts3_by_name, faces_norm, edges_list, projector):
    w2d = {k: projector(v) for k, v in pts3_by_name.items()}
    names = list(w2d.keys())
    if len(names) < 2:
        return 1.0
    xs = [v[0] for v in w2d.values()]
    ys = [v[1] for v in w2d.values()]
    diag = math.hypot(max(xs) - min(xs), max(ys) - min(ys)) or 1.0

    # 1. 最短两顶点间距
    min_pt_d = 1e9
    for i in range(len(names)):
        for j in range(i + 1, len(names)):
            p1, p2 = w2d[names[i]], w2d[names[j]]
            d = math.hypot(p1[0]-p2[0], p1[1]-p2[1]) / diag
            if d < min_pt_d:
                min_pt_d = d

    # 2. 任意面的最小二维紧凑度（检测共线退化）
    min_compact = 1.0
    for face in faces_norm:
        coords = [w2d[n] for n in face if n in w2d]
        if len(coords) < 3:
            continue
        area, perim = poly2d_area_perim(coords)
        comp = abs(area) / (perim * perim)
        if comp < min_compact:
            min_compact = comp

    # 3. 非关联顶点到边最短距离（仅检测不在原始共面边内的意外重合）
    min_edge_d = 1.0
    for pname in names:
        p = w2d[pname]
        for u, v in edges_list:
            if pname == u or pname == v:
                continue
            d = pt_to_seg_dist2d(p, w2d[u], w2d[v]) / diag
            if d < min_edge_d:
                min_edge_d = d

    # 退化门限严惩
    score = min(min_pt_d, 0.25) * 2.0 + min(min_compact * 18.0, 1.0) * 3.0 + min(min_edge_d, 0.16) * 2.5
    if min_compact < 0.012:
        score -= 5.0
    if min_pt_d < 0.06:
        score -= 3.0
    if min_edge_d < 0.025:
        score -= 1.2
    return score

def choose_projection_3d(pts3_by_name, faces_norm, edges_list, proj):
    kind = (proj or {}).get("kind", "cabinet")
    if kind == "ortho":
        az0 = float((proj or {}).get("azimuthDeg", 36.0))
        el0 = float((proj or {}).get("elevationDeg", 22.0))
        best = None
        candidates = [(az0, el0), (32.0, 22.0), (54.0, 24.0), (24.0, 20.0), (125.0, 22.0)]
        for idx, (az, el) in enumerate(candidates):
            sc = evaluate_projection_quality(pts3_by_name, faces_norm, edges_list, lambda p, a=az, e=el: project_ortho(p, a, e))
            if idx == 0:
                sc += 0.35
            if best is None or sc > best[0]:
                best = (sc, az, el)
        _, az_pick, el_pick = best
        az_r, el_r = math.radians(az_pick), math.radians(el_pick)
        cam = normalize_vec((math.cos(az_r)*math.cos(el_r), math.sin(az_r)*math.cos(el_r), math.sin(el_r)))
        return (lambda p, a=az_pick, e=el_pick: project_ortho(p, a, e)), cam, f"正交投影 ({az_pick:.0f}°,{el_pick:.0f}°)"

    # 斜二测：若用户显式指定 angleDeg / foreshorten 则先评测，若未退化直接沿用；否则选最佳教科书斜二测角避免共线塌缩
    has_explicit_ang = "angleDeg" in (proj or {}) or "foreshorten" in (proj or {})
    ang0 = float((proj or {}).get("angleDeg", 45.0))
    k0 = float((proj or {}).get("foreshorten", 0.45))
    candidates = [(ang0, k0)] if has_explicit_ang else [(32.0, 0.48), (56.0, 0.46), (26.0, 0.50), (62.0, 0.43), (45.0, 0.45)]
    if has_explicit_ang:
        candidates.extend([(32.0, 0.48), (56.0, 0.46), (26.0, 0.50)])
    best = None
    for idx, (ang, k) in enumerate(candidates):
        sc = evaluate_projection_quality(pts3_by_name, faces_norm, edges_list, lambda p, a=ang, kk=k: project_cabinet(p, a, kk))
        if idx == 0:
            sc += 0.25 if has_explicit_ang else 0.12
        if best is None or sc > best[0]:
            best = (sc, ang, k)
    _, ang_pick, k_pick = best
    ang_r = math.radians(ang_pick)
    cam = normalize_vec((1.0, k_pick * math.cos(ang_r), k_pick * math.sin(ang_r)))
    return (lambda p, a=ang_pick, kk=k_pick: project_cabinet(p, a, kk)), cam, f"斜二测 ({ang_pick:.0f}°, k={k_pick:.2f})"

def orient_faces_3d(pts3_by_name, faces_norm):
    used_pts = []
    seen = set()
    for face in faces_norm:
        for n in face:
            if n in pts3_by_name and n not in seen:
                seen.add(n)
                used_pts.append(pts3_by_name[n])
    if not used_pts:
        used_pts = list(pts3_by_name.values())
    if not used_pts:
        return []
    poly_center = (
        sum(p[0] for p in used_pts) / len(used_pts),
        sum(p[1] for p in used_pts) / len(used_pts),
        sum(p[2] for p in used_pts) / len(used_pts),
    )

    oriented = []
    for face in faces_norm:
        coords = [pts3_by_name[n] for n in face if n in pts3_by_name]
        if len(coords) < 3:
            continue
        # Newell polygon normal
        nx = ny = nz = 0.0
        for i in range(len(coords)):
            c1 = coords[i]
            c2 = coords[(i + 1) % len(coords)]
            nx += (c1[1] - c2[1]) * (c1[2] + c2[2])
            ny += (c1[2] - c2[2]) * (c1[0] + c2[0])
            nz += (c1[0] - c2[0]) * (c1[1] + c2[1])
        fc = (
            sum(c[0] for c in coords) / len(coords),
            sum(c[1] for c in coords) / len(coords),
            sum(c[2] for c in coords) / len(coords),
        )
        nvec = (nx, ny, nz)
        if dot3(nvec, sub3(fc, poly_center)) < 0:
            nvec = (-nx, -ny, -nz)
        nunit = normalize_vec(nvec)
        tris = []
        for i in range(1, len(coords) - 1):
            tris.append((coords[0], coords[i], coords[i + 1]))
        edge_keys = set()
        fnames = [n for n in face if n in pts3_by_name]
        for i in range(len(fnames)):
            u, v = fnames[i], fnames[(i + 1) % len(fnames)]
            if u != v:
                edge_keys.add(tuple(sorted((u, v))))
        oriented.append({
            "names": fnames,
            "normal": nunit,
            "plane_d": dot3(nunit, fc),
            "tris": tris,
            "edges": edge_keys,
        })
    return oriented

def ray_intersects_tri(orig, ray_dir, tri):
    eps = 1e-7
    v0, v1, v2 = tri
    e1 = sub3(v1, v0)
    e2 = sub3(v2, v0)
    h = cross3(ray_dir, e2)
    a = dot3(e1, h)
    if -eps < a < eps:
        return None
    f = 1.0 / a
    s = sub3(orig, v0)
    u = f * dot3(s, h)
    if u < -1e-4 or u > 1.0 + 1e-4:
        return None
    q = cross3(s, e1)
    v = f * dot3(ray_dir, q)
    if v < -1e-4 or u + v > 1.0 + 1e-4:
        return None
    t = f * dot3(e2, q)
    if t > 1e-3:
        return t
    return None

def is_edge_hidden_3d(u, v, pts3_by_name, face_infos, front_faces, cam):
    if not face_infos:
        return False
    ek = tuple(sorted((u, v)))
    incident = [fi for fi in face_infos if ek in fi["edges"]]
    incident_front = [fi for fi in front_faces if ek in fi["edges"]]
    if incident:
        if not incident_front:
            return True
        return False
    # 非面边界的内部线段（如底面对角线 AC, BD 或内部截线）：采样多点判断在前方遮挡
    p1, p2 = pts3_by_name.get(u), pts3_by_name.get(v)
    if p1 is None or p2 is None:
        return False
    occluded_hits = 0
    for frac in (0.35, 0.5, 0.65):
        mid = (p1[0]*(1-frac)+p2[0]*frac, p1[1]*(1-frac)+p2[1]*frac, p1[2]*(1-frac)+p2[2]*frac)
        hit = False
        for fi in front_faces:
            # 跳过包含整条线段的正面（除非另面遮挡）
            if u in fi["names"] and v in fi["names"]:
                continue
            for tri in fi["tris"]:
                if ray_intersects_tri(mid, cam, tri) is not None:
                    hit = True
                    break
            if hit:
                break
        if hit:
            occluded_hits += 1
    if occluded_hits >= 2:
        return True
    # 若中点严格在闭凸多面体内部（所有面都在内侧），也应判作内部不可见线
    if len(face_infos) >= 4:
        mid = ((p1[0]+p2[0])*0.5, (p1[1]+p2[1])*0.5, (p1[2]+p2[2])*0.5)
        strictly_inside = all(dot3(fi["normal"], mid) - fi["plane_d"] < -1e-4 for fi in face_infos)
        if strictly_inside:
            return True
    return False

def compute_label_offset(pname, px, py, center_xy, inc_dirs, dist=16.5, all_segs=None, placed_labels=None):
    best_anchor = None
    best_score = -1e9
    cx, cy = center_xy
    away_x, away_y = px - cx, py - cy
    away_len = math.hypot(away_x, away_y) or 1.0
    away = (away_x / away_len, away_y / away_len)
    segs = all_segs or []
    placed = placed_labels or []
    for d in (dist, dist + 4.5):
        for k in range(24):
            th = 2.0 * math.pi * k / 24.0
            ux, uy = math.cos(th), math.sin(th)
            ax, ay = px + ux * d, py + uy * d
            min_dir_d = min(math.hypot(ux - dx, uy - dy) for dx, dy in inc_dirs) if inc_dirs else 1.2
            min_seg_d = min((pt_to_seg_dist2d((ax, ay), p1, p2) for p1, p2 in segs), default=18.0)
            min_lbl_d = min((math.hypot(ax - ox, ay - oy) for ox, oy in placed), default=24.0)
            out_align = ux * away[0] + uy * away[1]
            # 强力避让所有棱与辅助线（尤其是穿过非端点的直线如 PB、PC），同时远离邻近字标并倾向朝向图形外侧
            seg_term = min(min_seg_d, 16.0) * 3.0 - (40.0 if min_seg_d < 9.5 else 0.0)
            lbl_term = min(min_lbl_d, 20.0) * 1.2 - (35.0 if min_lbl_d < 13.0 else 0.0)
            dist_bias = -0.35 * (d - dist)
            sc = seg_term + lbl_term + min_dir_d * 5.0 + out_align * 4.5 + dist_bias
            if sc > best_score:
                best_score = sc
                best_anchor = (ax, ay)
    ax, ay = best_anchor or (px + away[0] * dist, py + away[1] * dist)
    return (ax, ay + 5.0)

def expand_dashes_in_svg_for_mupdf(svg_text):
    def parse_dash(tag):
        m = re.search(r'stroke-dasharray="([^"]+)"', tag)
        if not m:
            return None
        parts = [float(x) for x in re.split(r'[,\\s]+', m.group(1).strip()) if x]
        if len(parts) == 1:
            return (max(parts[0], 0.5), max(parts[0], 0.5))
        return (max(parts[0], 0.5), max(parts[1], 0.5))

    def get_attr(tag, name, default=""):
        m = re.search(rf'{name}="([^"]*)"', tag)
        return m.group(1) if m else default

    def dash_polyline(pts, on_len, off_len, stroke, sw):
        segs = []
        for i in range(len(pts) - 1):
            x1, y1 = pts[i]
            x2, y2 = pts[i + 1]
            dx, dy = x2 - x1, y2 - y1
            total = math.hypot(dx, dy)
            if total < 1e-6:
                continue
            ux, uy = dx / total, dy / total
            pos = 0.0
            while pos < total:
                end = min(total, pos + on_len)
                if end > pos + 0.2:
                    sx, sy = x1 + ux * pos, y1 + uy * pos
                    ex, ey = x1 + ux * end, y1 + uy * end
                    segs.append(f"M {sx:.2f},{sy:.2f} L {ex:.2f},{ey:.2f}")
                pos += on_len + off_len
        if not segs:
            return ""
        d_attr = " ".join(segs)
        return f'<path d="{d_attr}" fill="none" stroke="{stroke}" stroke-width="{sw}" stroke-linecap="butt"/>'

    def repl_line(m):
        tag = m.group(0)
        dash = parse_dash(tag)
        if not dash:
            return tag
        x1 = float(get_attr(tag, "x1", "0"))
        y1 = float(get_attr(tag, "y1", "0"))
        x2 = float(get_attr(tag, "x2", "0"))
        y2 = float(get_attr(tag, "y2", "0"))
        stroke = get_attr(tag, "stroke", "#0F172A")
        sw = get_attr(tag, "stroke-width", "1.35")
        return dash_polyline([(x1, y1), (x2, y2)], dash[0], dash[1], stroke, sw)

    def repl_path(m):
        tag = m.group(0)
        dash = parse_dash(tag)
        if not dash:
            return tag
        d_str = get_attr(tag, "d", "")
        stroke = get_attr(tag, "stroke", "#0F172A")
        sw = get_attr(tag, "stroke-width", "1.35")
        coords = re.findall(r'[-+]?(?:\\d*\\.\\d+|\\d+)', d_str)
        pts = [(float(coords[i]), float(coords[i+1])) for i in range(0, len(coords) - 1, 2)]
        return dash_polyline(pts, dash[0], dash[1], stroke, sw) if len(pts) >= 2 else tag

    def repl_circle(m):
        tag = m.group(0)
        dash = parse_dash(tag)
        if not dash:
            return tag
        cx = float(get_attr(tag, "cx", "0"))
        cy = float(get_attr(tag, "cy", "0"))
        r = float(get_attr(tag, "r", "10"))
        stroke = get_attr(tag, "stroke", "#0F172A")
        sw = get_attr(tag, "stroke-width", "1.35")
        pts = [(cx + r * math.cos(2 * math.pi * i / 72), cy + r * math.sin(2 * math.pi * i / 72)) for i in range(73)]
        return dash_polyline(pts, dash[0], dash[1], stroke, sw)

    out = re.sub(r'<line\\b[^>]*stroke-dasharray="[^"]+"[^>]*/>', repl_line, svg_text)
    out = re.sub(r'<path\\b[^>]*stroke-dasharray="[^"]+"[^>]*/>', repl_path, out)
    out = re.sub(r'<circle\\b[^>]*stroke-dasharray="[^"]+"[^>]*/>', repl_circle, out)
    return out

def main():
    payload = json.load(sys.stdin)
    mode = payload.get("mode", "function_2d")
    W = int(payload.get("width") or (380 if mode != "function_2d" else 420))
    H = int(payload.get("height") or (270 if mode != "function_2d" else 300))
    pad = 36.0
    equal_aspect = bool(payload.get("equalAspect", mode != "function_2d"))

    svg_elems = ['<rect width="100%" height="100%" fill="#FFFFFF"/>']
    tikz_lines = []
    sympy_facts = []

    pts_list = payload.get("points") or payload.get("points3d") or []
    pts_map = {str(p["name"]): p for p in pts_list}

    if mode == "function_2d":
        xr = payload.get("xRange") or [-3.5, 4.5]
        xmin, xmax = float(xr[0]), float(xr[1])
        if xmax <= xmin: xmax = xmin + 6.0
        funcs = payload.get("functions") or []
        palette = ["#0F172A", "#254B85", "#B91C1C", "#0F766E"]
        sampled_curves = []
        y_vals = []
        for idx, fn in enumerate(funcs):
            expr_str = str(fn.get("expr", "x"))
            expr = parse_sym(expr_str)
            fnum = sp.lambdify(X, expr, modules=["math"])
            dom = fn.get("domain") or [xmin, xmax]
            d0, d1 = max(xmin, float(dom[0])), min(xmax, float(dom[1]))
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

        svg_elems.append('<defs><marker id="v-arrow" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0,1 L6,3.5 L0,6" fill="none" stroke="#334155" stroke-width="1.2"/></marker></defs>')
        if ymin <= 0 <= ymax:
            x1, y0 = to_px(xmin, 0)
            x2, _ = to_px(xmax, 0)
            svg_elems.append(f'<line x1="{x1:.1f}" y1="{y0:.1f}" x2="{x2:.1f}" y2="{y0:.1f}" stroke="#334155" stroke-width="1.2" marker-end="url(#v-arrow)"/>')
            svg_elems.append(f'<text x="{x2-3:.1f}" y="{y0+16:.1f}" font-size="13.5" font-style="italic" font-family="Times New Roman, serif" fill="#0F172A">x</text>')
            step_x = pick_step(xmax - xmin)
            tx = math.ceil(xmin / step_x) * step_x
            while tx <= xmax - step_x * 0.2:
                if abs(tx) > 1e-6:
                    px, _ = to_px(tx, 0)
                    svg_elems.append(f'<line x1="{px:.1f}" y1="{y0-3:.1f}" x2="{px:.1f}" y2="{y0:.1f}" stroke="#334155" stroke-width="1"/>')
                    svg_elems.append(f'<text x="{px:.1f}" y="{y0+14:.1f}" text-anchor="middle" font-size="11.5" font-family="Times New Roman, serif" fill="#475569">{esc(fmt_num(tx))}</text>')
                tx += step_x
        if xmin <= 0 <= xmax:
            x0, ybot = to_px(0, ymin)
            _, ytop = to_px(0, ymax)
            svg_elems.append(f'<line x1="{x0:.1f}" y1="{ybot:.1f}" x2="{x0:.1f}" y2="{ytop:.1f}" stroke="#334155" stroke-width="1.2" marker-end="url(#v-arrow)"/>')
            svg_elems.append(f'<text x="{x0+9:.1f}" y="{ytop+12:.1f}" font-size="13.5" font-style="italic" font-family="Times New Roman, serif" fill="#0F172A">y</text>')
            step_y = pick_step(ymax - ymin)
            ty = math.ceil(ymin / step_y) * step_y
            while ty <= ymax - step_y * 0.2:
                if abs(ty) > 1e-6:
                    _, py = to_px(0, ty)
                    svg_elems.append(f'<line x1="{x0:.1f}" y1="{py:.1f}" x2="{x0+3:.1f}" y2="{py:.1f}" stroke="#334155" stroke-width="1"/>')
                    svg_elems.append(f'<text x="{x0-6:.1f}" y="{py+3.8:.1f}" text-anchor="end" font-size="11.5" font-family="Times New Roman, serif" fill="#475569">{esc(fmt_num(ty))}</text>')
                ty += step_y
        if xmin <= 0 <= xmax and ymin <= 0 <= ymax:
            oxp, oyp = to_px(0, 0)
            svg_elems.append(f'<text x="{oxp-10:.1f}" y="{oyp+14:.1f}" font-size="13" font-style="italic" font-family="Times New Roman, serif" fill="#0F172A">O</text>')

        hollow_markers = []
        for fn, expr, fnum, segs, col in sampled_curves:
            col = str(fn.get("color") or col)
            dash = ' stroke-dasharray="5,3.5"' if fn.get("dashed") else ""
            for seg in segs:
                if len(seg) < 2: continue
                d_str = "M " + " L ".join(f"{to_px(x,y)[0]:.2f},{to_px(x,y)[1]:.2f}" for x, y in seg)
                svg_elems.append(f'<path d="{d_str}" fill="none" stroke="{esc(col)}" stroke-width="1.75"{dash}/>')
            for t_x0 in (fn.get("tangentAt") or []):
                x0 = float(t_x0)
                y0 = float(fnum(x0))
                slope = float(sp.diff(expr, X).subs(X, x0).evalf())
                sympy_facts.append(f"在 x={fmt_num(x0)} 处切线斜率 k={fmt_num(slope)}")
                tx1, tx2 = max(xmin, x0 - (xmax - xmin) * 0.25), min(xmax, x0 + (xmax - xmin) * 0.25)
                p1, p2 = to_px(tx1, y0 + slope * (tx1 - x0)), to_px(tx2, y0 + slope * (tx2 - x0))
                svg_elems.append(f'<line x1="{p1[0]:.1f}" y1="{p1[1]:.1f}" x2="{p2[0]:.1f}" y2="{p2[1]:.1f}" stroke="#B91C1C" stroke-width="1.25" stroke-dasharray="5,3.5"/>')
                pc = to_px(x0, y0)
                svg_elems.append(f'<circle cx="{pc[0]:.1f}" cy="{pc[1]:.1f}" r="2.8" fill="#B91C1C"/>')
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
                svg_elems.append(f'<text x="{min(W-16, lx+4):.1f}" y="{max(16, ly-4):.1f}" font-size="13" font-family="Times New Roman, serif" fill="{esc(col)}">{esc(fn["label"])}</text>')

        for hx, hy, col in hollow_markers:
            svg_elems.append(f'<circle cx="{hx:.1f}" cy="{hy:.1f}" r="3.4" fill="#FFFFFF" stroke="{esc(col)}" stroke-width="1.6"/>')

    else:
        proj = payload.get("projection") or {"kind": "cabinet"}
        pts3 = {
            str(p["name"]): (
                float(p["xyz"][0]) if isinstance(p.get("xyz"), (list, tuple)) else float(p["x"]),
                float(p["xyz"][1]) if isinstance(p.get("xyz"), (list, tuple)) else float(p["y"]),
                float(p["xyz"][2]) if isinstance(p.get("xyz"), (list, tuple)) and len(p["xyz"]) > 2 else float(p.get("z", 0.0)),
            )
            for p in pts_list
        }
        raw_faces = payload.get("faces") or []
        faces_norm = []
        for f in raw_faces:
            if not isinstance(f, list):
                continue
            fn = [resolve_pt_name(v, pts_list, pts_map) for v in f]
            if len(fn) >= 3:
                faces_norm.append(fn)

        raw_segs = payload.get("segments") or []
        norm_segs = []
        for s in raw_segs:
            u = resolve_pt_name(s.get("from", ""), pts_list, pts_map)
            v = resolve_pt_name(s.get("to", ""), pts_list, pts_map)
            if u in pts3 and v in pts3 and u != v:
                norm_segs.append((u, v, s))

        eval_edges = set()
        for f in faces_norm:
            for i in range(len(f)):
                u, v = f[i], f[(i+1) % len(f)]
                if u in pts3 and v in pts3 and u != v:
                    eval_edges.add(tuple(sorted((u, v))))
        for u, v, _ in norm_segs:
            eval_edges.add(tuple(sorted((u, v))))

        if mode == "solid_3d":
            projector, cam, proj_note = choose_projection_3d(pts3, faces_norm, list(eval_edges), proj)
            world2d = {name: projector(coord) for name, coord in pts3.items()}
            sympy_facts.append(f"立体视角：{proj_note}")
        else:
            cam = (0.0, 0.0, 1.0)
            world2d = {name: (coord[0], coord[1]) for name, coord in pts3.items()}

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

        face_infos = orient_faces_3d(pts3, faces_norm) if mode == "solid_3d" else []
        front_faces = [fi for fi in face_infos if dot3(fi["normal"], cam) > 1e-5]

        seen_edges = {}
        # 1. 若有 faces，优先自动补齐全部多面体面棱并据外法向定虚实
        for fi in face_infos:
            fnames = fi["names"]
            for i in range(len(fnames)):
                u, v = fnames[i], fnames[(i + 1) % len(fnames)]
                if u not in px_map or v not in px_map or u == v:
                    continue
                key = tuple(sorted((u, v)))
                if key in seen_edges:
                    continue
                hid = is_edge_hidden_3d(u, v, pts3, face_infos, front_faces, cam)
                seen_edges[key] = {"u": u, "v": v, "hidden": hid, "col": "#0F172A", "width": 1.35 if hid else 1.65, "label": None}

        # 2. 合并显式 segments（重叠去重，绝不叠画两遍）
        for u, v, seg in norm_segs:
            key = tuple(sorted((u, v)))
            is_boundary = any(key in fi["edges"] for fi in face_infos)
            if seg.get("solid"):
                is_hidden = False
            elif seg.get("hidden") or seg.get("dashed"):
                is_hidden = True
            elif mode == "solid_3d" and face_infos:
                is_hidden = is_edge_hidden_3d(u, v, pts3, face_infos, front_faces, cam)
            else:
                is_hidden = False
            col = str(seg.get("color") or "#0F172A")
            width = float(seg.get("width") or (1.35 if is_hidden else 1.65))
            prev = seen_edges.get(key)
            if prev is None:
                seen_edges[key] = {"u": u, "v": v, "hidden": is_hidden, "col": col, "width": width, "label": seg.get("label")}
            else:
                # 边界棱保留 3D 法向可见性（除非显式指定 solid/hidden 覆盖），同步保留颜色与标签
                next_hidden = (False if seg.get("solid") else True if (seg.get("hidden") or seg.get("dashed")) else prev["hidden"]) if is_boundary else (prev["hidden"] and is_hidden)
                seen_edges[key] = {
                    "u": u,
                    "v": v,
                    "hidden": next_hidden,
                    "col": col if seg.get("color") else prev["col"],
                    "width": float(seg.get("width")) if seg.get("width") else (1.35 if next_hidden else prev["width"]),
                    "label": seg.get("label") or prev.get("label"),
                }

        inc_dirs = {k: [] for k in px_map}
        for ed in seen_edges.values():
            p1, p2 = px_map[ed["u"]], px_map[ed["v"]]
            dx, dy = p2[0] - p1[0], p2[1] - p1[1]
            d = math.hypot(dx, dy) or 1.0
            inc_dirs[ed["u"]].append((dx / d, dy / d))
            inc_dirs[ed["v"]].append((-dx / d, -dy / d))
            dash = ' stroke-dasharray="5,3.5"' if ed["hidden"] else ""
            svg_elems.append(f'<line x1="{p1[0]:.1f}" y1="{p1[1]:.1f}" x2="{p2[0]:.1f}" y2="{p2[1]:.1f}" stroke="{esc(ed["col"])}" stroke-width="{ed["width"]}" stroke-linecap="round"{dash}/>')
            tikz_opt = "dashed" if ed["hidden"] else "solid"
            tikz_lines.append(f'\\\\draw[{tikz_opt}] ({ed["u"]}) -- ({ed["v"]});')
            if ed.get("label"):
                mx, my = (p1[0] + p2[0]) * 0.5, (p1[1] + p2[1]) * 0.5 - 7
                svg_elems.append(f'<text x="{mx:.1f}" y="{my:.1f}" text-anchor="middle" font-size="14" font-family="Times New Roman, serif" fill="{esc(ed["col"])}">{esc(ed["label"])}</text>')

        vec_list = payload.get("vectors") or []
        if vec_list:
            svg_elems.append('<defs><marker id="v-vec-arrow" markerWidth="8" markerHeight="8" refX="7" refY="3.5" orient="auto"><path d="M0,1 L7,3.5 L0,6" fill="#254B85"/></marker></defs>')
        for vec in vec_list:
            u = resolve_pt_name(vec.get("from", ""), pts_list, pts_map)
            v = resolve_pt_name(vec.get("to", ""), pts_list, pts_map)
            if u not in px_map or v not in px_map: continue
            p1, p2 = px_map[u], px_map[v]
            col = str(vec.get("color") or "#254B85")
            svg_elems.append(f'<line x1="{p1[0]:.1f}" y1="{p1[1]:.1f}" x2="{p2[0]:.1f}" y2="{p2[1]:.1f}" stroke="{esc(col)}" stroke-width="1.65" marker-end="url(#v-vec-arrow)"/>')
            if vec.get("label"):
                mx, my = (p1[0] + p2[0]) * 0.5 + 8, (p1[1] + p2[1]) * 0.5 - 6
                svg_elems.append(f'<text x="{mx:.1f}" y="{my:.1f}" font-size="14" font-family="Times New Roman, serif" fill="{esc(col)}">{esc(vec["label"])}</text>')

        for c in (payload.get("circles") or []):
            cxp, cyp = g_px(float(c["cx"]), float(c["cy"]))
            rp = float(c["r"]) * scale
            dash = ' stroke-dasharray="5,3.5"' if c.get("dashed") else ""
            col = str(c.get("color") or "#0F172A")
            svg_elems.append(f'<circle cx="{cxp:.1f}" cy="{cyp:.1f}" r="{rp:.1f}" fill="none" stroke="{esc(col)}" stroke-width="1.55"{dash}/>')

        for ra in (payload.get("rightAngles") or []):
            vn = resolve_pt_name(ra.get("vertex", ""), pts_list, pts_map)
            a1 = resolve_pt_name(ra.get("p1", ""), pts_list, pts_map)
            a2 = resolve_pt_name(ra.get("p2", ""), pts_list, pts_map)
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

        all_center_x = sum(v[0] for v in px_map.values()) / max(1, len(px_map))
        all_center_y = sum(v[1] for v in px_map.values()) / max(1, len(px_map))
        all_segs = [(px_map[ed["u"]], px_map[ed["v"]]) for ed in seen_edges.values()]
        placed_labels = []
        label_fs = 16.5 if W <= 420 else 15.0
        for p in pts_list:
            name = str(p["name"])
            px, py = px_map[name]
            col = str(p.get("color") or "#0F172A")
            if p.get("hollow"):
                svg_elems.append(f'<circle cx="{px:.1f}" cy="{py:.1f}" r="3.2" fill="#FFFFFF" stroke="{esc(col)}" stroke-width="1.5"/>')
            elif not p.get("hideDot"):
                svg_elems.append(f'<circle cx="{px:.1f}" cy="{py:.1f}" r="2.0" fill="{esc(col)}"/>')
            lx, ly = compute_label_offset(name, px, py, (all_center_x, all_center_y), inc_dirs.get(name, []), 16.5, all_segs, placed_labels)
            lx = max(14.0, min(W - 14.0, lx))
            ly = max(18.0, min(H - 8.0, ly))
            placed_labels.append((lx, ly - 5.0))
            svg_elems.append(f'<text x="{lx:.1f}" y="{ly:.1f}" text-anchor="middle" font-size="{label_fs:.1f}" font-style="italic" font-family="Times New Roman, serif" fill="{esc(col)}">{esc(name)}</text>')

        sympy_facts.append(f"已去重绘制 {len(seen_edges)} 条唯一线段/棱，保留 {sum(1 for e in seen_edges.values() if e['hidden'])} 条遮挡虚线")

    svg_text = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}">\\n  '
        + "\\n  ".join(svg_elems)
        + "\\n</svg>\\n"
    )
    with open(payload["svgPath"], "w", encoding="utf-8") as f:
        f.write(svg_text)

    # 先展开虚线子段以规避 MuPDF NanoSVG 忽略 stroke-dasharray 的限制，导出纯矢量 PDF 与高清 PNG
    mupdf_svg = expand_dashes_in_svg_for_mupdf(svg_text)
    sdoc = pymupdf.open("svg", mupdf_svg.encode("utf-8"))
    pdf_bytes = sdoc.convert_to_pdf()
    sdoc.close()
    if payload.get("pdfPath"):
        with open(payload["pdfPath"], "wb") as pf:
            pf.write(pdf_bytes)
    pdoc = pymupdf.open("pdf", pdf_bytes)
    pix = pdoc[0].get_pixmap(dpi=240, alpha=False)
    pix.save(payload["pngPath"])
    pdoc.close()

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
  const outputRel = toolPathArg(args.outputDir) || "plots";
  const outTarget = resolveWorkspaceTarget(workspaceRoot, outputRel);
  if (!outTarget.insideWorkspace || isCredentialSecretPath(outTarget.relativePath)) {
    return { ok: false, output: `安全拦截：配图输出目录越界或指向敏感路径（${outputRel}）。` };
  }
  const outDir = outTarget.absPath;
  mkdirSync(outDir, { recursive: true });

  const svgPath = join(outDir, `${slug}.svg`);
  const pdfPath = join(outDir, `${slug}.pdf`);
  const pngPath = join(outDir, `${slug}.png`);
  const tikzPath = args.emitTikz ? join(outDir, `${slug}.tikz.tex`) : "";

  const py = await runPythonJson<{ ok: boolean; facts?: string[] }>(
    PLOT_PY_SCRIPT,
    { ...args, svgPath, pdfPath, pngPath, tikzPath },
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
    ...(existsSync(pdfPath) ? { pdfPath } : {}),
    pngPath: existsSync(pngPath) ? pngPath : undefined,
    tikzPath: tikzPath && existsSync(tikzPath) ? tikzPath : undefined,
    title,
    output: [
      `已生成精确数学矢量配图「${title}」：`,
      `- SVG 矢量：[${basename(svgPath)}](${svgPath})`,
      ...(existsSync(pdfPath) ? [`- 矢量 PDF：[${basename(pdfPath)}](${pdfPath})`] : []),
      ...(existsSync(pngPath) ? [`- PNG 高清图：![${title}](${pngPath})`] : []),
      ...(tikzPath && existsSync(tikzPath) ? [`- TikZ 源码：[${basename(tikzPath)}](${tikzPath})`] : []),
      ...(factsText ? [factsText] : []),
    ].join("\n"),
  };
}
