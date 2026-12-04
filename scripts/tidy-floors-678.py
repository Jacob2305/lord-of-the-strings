#!/usr/bin/env python3
"""Tidy the NAC floor 6, 7 and 8 plans so they read cleanly on the map.

Rerunnable: it always starts from the committed traced geometry kept in
scripts/tidy-src/floor-N.json (a copy of the plan before tidying) and writes
beaverspot/data/floor-N.json. Room ids, names, categories, aliases and other
fields are carried over untouched; only shapes, labelAt (if pushed outside its
room) and the outline change.

What it does, per floor:
  1. Outline: drops tiny teeth, nibs and jogs (window mullions, door swings,
     tracing wobble) and merges near-collinear runs, then snaps near-horizontal
     and near-vertical edges to exact lines. A change is only kept when every
     room, stair and elevator still sits inside the outline.
  2. Manual outline edits for bumps that only existed to wrap a corner stair.
  3. Elevators: every car on the floor gets the same size (the floor's median
     car, as a square) and cars in a bank line up. A car shrinks if the
     standard size would overlap a neighbour.
  4. Anything poking outside the outline (corner stairs mostly) is pulled in:
     outside vertices are moved onto the wall, a little inset.

Usage:  python3 scripts/tidy-floors-678.py [--debug OUTDIR]
"""
import json
import math
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "beaverspot", "data")
SRC = os.path.join(ROOT, "scripts", "tidy-src")
FLOORS = ["6", "7", "8"]

# per-floor knobs: outline tolerance (units) for removing small detours
TOL = {"6": 34, "7": 30, "8": 14}
SNAP_DEG = 4.0          # edges within this many degrees of an axis get snapped


# ---------------------------------------------------------------- geometry
def parse_path(d):
    polys, cur = [], None
    for cmd, xs, ys in re.findall(r"([MLZmlz])\s*(?:(-?[\d.]+)[ ,]+(-?[\d.]+))?", d):
        c = cmd.upper()
        if c == "M":
            cur = [(float(xs), float(ys))]
            polys.append(cur)
        elif c == "L":
            cur.append((float(xs), float(ys)))
    return polys


def fmt_poly(pts):
    def n(v):
        r = round(v)
        return str(int(r))
    return "M" + " L".join(f"{n(x)} {n(y)}" for x, y in pts) + " Z"


def inside(pt, poly):
    x, y = pt
    c = False
    n = len(poly)
    for i in range(n):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % n]
        if (y1 > y) != (y2 > y):
            xi = x1 + (y - y1) * (x2 - x1) / (y2 - y1)
            if x < xi:
                c = not c
    return c


def seg_dist(p, a, b):
    (px, py), (ax, ay), (bx, by) = p, a, b
    dx, dy = bx - ax, by - ay
    L = dx * dx + dy * dy
    t = 0 if L == 0 else max(0, min(1, ((px - ax) * dx + (py - ay) * dy) / L))
    qx, qy = ax + t * dx, ay + t * dy
    return math.hypot(px - qx, py - qy), (qx, qy)


def line_dist(p, a, b):
    (px, py), (ax, ay), (bx, by) = p, a, b
    L = math.hypot(bx - ax, by - ay)
    if L == 0:
        return math.hypot(px - ax, py - ay)
    return abs((bx - ax) * (ay - py) - (ax - px) * (by - ay)) / L


def boundary_dist(p, poly):
    best = (1e18, None)
    for i in range(len(poly)):
        d, q = seg_dist(p, poly[i], poly[(i + 1) % len(poly)])
        if d < best[0]:
            best = (d, q)
    return best


def area(poly):
    s = 0
    for i in range(len(poly)):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % len(poly)]
        s += x1 * y2 - x2 * y1
    return s / 2


