#!/usr/bin/env python3
"""Tidy the traced floor plans so they look clean, without moving rooms around.

    python3 scripts/tidy-floors-1345.py 1 3 4 5          # rewrite those floors
    python3 scripts/tidy-floors-1345.py 1 --dry-run      # only print what would change

Works on beaverspot/data/floor-N.json (paths are "M x y L x y ... Z" only).
Every step is small and checked, so running it twice is harmless:

 1. clean every polygon: drop repeated points and points on a straight line
 2. snap almost-horizontal / almost-vertical edges to exact horizontal /
    vertical (within SNAP_DEG degrees), then line up walls that are within
    CLUSTER units of each other across all shapes, so shared walls are crisp
 3. outline only: remove small steps, notches and zigzags (smaller than JOG
    units) as long as every room stays inside the outline
 4. elevators: every elevator car on the floor gets the same size (the
    floor's median car), cars of one bank are lined up side by side; skipped
    for a car if the new box would overlap something else
 5. anything that pokes outside the outline (corner stairs, mostly) is shrunk
    towards its middle until it fits
 6. room labels that ended up outside their room are moved back inside

Room ids, names, categories, aliases and every other field are kept. Pure
Python, no extra packages. Written for floors 1, 3, 4 and 5 but takes any
floor number.
"""
import json
import math
import re
import statistics
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent / "beaverspot" / "data"

SNAP_DEG = 5.0      # edges this close to horizontal/vertical are made exact
SNAP_MIN_LEN = 8    # ...if at least this long (short arc segments are left alone)
CLUSTER = 3         # walls closer than this line up
JOG = 18            # outline steps / notches smaller than this are removed
INSIDE_TOL = 1.5    # a point this close to the outline counts as inside
CAR_GAP = 4         # gap between cars in one elevator bank

# Per-floor hand fixes, applied after the automatic steps:
# {floor: {"jog": int}} overrides; see MANUAL below for shape edits.
FLOOR_OPTS = {"3": {"jog": 40}}


# ---------------------------------------------------------------- paths
def parse(d):
    """'M x y L x y Z M ...' -> list of rings (lists of [x, y])."""
    rings, cur = [], None
    for cmd, xs, ys in re.findall(r"([MLZ])\s*(?:(-?[\d.]+)[ ,]+(-?[\d.]+))?", d):
        if cmd == "M":
            cur = [[float(xs), float(ys)]]
            rings.append(cur)
        elif cmd == "L":
            cur.append([float(xs), float(ys)])
    return rings


def fmt(rings):
    out = []
    for r in rings:
        pts = [(int(round(x)), int(round(y))) for x, y in r]
        out.append("M%d %d " % pts[0] + " ".join("L%d %d" % p for p in pts[1:]) + " Z")
    return " ".join(out)


# ---------------------------------------------------------------- geometry
def area(r):
    return 0.5 * sum(r[i - 1][0] * r[i][1] - r[i][0] * r[i - 1][1] for i in range(len(r)))


def centroid(r):
    a = area(r)
    if abs(a) < 1e-6:
        return [sum(p[0] for p in r) / len(r), sum(p[1] for p in r) / len(r)]
    cx = cy = 0.0
    for i in range(len(r)):
        x0, y0 = r[i - 1]
        x1, y1 = r[i]
        k = x0 * y1 - x1 * y0
        cx += (x0 + x1) * k
        cy += (y0 + y1) * k
    return [cx / (6 * a), cy / (6 * a)]


def bbox(rings):
    xs = [p[0] for r in rings for p in r]
    ys = [p[1] for r in rings for p in r]
    return min(xs), min(ys), max(xs), max(ys)


def point_in_ring(p, r):
    x, y = p
    inside = False
    for i in range(len(r)):
        x0, y0 = r[i - 1]
        x1, y1 = r[i]
        if (y0 > y) != (y1 > y):
            if x < x0 + (y - y0) * (x1 - x0) / (y1 - y0):
                inside = not inside
    return inside


