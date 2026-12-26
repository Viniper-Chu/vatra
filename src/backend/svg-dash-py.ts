/**
 * MuPDF SVG 渲染器对 stroke-dasharray 支持不稳，统一将虚线 line/path/circle 展开为离散实线段。
 * 坐标正则支持科学计数法（如 1.2e-5）。
 */
export const PY_SVG_EXPAND_DASHES = String.raw`
def expand_svg_dashes(svg_text):
    def parse_dash(tag):
        m = re.search(r'stroke-dasharray="([^"]+)"', tag)
        if not m:
            return None
        parts = [float(x) for x in re.split(r'[,\s]+', m.group(1).strip()) if x]
        if not parts:
            return None
        on_len = max(parts[0], 0.5)
        off_len = max(parts[1] if len(parts) > 1 else parts[0], 0.5)
        return (on_len, off_len)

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
        coords = re.findall(r'[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?', d_str)
        pts = [(float(coords[i]), float(coords[i + 1])) for i in range(0, len(coords) - 1, 2)]
        return dash_polyline(pts, dash[0], dash[1], stroke, sw) if len(pts) >= 2 else tag

    def repl_circle(m):
        tag = m.group(0)
        dash = parse_dash(tag)
        if not dash:
            return tag
        cx = float(get_attr(tag, "cx", "0"))
        cy = float(get_attr(tag, "cy", "0"))
        r = float(get_attr(tag, "r", "0"))
        stroke = get_attr(tag, "stroke", "#0F172A")
        sw = get_attr(tag, "stroke-width", "1.35")
        if r <= 0:
            return ""
        pts = [(cx + r * math.cos(2 * math.pi * k / 72), cy + r * math.sin(2 * math.pi * k / 72)) for k in range(73)]
        return dash_polyline(pts, dash[0], dash[1], stroke, sw)

    out = re.sub(r'<line\b[^>]*stroke-dasharray="[^"]+"[^>]*/>', repl_line, svg_text)
    out = re.sub(r'<path\b[^>]*stroke-dasharray="[^"]+"[^>]*/>', repl_path, out)
    out = re.sub(r'<circle\b[^>]*stroke-dasharray="[^"]+"[^>]*/>', repl_circle, out)
    return out
`;