def segs_cross(a, b, c, d):
    def o(p, q, r):
        v = (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
        return 0 if abs(v) < 1e-9 else (1 if v > 0 else -1)
    return o(a, b, c) * o(a, b, d) < 0 and o(c, d, a) * o(c, d, b) < 0


def polys_overlap(p, q):
    """True if two simple polygons overlap with positive area (edge contact allowed)."""
    def shrink(poly, k=0.9):
        cx = sum(x for x, _ in poly) / len(poly)
        cy = sum(y for _, y in poly) / len(poly)
        return [(cx + (x - cx) * k, cy + (y - cy) * k) for x, y in poly]
    ps, qs = shrink(p, 0.96), shrink(q, 0.96)
    if any(inside(v, q) for v in ps) or any(inside(v, p) for v in qs):
        return True
    for i in range(len(ps)):
        for j in range(len(qs)):
            if segs_cross(ps[i], ps[(i + 1) % len(ps)], qs[j], qs[(j + 1) % len(qs)]):
                return True
    return False


# ---------------------------------------------------------------- outline
def contained(outline, shapes, slack=2.0):
    """Every shape vertex inside the outline (or within slack of its wall)."""
    for pts in shapes:
        for v in pts:
            if not inside(v, outline) and boundary_dist(v, outline)[0] > slack:
                return False
    return True


def simplify_outline(outline, shapes, tol):
    pts = list(outline)
    base_bad = {i for i, v in enumerate(shapes) if not contained(outline, [v])}
    keep_shapes = [s for i, s in enumerate(shapes) if i not in base_bad]
    changed = True
    while changed and len(pts) > 4:
        changed = False
        cands = []
        n = len(pts)
        for i in range(n):
            d = line_dist(pts[i], pts[i - 1], pts[(i + 1) % n])
            if d < tol:
                cands.append((d, i))
        cands.sort()
        for d, i in cands:
            trial = pts[:i] + pts[i + 1:]
            if abs(area(trial)) < 0.97 * abs(area(pts)) and d > 3:
                continue        # don't eat big chunks of floor
            # removing this vertex must not cut into any shape
            if contained(trial, keep_shapes):
                pts = trial
                changed = True
                break
    return pts


def snap_axes(outline, shapes):
    pts = list(outline)
    n = len(pts)
    tgt_x, tgt_y = [None] * n, [None] * n
    lim = math.tan(math.radians(SNAP_DEG))
    for i in range(n):
        a, b = pts[i], pts[(i + 1) % n]
        dx, dy = b[0] - a[0], b[1] - a[1]
        if abs(dx) > 0 and abs(dy) <= abs(dx) * lim:          # near-horizontal
            y = round((a[1] + b[1]) / 2)
            tgt_y[i] = y if tgt_y[i] is None else tgt_y[i]
            tgt_y[(i + 1) % n] = y
        elif abs(dy) > 0 and abs(dx) <= abs(dy) * lim:        # near-vertical
            x = round((a[0] + b[0]) / 2)
            tgt_x[i] = x if tgt_x[i] is None else tgt_x[i]
            tgt_x[(i + 1) % n] = x
    out = []
    for i, (x, y) in enumerate(pts):
        out.append((tgt_x[i] if tgt_x[i] is not None else x,
                    tgt_y[i] if tgt_y[i] is not None else y))
    # drop duplicate / collinear points left by snapping
    clean = []
    for p in out:
        if not clean or math.hypot(p[0] - clean[-1][0], p[1] - clean[-1][1]) > 0.5:
            clean.append(p)
    if math.hypot(clean[0][0] - clean[-1][0], clean[0][1] - clean[-1][1]) <= 0.5:
        clean.pop()
    res = []
    m = len(clean)
    for i in range(m):
        if line_dist(clean[i], clean[i - 1], clean[(i + 1) % m]) > 0.5:
            res.append(clean[i])
    return res


# ---------------------------------------------------------------- elevators
def bbox(pts):
    xs = [x for x, _ in pts]
    ys = [y for _, y in pts]
    return min(xs), min(ys), max(xs), max(ys)


def rect(cx, cy, w, h):
    return [(cx - w / 2, cy - h / 2), (cx + w / 2, cy - h / 2),
            (cx + w / 2, cy + h / 2), (cx - w / 2, cy + h / 2)]


def bank_key(rid):
    return re.sub(r"\d+$", "", rid)


def tidy_elevators(rooms, outline):
    elevs = [r for r in rooms if r["type"] == "core" and (r.get("label") or "").lower().startswith("elev")]
    if not elevs:
        return
    sizes = sorted(min(bbox(parse_path(r["shapes"][0])[0])[2] - bbox(parse_path(r["shapes"][0])[0])[0],
                       bbox(parse_path(r["shapes"][0])[0])[3] - bbox(parse_path(r["shapes"][0])[0])[1])
                   for r in elevs)
    std = sizes[len(sizes) // 2]
    banks = {}
    for r in elevs:
        banks.setdefault(bank_key(r["id"]), []).append(r)
    others = [r for r in rooms if r not in elevs and r["type"] not in ("void",)]
    other_polys = [p for r in others for s in r["shapes"] for p in parse_path(s)]
    for key, cars in banks.items():
        cs = []
        for r in cars:
            x0, y0, x1, y1 = bbox(parse_path(r["shapes"][0])[0])
            cs.append([(x0 + x1) / 2, (y0 + y1) / 2])
        # align: stacked vertically -> common x; side by side -> common y
        if len(cs) > 1:
            spread_x = max(c[0] for c in cs) - min(c[0] for c in cs)
            spread_y = max(c[1] for c in cs) - min(c[1] for c in cs)
            # pairs in a bank (1&2, 3&4 ...) — group cars that are near each other
            groups = []
            for i, c in enumerate(cs):
                for g in groups:
                    if any(math.hypot(c[0] - cs[j][0], c[1] - cs[j][1]) < std * 2.2 for j in g):
                        g.append(i)
                        break
                else:
                    groups.append([i])
            for g in groups:
                if len(g) < 2:
                    continue
                gx = [cs[j][0] for j in g]
                gy = [cs[j][1] for j in g]
                if max(gy) - min(gy) >= max(gx) - min(gx):
                    mx = sum(gx) / len(gx)
                    for j in g:
                        cs[j][0] = mx
                    # even spacing along y, at least std + gap
                    order = sorted(g, key=lambda j: cs[j][1])
                    for a, b in zip(order, order[1:]):
                        if cs[b][1] - cs[a][1] < std + 4:
                            cs[b][1] = cs[a][1] + std + 4
                else:
                    my = sum(gy) / len(gy)
                    for j in g:
                        cs[j][1] = my
                    order = sorted(g, key=lambda j: cs[j][0])
                    for a, b in zip(order, order[1:]):
                        if cs[b][0] - cs[a][0] < std + 4:
                            cs[b][0] = cs[a][0] + std + 4
        for r, (cx, cy) in zip(cars, cs):
            s = std
            while s > std * 0.6:
                poly = rect(cx, cy, s, s)
                if not any(polys_overlap(poly, q) for q in other_polys) and contained(outline, [poly]):
                    break
                s -= 2
            r["shapes"] = [fmt_poly(rect(cx, cy, s, s))]
            if r.get("labelAt"):
                r["labelAt"] = [round(cx), round(cy)]


# ---------------------------------------------------------------- pull inside
def pull_inside(rooms, outline, inset=4):
    for r in rooms:
        new_shapes = []
        for s in r["shapes"]:
            out = []
            for poly in parse_path(s):
                moved = []
                for v in poly:
                    if inside(v, outline):
                        moved.append(v)
                        continue
                    d, q = boundary_dist(v, outline)
                    if d <= 10:
                        # a hair outside (wall moved by snapping): sit on the wall
                        moved.append(q)
                        continue
                    # well outside (corner stair): onto the wall, then a little in
                    nx, ny = (q[0] - v[0]) / d, (q[1] - v[1]) / d   # wall normal, pointing in
                    moved.append((q[0] + nx * inset, q[1] + ny * inset))
                out.append(moved)
            new_shapes.append(" ".join(fmt_poly(p) for p in out))
        r["shapes"] = new_shapes
        if r.get("labelAt"):
            polys = [p for s in r["shapes"] for p in parse_path(s)]
            if polys and not any(inside(tuple(r["labelAt"]), p) for p in polys):
                big = max(polys, key=lambda p: abs(area(p)))
                r["labelAt"] = [round(sum(x for x, _ in big) / len(big)),
                                round(sum(y for _, y in big) / len(big))]


# ---------------------------------------------------------------- manual edits
def replace_run(outline, start, end, new_pts):
    """Replace the outline vertices from the one nearest `start` up to the one
    nearest `end` (inclusive, walking forward) with new_pts."""
    def nearest(p):
        return min(range(len(outline)), key=lambda i: math.hypot(outline[i][0] - p[0], outline[i][1] - p[1]))
    i, j = nearest(start), nearest(end)
    if i <= j:
        return outline[:i] + list(new_pts) + outline[j + 1:]
    return list(new_pts) + outline[j + 1:i]


MANUAL = {
    # floor -> list of (start vertex, end vertex, replacement points), applied to
    # the traced outline before the automatic pass. Vertices are matched to the
    # nearest traced point, so these read as "from here to here, draw this".
    "6": [
        # east tip: one straight facade into a clean point; stair-e is pulled in
        ((2790, 2095), (3343, 1870), [(2790, 2094), (3410, 2094), (3445, 2060), (3445, 1972)]),
        # south tip: drop the bump around stair-s, square bottom into the facade
        ((2173, 3264), (2355, 3256), [(2173, 3310), (2300, 3310)]),
    ],
    "7": [
        # NE corner of the north wing: drop the ledge and hook past x=1355
        ((1355, 91), (1479, 75), [(1355, 73)]),
        # door tab on the north wing's east wall
        ((1351, 1446), (1351, 1433), [(1351, 1440)]),
        # SE: the diagonal facade runs straight to its corner (the step was a stair wrap)
        ((3193, 1727), (2695, 1248), [(3193, 1727), (2695, 1248)]),
    ],
    "8": [
        # door tab on the west block's east wall
        ((1329, 569), (1329, 556), [(1329, 562)]),
        # notch on the west wall
        ((246, 677), (246, 704), [(246, 690)]),
        # recess in the south wall by 8131
        ((2165, 936), (2237, 941), [(2165, 936), (2237, 936)]),
        # east tip: straight facade into a point; stair-se is pulled in
        ((3302, 935), (3281, 731), [(3302, 935), (3362, 812), (3281, 731)]),
    ],
}


def tidy_floor(f, debug=None):
    src = os.path.join(SRC, f"floor-{f}.json")
    d = json.load(open(src))
    outline = parse_path(d["outline"][0])[0]
    for start, end, pts in MANUAL.get(f, []):
        outline = replace_run(outline, start, end, pts)
    rooms = d["rooms"]
    shapes = [p for r in rooms if r["type"] != "void" for s in r["shapes"] for p in parse_path(s)]
    outline = simplify_outline(outline, shapes, TOL[f])
    snapped = snap_axes(outline, shapes)
    if contained(snapped, [s for s in shapes if contained(outline, [s])]):
        outline = snapped
    tidy_elevators(rooms, outline)
    pull_inside(rooms, outline)
    d["outline"] = [fmt_poly(outline)]
    return d


def main():
    debug = None
    if "--debug" in sys.argv:
        debug = sys.argv[sys.argv.index("--debug") + 1]
    os.makedirs(SRC, exist_ok=True)
    for f in FLOORS:
        src = os.path.join(SRC, f"floor-{f}.json")
        if not os.path.exists(src):          # first run: keep the traced plan
            with open(os.path.join(DATA, f"floor-{f}.json")) as fh, open(src, "w") as out:
                out.write(fh.read())
        before = json.load(open(src))
        d = tidy_floor(f, debug)
        # carry over anything apply-places.py may have added since the source copy
        cur = json.load(open(os.path.join(DATA, f"floor-{f}.json")))
        by_id = {r["id"]: r for r in cur["rooms"]}
        for r in d["rooms"]:
            c = by_id.get(r["id"])
            if c:
                for k, v in c.items():
                    if k not in ("shapes", "labelAt"):
                        r[k] = v
        with open(os.path.join(DATA, f"floor-{f}.json"), "w") as fh:
            fh.write(json.dumps(d, separators=(",", ":")))
        print(f"floor {f}: outline {len(parse_path(before['outline'][0])[0])} -> "
              f"{len(parse_path(d['outline'][0])[0])} points")


if __name__ == "__main__":
    main()