def seg_dist(p, a, b):
    ax, ay = a
    bx, by = b
    dx, dy = bx - ax, by - ay
    L = dx * dx + dy * dy
    t = 0 if L == 0 else max(0, min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / L))
    return math.hypot(p[0] - ax - t * dx, p[1] - ay - t * dy)


def dist_to_rings(p, rings):
    return min(seg_dist(p, r[i - 1], r[i]) for r in rings for i in range(len(r)))


def inside_outline(p, outline, tol=INSIDE_TOL):
    """outline: list of rings (several buildings). Even-odd over all rings."""
    n = sum(point_in_ring(p, r) for r in outline)
    if n % 2 == 1:
        return True
    return dist_to_rings(p, outline) <= tol


def segs_cross(a, b, c, d):
    def orient(p, q, r):
        v = (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
        return 0 if abs(v) < 1e-9 else (1 if v > 0 else -1)
    o1, o2, o3, o4 = orient(a, b, c), orient(a, b, d), orient(c, d, a), orient(c, d, b)
    return o1 * o2 < 0 and o3 * o4 < 0


def rings_overlap(A, B, shrink=1.0):
    """True if polygon sets A and B overlap by more than touching."""
    ax0, ay0, ax1, ay1 = bbox(A)
    bx0, by0, bx1, by1 = bbox(B)
    if ax1 - shrink <= bx0 or bx1 - shrink <= ax0 or ay1 - shrink <= by0 or by1 - shrink <= ay0:
        return False
    for ra in A:
        for rb in B:
            for i in range(len(ra)):
                for j in range(len(rb)):
                    if segs_cross(ra[i - 1], ra[i], rb[j - 1], rb[j]):
                        return True
            # one inside the other: test a point pulled slightly to the inside
            ca, cb = centroid(ra), centroid(rb)
            if point_in_ring(ca, rb) and point_in_ring(ca, ra):
                return True
            if point_in_ring(cb, ra) and point_in_ring(cb, rb):
                return True
    return False


# ---------------------------------------------------------------- step 1
def clean_ring(r, angle_deg=1.5):
    pts = []
    for p in r:
        if not pts or math.hypot(p[0] - pts[-1][0], p[1] - pts[-1][1]) > 0.5:
            pts.append(list(p))
    if len(pts) > 1 and math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) <= 0.5:
        pts.pop()
    changed = True
    while changed and len(pts) > 3:
        changed = False
        for i in range(len(pts)):
            a, b, c = pts[i - 1], pts[i], pts[(i + 1) % len(pts)]
            v1 = (b[0] - a[0], b[1] - a[1])
            v2 = (c[0] - b[0], c[1] - b[1])
            n1, n2 = math.hypot(*v1), math.hypot(*v2)
            if n1 == 0 or n2 == 0:
                pts.pop(i)
                changed = True
                break
            cosang = (v1[0] * v2[0] + v1[1] * v2[1]) / (n1 * n2)
            cross = v1[0] * v2[1] - v1[1] * v2[0]
            ang = math.degrees(math.atan2(abs(cross), v1[0] * v2[0] + v1[1] * v2[1]))
            if cosang > 0 and ang < angle_deg and seg_dist(b, a, c) < 1.5:
                pts.pop(i)
                changed = True
                break
    return pts


# ---------------------------------------------------------------- step 2
def edge_kind(a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    L = math.hypot(dx, dy)
    if L < SNAP_MIN_LEN:
        return None
    ang = math.degrees(math.atan2(abs(dy), abs(dx)))
    if ang <= SNAP_DEG:
        return "h"
    if ang >= 90 - SNAP_DEG:
        return "v"
    return None


def snap_ring(r):
    # two edges in a row that are both almost vertical (or both almost
    # horizontal) are one wall: drop the corner between them first
    r = [list(p) for p in r]
    changed = True
    while changed and len(r) > 3:
        changed = False
        n = len(r)
        for i in range(n):
            a, b, c = r[i - 1], r[i], r[(i + 1) % n]
            k1, k2 = edge_kind(a, b), edge_kind(b, c)
            if k1 and k1 == k2 and seg_dist(b, a, c) < 2 * CLUSTER:
                r.pop(i)
                changed = True
                break
    n = len(r)
    kinds = [edge_kind(r[i], r[(i + 1) % n]) for i in range(n)]
    newp = [list(p) for p in r]
    for i in range(n):
        j = (i + 1) % n
        if kinds[i] == "h":
            y = (r[i][1] + r[j][1]) / 2
            newp[i][1] = y
            newp[j][1] = y
        elif kinds[i] == "v":
            x = (r[i][0] + r[j][0]) / 2
            newp[i][0] = x
            newp[j][0] = x
    return newp


def cluster_values(vals):
    """vals: list of (value, weight). Returns {value: snapped}."""
    vals = sorted(vals)
    groups, cur = [], []
    for v, w in vals:
        if cur and (v - cur[0][0] > 2 * CLUSTER or v - cur[-1][0] > CLUSTER):
            groups.append(cur)
            cur = []
        cur.append((v, w))
    if cur:
        groups.append(cur)
    out = {}
    for g in groups:
        tw = sum(w for _, w in g)
        m = sum(v * w for v, w in g) / tw
        for v, _ in g:
            out[v] = m
    return out


def align_walls(all_rings):
    xs, ys = [], []
    for r in all_rings:
        n = len(r)
        for i in range(n):
            a, b = r[i], r[(i + 1) % n]
            if a[0] == b[0] and a[1] != b[1]:
                xs.append((a[0], abs(b[1] - a[1])))
            elif a[1] == b[1] and a[0] != b[0]:
                ys.append((a[1], abs(b[0] - a[0])))
    mx, my = cluster_values(xs), cluster_values(ys)
    for r in all_rings:
        n = len(r)
        upd = [list(p) for p in r]
        for i in range(n):
            a, b = r[i], r[(i + 1) % n]
            j = (i + 1) % n
            if a[0] == b[0] and a[1] != b[1] and a[0] in mx:
                upd[i][0] = upd[j][0] = mx[a[0]]
            elif a[1] == b[1] and a[0] != b[0] and a[1] in my:
                upd[i][1] = upd[j][1] = my[a[1]]
        r[:] = upd


# ---------------------------------------------------------------- step 3
def rooms_inside(outline, room_rings):
    for rings in room_rings:
        for r in rings:
            for p in r:
                if not inside_outline(p, outline, 2.0):
                    return False
    return True


def try_outline(outline, k, new_ring, room_rings, ok_before):
    """Replace ring k if every point that was inside before is still inside."""
    cand = [list(map(list, r)) for r in outline]
    cand[k] = new_ring
    if len(new_ring) < 3:
        return None
    for i, (rings) in enumerate(room_rings):
        if not ok_before[i]:
            continue
        for r in rings:
            for p in r:
                if not inside_outline(p, cand, 2.0):
                    return None
    return cand


def _ang(v1, v2):
    """unsigned angle between two vectors, degrees"""
    n1, n2 = math.hypot(*v1), math.hypot(*v2)
    if n1 == 0 or n2 == 0:
        return 180.0
    return math.degrees(math.atan2(abs(v1[0] * v2[1] - v1[1] * v2[0]), v1[0] * v2[0] + v1[1] * v2[1]))


def simplify_outline(outline, room_rings, jog, log):
    """Remove bumps, notches and steps smaller than `jog` from the outline.

    bump/notch: a run of short edges that leaves a straight wall and comes back
      to it: the walls before and after are parallel to the chord across it.
      Curves (rotundas, lecture halls) turn steadily instead, so they are kept.
    step: a wall that shifts sideways by less than `jog` and carries on in the
      same direction: the shorter half is moved onto the line of the longer.
    A change is kept only if every room that was inside stays inside.
    """
    ok_before = [all(inside_outline(p, outline, 2.0) for r in rings for p in r) for rings in room_rings]
    bumps = steps = 0
    for k in range(len(outline)):
        guard = 0
        progress = True
        while progress and guard < 600:
            guard += 1
            progress = False
            r = outline[k]
            n = len(r)
            if n < 5:
                break
            for i in range(n):
                done = False
                # ---- bump / notch: chord p[i] -> p[j], j = i+2 .. i+8
                for span in range(min(8, n - 3), 1, -1):
                    j = (i + span) % n
                    a, b = r[i], r[j]
                    chord = (b[0] - a[0], b[1] - a[1])
                    cl = math.hypot(*chord)
                    if cl < 2:
                        continue
                    mids = [r[(i + t) % n] for t in range(1, span)]
                    dev = max(seg_dist(m, a, b) for m in mids)
                    if dev >= jog:
                        continue
                    # the path between must stay short: no long walls inside the bump
                    path = sum(math.hypot(r[(i + t + 1) % n][0] - r[(i + t) % n][0],
                                          r[(i + t + 1) % n][1] - r[(i + t) % n][1]) for t in range(span))
                    if path > cl + 4 * jog:
                        continue
                    pin, pout = r[(i - 1) % n], r[(j + 1) % n]
                    vin = (a[0] - pin[0], a[1] - pin[1])
                    vout = (pout[0] - b[0], pout[1] - b[1])
                    if math.hypot(*vin) < jog / 2 or math.hypot(*vout) < jog / 2:
                        continue
                    lim = 12 if dev < JOG else 3   # deep bumps: only if the wall really carries on straight
                    if _ang(vin, chord) > lim or _ang(chord, vout) > lim:
                        # bump plus a small sideways step (walls before and
                        # after are parallel but offset): square it off with
                        # one corner; the step is tidied later
                        if _ang(vin, vout) > 3:
                            continue
                        X = None
                        for cand in ([a[0], b[1]], [b[0], a[1]]):
                            if _ang(vin, (cand[0] - a[0], cand[1] - a[1])) < 3 or math.hypot(cand[0] - a[0], cand[1] - a[1]) < 1:
                                if math.hypot(b[0] - cand[0], b[1] - cand[1]) < jog:
                                    X = cand
                                    break
                        if X is None or max(min(seg_dist(m, a, X), seg_dist(m, X, b)) for m in mids) >= jog:
                            continue
                        nr = []
                        for t, q in enumerate(r):
                            if t == (i + 1) % n:
                                nr.append(list(X))
                            elif not any((i + s) % n == t for s in range(1, span)):
                                nr.append(list(q))
                        nr = clean_ring(nr)
                        got = try_outline(outline, k, nr, room_rings, ok_before)
                        if got is not None:
                            outline[:] = got
                            bumps += 1
                            done = True
                            break
                        continue
                    nr = [list(q) for t, q in enumerate(r) if not any((i + s) % n == t for s in range(1, span))]
                    nr = clean_ring(nr)
                    got = try_outline(outline, k, nr, room_rings, ok_before)
                    if got is not None:
                        outline[:] = got
                        bumps += 1
                        done = True
                        break
                if done:
                    progress = True
                    break
                # ---- step: axis edge, short sideways edge, parallel axis edge
                p0, p1, p2, p3 = (r[(i + t) % n] for t in range(4))
                e0 = (p1[0] - p0[0], p1[1] - p0[1])
                e1 = (p2[0] - p1[0], p2[1] - p1[1])
                e2 = (p3[0] - p2[0], p3[1] - p2[1])
                L0, L1, L2 = math.hypot(*e0), math.hypot(*e1), math.hypot(*e2)
                if L1 >= jog or L1 == 0:
                    continue
                # ---- chamfer: a short edge cutting a corner -> square corner
                if L0 > jog and L2 > jog and L1 < 0.75 * jog:
                    den = e0[0] * e2[1] - e0[1] * e2[0]
                    if abs(den) > 1e-6 and _ang(e0, e2) > 30:
                        t = ((p2[0] - p0[0]) * e2[1] - (p2[1] - p0[1]) * e2[0]) / den
                        X = [p0[0] + t * e0[0], p0[1] + t * e0[1]]
                        if math.hypot(X[0] - p1[0], X[1] - p1[1]) < jog and math.hypot(X[0] - p2[0], X[1] - p2[1]) < jog:
                            ids = [(i + t2) % n for t2 in range(4)]
                            nr = [list(q) for q in r]
                            nr[ids[1]] = X
                            nr.pop(ids[2])
                            nr = clean_ring(nr)
                            got = try_outline(outline, k, nr, room_rings, ok_before)
                            if got is not None:
                                outline[:] = got
                                steps += 1
                                progress = True
                                break
                for ax in (0, 1):            # ax=1: walls horizontal (equal y); ax=0: vertical
                    if p0[ax] == p1[ax] and p2[ax] == p3[ax] and p1[ax] != p2[ax]:
                        o = 1 - ax
                        if e0[o] * e2[o] <= 0 or min(L0, L2) < 1:
                            continue
                        for keep_first in (L0 >= L2, L0 < L2):
                            nr = [list(q) for q in r]
                            ids = [(i + t) % n for t in range(4)]
                            if keep_first:
                                val = p0[ax]
                                nr[ids[2]][ax] = val
                                nr[ids[3]][ax] = val
                            else:
                                val = p2[ax]
                                nr[ids[0]][ax] = val
                                nr[ids[1]][ax] = val
                            nr = clean_ring(nr)
                            got = try_outline(outline, k, nr, room_rings, ok_before)
                            if got is not None:
                                outline[:] = got
                                steps += 1
                                done = True
                                break
                        if done:
                            break
                if done:
                    progress = True
                    break
    log.append("outline: %d bumps/notches and %d steps removed" % (bumps, steps))


# ---------------------------------------------------------------- step 4
def is_elev(e):
    return e.get("type") == "core" and str(e.get("label", "")).lower().startswith("elev")


def standardize_elevators(entries, log):
    cars = [e for e in entries if is_elev(e) and len(e["_rings"]) == 1]
    if len(cars) < 2:
        return
    boxes = {id(e): bbox(e["_rings"]) for e in cars}
    orig = {id(e): e["_rings"] for e in cars}
    shorts, longs = [], []
    for e in cars:
        x0, y0, x1, y1 = boxes[id(e)]
        w, h = x1 - x0, y1 - y0
        shorts.append(min(w, h))
        longs.append(max(w, h))
    S = statistics.median(shorts)
    Lg = statistics.median(longs)
    # a car is "square-ish" if long/short < 1.15: then use one size for both sides
    if Lg / S < 1.12:
        S = Lg = (S + Lg) / 2
    # group into banks: cars whose boxes are within ~0.6 car of each other
    banks = []
    for e in cars:
        b = boxes[id(e)]
        hit = None
        for bank in banks:
            for o in bank:
                ob = boxes[id(o)]
                gap = max(ob[0] - b[2], b[0] - ob[2], ob[1] - b[3], b[1] - ob[3])
                if gap < 0.6 * S:
                    hit = bank
                    break
            if hit:
                break
        if hit:
            hit.append(e)
        else:
            banks.append([e])
    others = [e for e in entries if not is_elev(e)]
    # shapes that already overlap a bank (a room drawn around it) don't count
    def blockers(bank):
        own = [r for e in bank for r in e["_rings"]]
        return [o for o in others if not rings_overlap(own, o["_rings"], shrink=1.5)]

    def layout(bank, w0, h0):
        bx = [boxes[id(e)] for e in bank]
        cxs = [(b[0] + b[2]) / 2 for b in bx]
        cys = [(b[1] + b[3]) / 2 for b in bx]
        vertical = (max(cys) - min(cys)) >= (max(cxs) - min(cxs))
        # orientation of a car: keep the bank's majority (long side along x or y)
        tall = sum((b[3] - b[1]) >= (b[2] - b[0]) for b in bx) * 2 >= len(bx)
        w, h = (w0, h0) if tall else (h0, w0)
        if len(bank) == 1:
            plan = [(cxs[0], cys[0])]
        else:
            order = sorted(range(len(bank)), key=lambda i: cys[i] if vertical else cxs[i])
            mcx, mcy = statistics.mean(cxs), statistics.mean(cys)
            step = (h if vertical else w) + CAR_GAP
            first = -(len(bank) - 1) / 2 * step
            plan = [None] * len(bank)
            for k, i in enumerate(order):
                off = first + k * step
                plan[i] = (mcx, mcy + off) if vertical else (mcx + off, mcy)
        return [[[cx - w / 2, cy - h / 2], [cx + w / 2, cy - h / 2],
                 [cx + w / 2, cy + h / 2], [cx - w / 2, cy + h / 2]] for cx, cy in plan]

    def fits(bank, rings, blk):
        return not any(rings_overlap([r], o["_rings"], shrink=1.5) for r in rings for o in blk)

    # one size for the whole floor: the biggest scale (<= median car) that
    # fits every bank, but never below 70%; a bank that still doesn't fit
    # keeps its own cars
    blk = {id(bk[0]): blockers(bk) for bk in banks}
    scale = 1.0
    for f in [1.0, 0.95, 0.9, 0.85, 0.8, 0.75, 0.7]:
        scale = f
        if all(fits(bk, layout(bk, S * f, Lg * f), blk[id(bk[0])]) for bk in banks):
            break
    changed = 0
    for bk in banks:
        new = layout(bk, S * scale, Lg * scale)
        if fits(bk, new, blk[id(bk[0])]):
            for e, ring in zip(bk, new):
                e["_rings"] = [ring]
                changed += 1
    S, Lg = S * scale, Lg * scale
    kept = [e["id"] for e in cars if e["_rings"] is orig[id(e)]]
    log.append("elevators: %d of %d cars set to %.0f x %.0f (%d banks)%s" % (
        changed, len(cars), S, Lg, len(banks), ("; kept (no room): " + ", ".join(kept)) if kept else ""))


# ---------------------------------------------------------------- step 5
def pull_inside(entries, outline, log):
    fixed = []
    for e in entries:
        rings = e["_rings"]
        pts = [p for r in rings for p in r]
        if all(inside_outline(p, outline) for p in pts):
            continue
        c = centroid(rings[0]) if len(rings) == 1 else centroid(max(rings, key=lambda r: abs(area(r))))
        if not inside_outline(c, outline, 0):
            # anchor at the vertex that is deepest inside
            ins = [p for p in pts if inside_outline(p, outline, 0)]
            if not ins:
                continue
            c = max(ins, key=lambda p: dist_to_rings(p, outline))
        done = False
        # first try sliding it inwards (keeps its size), if that doesn't make
        # it overlap anything else
        # (a room drawn around it, e.g. a stair inside a big room, doesn't count)
        others = [o for o in entries if o is not e and not rings_overlap(rings, o["_rings"], shrink=1.5)]
        x0, y0, x1, y1 = bbox(rings)
        size = max(x1 - x0, y1 - y0)
        cur = rings
        for _ in range(6):
            outs = [p for r in cur for p in r if not inside_outline(p, outline)]
            if not outs:
                break
            best = None
            for p in outs:
                q = None
                bd = 1e18
                for ro in outline:
                    for i in range(len(ro)):
                        a, b = ro[i - 1], ro[i]
                        dx, dy = b[0] - a[0], b[1] - a[1]
                        L = dx * dx + dy * dy
                        t = 0 if L == 0 else max(0, min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L))
                        cand = [a[0] + t * dx, a[1] + t * dy]
                        dd = math.hypot(cand[0] - p[0], cand[1] - p[1])
                        if dd < bd:
                            bd, q = dd, cand
                v = [q[0] - p[0], q[1] - p[1]]
                if best is None or math.hypot(*v) > math.hypot(*best):
                    best = v
            n = math.hypot(*best) or 1
            mv = [best[0] * (n + 2.5) / n, best[1] * (n + 2.5) / n]
            cur = [[[p[0] + mv[0], p[1] + mv[1]] for p in r] for r in cur]
        if all(inside_outline(p, outline) for r in cur for p in r):
            moved = math.hypot(centroid(cur[0])[0] - centroid(rings[0])[0], centroid(cur[0])[1] - centroid(rings[0])[1])
            if moved < 0.6 * size and not any(rings_overlap(cur, o["_rings"], shrink=1.5) for o in others):
                e["_rings"] = cur
                fixed.append("%s (moved %.0f)" % (e["id"], moved))
                continue
        f = 1.0
        while f > 0.45:
            f -= 0.02
            nr = [[[c[0] + (p[0] - c[0]) * f, c[1] + (p[1] - c[1]) * f] for p in r] for r in rings]
            if all(inside_outline(p, outline) for r in nr for p in r):
                e["_rings"] = nr
                fixed.append("%s (x%.2f)" % (e["id"], f))
                done = True
                break
        if not done:
            fixed.append("%s (NOT fixed)" % e["id"])
    log.append("pulled inside the outline: %s" % (", ".join(fixed) or "none"))


# ---------------------------------------------------------------- step 6
def pole(rings):
    """A point well inside the biggest ring (grid search; fine for labels)."""
    r = max(rings, key=lambda q: abs(area(q)))
    c = centroid(r)
    if point_in_ring(c, r) and dist_to_rings(c, [r]) > 6:
        return c
    x0, y0, x1, y1 = bbox([r])
    best, bd = c, -1
    for i in range(1, 30):
        for j in range(1, 30):
            p = [x0 + (x1 - x0) * i / 30, y0 + (y1 - y0) * j / 30]
            if point_in_ring(p, r):
                d = dist_to_rings(p, [r])
                if d > bd:
                    best, bd = p, d
    return best


def fix_labels(entries, log):
    moved = []
    for e in entries:
        la = e.get("labelAt")
        if not la:
            continue
        if any(point_in_ring(la, r) for r in e["_rings"]):
            continue
        p = pole(e["_rings"])
        e["labelAt"] = [int(round(p[0])), int(round(p[1]))]
        moved.append(e["id"])
    log.append("labels moved back inside: %s" % (", ".join(moved) or "none"))


# ---------------------------------------------------------------- manual
def apply_manual(floor, d, entries, log):
    fn = MANUAL.get(floor)
    if fn:
        fn(d, {e["id"]: e for e in entries}, log)


MANUAL = {}


def manual(floor):
    def deco(fn):
        MANUAL[floor] = fn
        return fn
    return deco


# ---------------------------------------------------------------- main
def tidy(floor, dry=False):
    path = ROOT / ("floor-%s.json" % floor)
    raw = path.read_text()
    d = json.loads(raw)
    opts = FLOOR_OPTS.get(str(floor), {})
    jog = opts.get("jog", JOG)
    log = []
    outline = [clean_ring(r) for s in d["outline"] for r in parse(s)]
    entries = d["rooms"]
    for e in entries:
        e["_rings"] = [clean_ring(r) for s in e["shapes"] for r in parse(s)]

    # 2: snap + align
    outline = [snap_ring(r) for r in outline]
    for e in entries:
        e["_rings"] = [snap_ring(r) for r in e["_rings"]]
    all_rings = list(outline) + [r for e in entries for r in e["_rings"]]
    align_walls(all_rings)
    outline = [clean_ring(r) for r in outline]
    for e in entries:
        e["_rings"] = [clean_ring(r) for r in e["_rings"]]

    # 3: outline steps
    simplify_outline(outline, [e["_rings"] for e in entries], jog, log)
    # 4: elevators
    standardize_elevators(entries, log)
    # manual fixes (may edit outline/shapes)
    d["_outline"] = outline
    apply_manual(str(floor), d, entries, log)
    outline = d.pop("_outline")
    # 5: inside
    pull_inside(entries, outline, log)
    # 6: labels
    fix_labels(entries, log)

    d["outline"] = [fmt([r]) for r in outline]
    for e in entries:
        rings = e.pop("_rings")
        e["shapes"] = [fmt([r]) for r in rings]
    out = json.dumps(d, separators=(",", ":")) + ("\n" if raw.endswith("\n") else "")
    print("floor %s:" % floor)
    for line in log:
        print("  " + line)
    if not dry:
        path.write_text(out)


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    for f in args or ["1", "3", "4", "5"]:
        tidy(f, dry="--dry-run" in sys.argv)
