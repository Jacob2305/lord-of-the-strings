/* ==========================================================
   BeaverSpot routing: walking directions on one floor plan.
   Pure functions, no page code: floor.js calls these.

   How it works
   - The floor is rasterised into a grid of CELL x CELL map units. A cell is
     walkable if it is inside the floor outline and not inside any room, stair,
     restroom, closet or shaft (each shape is drawn a little fatter so the thin
     gaps between neighbouring rooms are closed: only real hallways are left).
   - Start points are the floor's elevators, stairs, escalators and building
     entrances ("core" entries), grouped into banks; stairs marked "emergency"
     in the data (corner stairs) are never used.
   - One Dijkstra search runs outward from the target room's doorway cells. It
     gives the walking cost to every bank at once (to pick the closest one) and
     the path from any bank back to the room. The search moves in 8 directions
     and remembers which way it is heading, so:
       * cells near a wall cost more: the line keeps to the middle of the hall
       * every change of direction costs extra: the line runs straight and
         turns cleanly instead of wiggling (see params below)
   - The path is reduced to its corners (it is already straight between them).
     Small sideways steps are straightened where the hall allows it, the line
     is joined to the start marker square-on, and the result is turned into
     simple turn-by-turn steps.
   - The line ends next to the middle of the room's wall (doors are not on the
     floor signs, so mid-wall is the best guess), not at a shared corner.
   ========================================================== */
(function () {
  "use strict";

  const CELL = 6;          // map units per grid cell
  const WALL_PAD = 12;     // shapes are stroked this wide: closes gaps between rooms
  const BANK_JOIN = 170;   // same-kind core shapes closer than this form one bank
  // How the line is shaped. Costs are in "cells of straight hallway". Kept in
  // one object (BeaverRoute.params) so they can be tried out from the console.
  const params = {
    nearWall: 4,       // extra cost for cells close to a wall: keeps the line centred
    nearCap: 8,        // cells: past this distance from a wall the pull to the middle stops,
                       // so wide lobbies don't push the line into steps and detours
    turn90: 12,        // cost of a 90° turn
    turn45: 22,        // cost of a 45° turn: dearer than 90°, so wide areas get right-angle
                       // turns, not diagonal shortcuts; diagonal halls still get one straight line
    diagonal: 1.4,     // extra factor on diagonal steps, on top of √2
    endMid: 1.5,       // cost per cell of ending away from the middle of the room's wall
    endCorner: 4,      // cost per cell of ending within cornerZone cells of a corner of the room
    cornerZone: 6,     //   (a corner is often shared with the next room, so the pin would be ambiguous)
    maxStep: 6,        // cells: sideways steps up to this size are straightened out (straightenSteps)
    maxSquare: 25,     // cells: how far the first point may slide to leave the bank square (joinStart)
  };

  // the 8 move directions, clockwise from east (y grows downward)
  const DX = [1, 1, 0, -1, -1, -1, 0, 1];
  const DY = [0, 1, 1, 1, 0, -1, -1, -1];
  // turnCosts()[a][b]: extra cost to switch from heading a to heading b
  function turnCosts() {
    const byEighths = [0, params.turn45, params.turn90, params.turn90 * 1.5, params.turn90 * 2];
    return DX.map((_, a) => DX.map((_, b) => byEighths[Math.min(Math.abs(a - b), 8 - Math.abs(a - b))]));
  }

  const KIND = { Elev: "elevator", Stair: "stairs", Esc: "escalator", Entrance: "entrance" };
  // "Stair", "Stair F", "Elev 3": the first word of a core's label says what it is
  const kindOf = (label) => KIND[String(label || "").split(/[\s-]/)[0]];
  const KIND_NAME = {
    elevator: ["Elevator", "Elevators"],
    stairs: ["Stairs", "Stairs"],
    escalator: ["Escalator", "Escalators"],
    entrance: ["Entrance", "Entrances"],
  };

  /* ---------------- start points ---------------- */
  function startBanks(data, rooms) {
    const cores = rooms.filter((r) => r.type === "core" && !r.emergency && kindOf(r.label));
    const banks = [];
    cores.forEach((c) => {
      const kind = kindOf(c.label);
      const [x, y] = c.labelAt;
      let bank = banks.find((b) => b.kind === kind &&
        b.members.some((m) => Math.hypot(m.labelAt[0] - x, m.labelAt[1] - y) < BANK_JOIN));
      if (!bank) { bank = { kind, members: [] }; banks.push(bank); }
      bank.members.push(c);
    });
    // name each bank after the nearest room, e.g. "Elevators near 6201"
    const named = rooms.filter((r) => r.type === "room");
    banks.forEach((b, i) => {
      b.x = b.members.reduce((s, m) => s + m.labelAt[0], 0) / b.members.length;
      b.y = b.members.reduce((s, m) => s + m.labelAt[1], 0) / b.members.length;
      let near = null, nd = Infinity;
      named.forEach((r) => {
        const d = Math.hypot(r.labelAt[0] - b.x, r.labelAt[1] - b.y);
        if (d < nd) { nd = d; near = r; }
      });
      b.name = KIND_NAME[b.kind][b.members.length > 1 ? 1 : 0];
      b.near = near ? near.label : "";
      b.label = b.name + (b.near ? " near " + b.near : "");
      b.id = "bank-" + i;
    });
    banks.forEach((b, i) => {   // two banks of one kind by the same room: number them
      if (banks.some((o, j) => j !== i && o.label === b.label)) b.label += " (" + (banks.filter((o, j) => j <= i && o.label === b.label).length) + ")";
    });
    return banks;
  }

  /* ---------------- grid ---------------- */
  function buildGrid(data, rooms) {
    const [vx, vy, vw, vh] = data.viewBox;
    const W = Math.ceil(vw / CELL), H = Math.ceil(vh / CELL);
    const canvas = document.createElement("canvas");
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const toGrid = () => ctx.setTransform(1 / CELL, 0, 0, 1 / CELL, -vx / CELL, -vy / CELL);

    // 1) inside the building
    ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
    toGrid();
    ctx.fillStyle = "#fff";
    (data.outline || []).forEach((d) => ctx.fill(new Path2D(d)));
    const inside = ctx.getImageData(0, 0, W, H).data;

    // 2) everything that is not hallway
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
    toGrid();
    ctx.fillStyle = "#fff"; ctx.strokeStyle = "#fff"; ctx.lineWidth = WALL_PAD; ctx.lineJoin = "round";
    rooms.forEach((r) => r.shapes.forEach((d) => { const p = new Path2D(d); ctx.fill(p); ctx.stroke(p); }));
    const blocked = ctx.getImageData(0, 0, W, H).data;

    // 3) the shapes themselves, without the padding: tells a line squeezing
    //    through a slim gap between two shapes from one cutting through a room
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
    toGrid();
    ctx.fillStyle = "#fff";
    rooms.forEach((r) => r.shapes.forEach((d) => ctx.fill(new Path2D(d))));
    const solidPx = ctx.getImageData(0, 0, W, H).data;
    const solid = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) solid[i] = solidPx[i * 4] > 127 ? 1 : 0;

    const walk = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) walk[i] = inside[i * 4] > 127 && blocked[i * 4] < 128 ? 1 : 0;

    // distance (in cells) to the nearest non-walkable cell: keeps routes centred.
    // Two-pass chamfer transform (steps of 1 and √2), close to the true distance.
    const dist = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) dist[i] = walk[i] ? Infinity : 0;
    const SQ2 = Math.SQRT2;
    const at = (x, y) => (x < 0 || y < 0 || x >= W || y >= H ? 0 : dist[y * W + x]);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (!dist[i]) continue;
      dist[i] = Math.min(dist[i], at(x - 1, y) + 1, at(x, y - 1) + 1, at(x - 1, y - 1) + SQ2, at(x + 1, y - 1) + SQ2);
    }
    for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x;
      if (!dist[i]) continue;
      dist[i] = Math.min(dist[i], at(x + 1, y) + 1, at(x, y + 1) + 1, at(x + 1, y + 1) + SQ2, at(x - 1, y + 1) + SQ2);
    }
    return { W, H, vx, vy, walk, solid, dist, ctx, canvas };
  }

  // walkable cells right next to a set of shapes (a room's doorways, a bank's doors)
  function cellsNear(grid, shapes, reach) {
    const { W, H, vx, vy, walk, ctx } = grid;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#000"; ctx.fillRect(0, 0, W, H);
    ctx.setTransform(1 / CELL, 0, 0, 1 / CELL, -vx / CELL, -vy / CELL);
    ctx.fillStyle = "#fff"; ctx.strokeStyle = "#fff"; ctx.lineJoin = "round";
    ctx.lineWidth = WALL_PAD + 2 * reach * CELL;
    shapes.forEach((d) => { const p = new Path2D(d); ctx.fill(p); ctx.stroke(p); });
    const px = ctx.getImageData(0, 0, W, H).data;
    const out = [];
    for (let i = 0; i < W * H; i++) if (walk[i] && px[i * 4] > 127) out.push(i);
    return out;
  }

  /* ---------------- search ---------------- */
  // Min-heap of (cost, state) in typed arrays; grows as needed.
  function makeHeap() {
    let keys = new Float64Array(1 << 16), vals = new Int32Array(1 << 16), n = 0;
    const heap = {
      top: 0,                      // cost of the state pop() returned last
      get size() { return n; },
      push(k, v) {
        if (n === keys.length) {
          const k2 = new Float64Array(n * 2), v2 = new Int32Array(n * 2);
          k2.set(keys); v2.set(vals); keys = k2; vals = v2;
        }
        let i = n++;
        while (i > 0) {
          const p = (i - 1) >> 1;
          if (keys[p] <= k) break;
          keys[i] = keys[p]; vals[i] = vals[p]; i = p;
        }
        keys[i] = k; vals[i] = v;
      },
      pop() {
        const v = vals[0];
        heap.top = keys[0];
        const k = keys[--n], val = vals[n];
        let i = 0;
        for (;;) {
          let c = 2 * i + 1;
          if (c >= n) break;
          if (c + 1 < n && keys[c + 1] < keys[c]) c++;
          if (keys[c] >= k) break;
          keys[i] = keys[c]; vals[i] = vals[c]; i = c;
        }
        keys[i] = k; vals[i] = val;
        return v;
      },
    };
    return heap;
  }

  // Dijkstra over (cell, heading) states: state = cell * 8 + direction of the
  // move that reached the cell. Sources are the room's doorway cells, each with
  // a starting cost (seed): higher away from the middle of the room's wall, so
  // the line ends mid-wall, not on a corner shared with the next room. A source
  // may start with any heading, but a diagonal one costs a 45° turn, so the
  // line meets the room square-on unless a diagonal hall leads there.
  function dijkstra(grid, sources, seed) {
    const { W, H, walk, dist } = grid;
    const N = W * H * 8;
    const cost = new Float32Array(N).fill(Infinity);
    const prev = new Int32Array(N).fill(-1);
    const heap = makeHeap();
    const TURNS = turnCosts(), DIAG = Math.SQRT2 * params.diagonal;
    // keep-to-the-middle cost per cell, by distance to the wall; flat beyond
    // nearCap cells so wide lobbies don't pull the line into steps and detours
    const near = (dc) => params.nearWall / Math.min(Math.max(dc, 1), params.nearCap);
    sources.forEach((i, k) => {
      for (let d = 0; d < 8; d++) {
        const c0 = Math.fround(seed[k] + (d & 1 ? params.turn45 : 0));
        if (c0 < cost[i * 8 + d]) { cost[i * 8 + d] = c0; heap.push(c0, i * 8 + d); }
      }
    });
    while (heap.size) {
      const s = heap.pop(), c = heap.top;
      if (c > cost[s]) continue;
      const i = s >> 3, d = s & 7, x = i % W, y = (i / W) | 0;
      const turns = TURNS[d];
      for (let nd = 0; nd < 8; nd++) {
        const dx = DX[nd], dy = DY[nd], nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx;
        if (!walk[j]) continue;
        if (dx && dy && (!walk[y * W + nx] || !walk[ny * W + x])) continue;   // no corner cutting
        const step = (dx && dy ? DIAG : 1) * (1 + near(dist[j]));
        // fround: compare in the same 32-bit precision the costs are stored in,
        // or equal costs look "cheaper" forever and get queued again and again
        const t = j * 8 + nd, nc = Math.fround(c + step + turns[nd]);
        if (nc < cost[t]) { cost[t] = nc; prev[t] = s; heap.push(nc, t); }
      }
    }
    return { cost, prev };
  }

  // the cheapest way to leave a start bank's doorway cell: [cost, state].
  // Like at the room end, setting off diagonally costs a 45° turn.
  function bestState(res, i) {
    let bc = Infinity, bs = -1;
    for (let d = 0; d < 8; d++) {
      const c = res.cost[i * 8 + d] + (d & 1 ? params.turn45 : 0);
      if (c < bc) { bc = c; bs = i * 8 + d; }
    }
    return [bc, bs];
  }

  /* ---------------- geometry helpers for tidying the line ---------------- */
  const cellXY = (grid, i) => [grid.vx + ((i % grid.W) + 0.5) * CELL, grid.vy + (((i / grid.W) | 0) + 0.5) * CELL];
  function cellAt(grid, x, y) {
    const cx = Math.floor((x - grid.vx) / CELL), cy = Math.floor((y - grid.vy) / CELL);
    return cx < 0 || cy < 0 || cx >= grid.W || cy >= grid.H ? -1 : cy * grid.W + cx;
  }
  const len = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const unit = (a, b) => { const l = len(a, b) || 1; return [(b[0] - a[0]) / l, (b[1] - a[1]) / l]; };
  const sameDir = (u, v) => u[0] * v[0] + u[1] * v[1] > 0.999;
  const parallel = (u, v) => Math.abs(u[0] * v[1] - u[1] * v[0]) < 1e-3;
  // a clean line runs along the grid axes or at exactly 45°
  const clean = (a, b) => { const d = Math.abs(Math.abs(b[0] - a[0]) - Math.abs(b[1] - a[1])); return Math.abs(b[0] - a[0]) < 0.5 || Math.abs(b[1] - a[1]) < 0.5 || d < 0.5; };

  // Points of a segment, every half cell: how many are off the hallway
  // (blocked), how many of those are inside a room or box itself (solid; the
  // rest are slim gaps between shapes), and the smallest distance to a wall
  // in cells. With fromInside, samples are only counted once the segment has
  // left the shape it starts in (the leg out of a start marker in its bank).
  function probe(grid, a, b, fromInside) {
    const L = len(a, b), n = Math.max(1, Math.ceil(L / (CELL / 2)));
    let blocked = 0, solid = 0, minClear = Infinity, out = !fromInside;
    for (let k = 0; k <= n; k++) {
      const i = cellAt(grid, a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n);
      const inShape = i < 0 || grid.solid[i] === 1;
      if (!out) { if (inShape) continue; out = true; }
      if (i >= 0 && grid.walk[i] === 1) minClear = Math.min(minClear, grid.dist[i]);
      else { blocked++; if (inShape) solid++; }
    }
    return { blocked, solid, minClear };
  }

  // drop points that sit on a straight line between their neighbours
  function dropStraight(pts) {
    const out = [pts[0]];
    for (let k = 1; k < pts.length - 1; k++) {
      if (len(out[out.length - 1], pts[k]) < 0.5) continue;
      if (!sameDir(unit(out[out.length - 1], pts[k]), unit(pts[k], pts[k + 1]))) out.push(pts[k]);
    }
    if (pts.length > 1) out.push(pts[pts.length - 1]);
    return out;
  }

  // Cells from a state back to the room, reduced to the corners. Every move
  // between two corners has the same direction, so the line is straight there.
  function corners(grid, res, state) {
    const cells = [];
    for (let s = state; s >= 0; s = res.prev[s]) cells.push(s >> 3);
    return dropStraight(cells.map((i) => cellXY(grid, i)));
  }

  // Small steps and S-bends: leg, short sideways connector, leg in the same
  // direction again (where a hall's centre shifts a little). Slide one of the
  // two legs onto the other's line, so they become one straight run, if the
  // new line stays on walkable cells clear of the walls. The legs next to the
  // moved one must run along the slide, so they only get longer or shorter.
  function straightenSteps(grid, pts, ends) {
    const maxStep = params.maxStep * CELL;
    for (let guard = 0; guard < 50; guard++) {
      let changed = false;
      for (let i = 1; i + 2 < pts.length && !changed; i++) {
        const a = pts[i - 1], b = pts[i], c = pts[i + 1], e = pts[i + 2];
        if (!sameDir(unit(a, b), unit(c, e)) || len(b, c) > maxStep) continue;
        const off = [c[0] - b[0], c[1] - b[1]], offU = unit(b, c);
        const ok = (segs) => segs.every(([p, q]) => {
          const r = probe(grid, p, q, false);
          return !r.blocked && r.minClear >= 1 && clean(p, q);
        });
        const tries = [];
        // slide the leg before the step onto the leg after it
        const a2 = [a[0] + off[0], a[1] + off[1]];
        if (i - 1 === 0 || parallel(unit(pts[i - 2], a), offU)) {
          tries.push({ keep: len(c, e) - len(a, b), pts: pts.slice(0, i - 1).concat([a2], pts.slice(i + 2)),
            segs: (i - 1 ? [[pts[i - 2], a2]] : []).concat([[a2, e]]) });
        }
        // or the leg after it onto the leg before
        const e2 = [e[0] - off[0], e[1] - off[1]];
        const last = i + 2 === pts.length - 1;
        const eCell = cellAt(grid, e2[0], e2[1]);
        if ((last && ends.has(eCell)) || (!last && parallel(unit(e, pts[i + 3]), offU))) {
          tries.push({ keep: len(a, b) - len(c, e), pts: pts.slice(0, i).concat([e2], pts.slice(i + 3)),
            segs: [[a, e2]].concat(last ? [] : [[e2, pts[i + 3]]]) });
        }
        // move the shorter leg first
        tries.sort((p, q) => q.keep - p.keep);
        const pick = tries.find((t) => ok(t.segs));
        if (pick) { pts = dropStraight(pick.pts); changed = true; }
      }
      if (!changed) break;
    }
    // a tiny last kink (a cell or so) just makes the pin look crooked: drop it
    while (pts.length > 2 && len(pts[pts.length - 2], pts[pts.length - 1]) < 1.5 * CELL) pts = pts.slice(0, -1);
    return pts;
  }

  // The start marker sits in the middle of the elevator/stair bank, off the
  // hallway. Try a few ways to join it to the hall line and keep the cleanest:
  //  - slide the first point along the first leg until it is square with the
  //    marker, so the line leaves the bank at a right angle
  //  - an L through one of the two axis corners between marker and first point
  //  - move the first point onto the marker's row or column
  //  - slide the whole first leg sideways to line up with the marker
  //  - for a room right next to its stairs/elevator: a straight line or an L
  //    to any of the room's doorway cells
  //  - the plain straight join, as a last resort
  // A join is scored down for crossing a box once it is out in the hall, for
  // slanted legs, for extra corners and for doubling back.
  function joinStart(grid, start, pts, ends) {
    const e = pts[0];
    const cands = [pts];
    // A room right next to its stairs/elevator: the hall line is a point or a
    // short stub. Any of the room's doorway cells will do as the end, so also
    // try a straight line or an L from the marker to each of them.
    let hallLen = 0;
    for (let k = 1; k < pts.length; k++) hallLen += len(pts[k - 1], pts[k]);
    if (hallLen < 12 * CELL) {
      // only the doorway cells near the marker (a big room has thousands)
      const near = ends.cells.map((i) => cellXY(grid, i))
        .filter((c) => len(c, start) <= 40 * CELL)
        .sort((p, q) => len(p, start) - len(q, start)).slice(0, 150);
      near.forEach((c) => {
        if (Math.abs(c[0] - start[0]) <= CELL / 2) cands.push([[start[0], c[1]]]);
        else if (Math.abs(c[1] - start[1]) <= CELL / 2) cands.push([[c[0], start[1]]]);
        else cands.push([[c[0], start[1]], c], [[start[0], c[1]], c]);
      });
    }
    if (pts.length >= 2) {
      const [p, q] = pts;
      const u = unit(p, q), L = len(p, q);
      const t = (start[0] - p[0]) * u[0] + (start[1] - p[1]) * u[1];
      if (t > -params.maxSquare * CELL && t < L - 1) cands.push([[p[0] + u[0] * t, p[1] + u[1] * t]].concat(pts.slice(1)));
    }
    cands.push([[e[0], start[1]]].concat(pts), [[start[0], e[1]]].concat(pts));
    // (when the line is a single point that point is its end: it must stay by the room)
    [[e[0], start[1]], [start[0], e[1]]].forEach((m) => {
      if (pts.length > 1 || ends.has(cellAt(grid, m[0], m[1]))) cands.push([m].concat(pts.slice(1)));
    });
    // slide the whole first leg sideways so it lines up with the marker
    if (pts.length >= 3) {
      const [p, q, r] = pts;
      const u = unit(p, q), v = unit(q, r);
      const side = (start[0] - p[0]) * -u[1] + (start[1] - p[1]) * u[0];   // marker's offset across the first leg
      const shift = [-u[1] * side, u[0] * side];
      if (parallel(v, unit([0, 0], shift)) && Math.abs(side) <= params.maxSquare * CELL) {
        cands.push([[q[0] + shift[0], q[1] + shift[1]]].concat(pts.slice(2)));
      }
    }

    function score(c) {
      const line = dropStraight([start].concat(c));
      if (line.length < 2) return Infinity;
      let s = 0;
      for (let k = 1; k < line.length; k++) {
        const r = probe(grid, line[k - 1], line[k], k === 1);
        // through a room or box: very bad; through a slim gap between shapes: a little
        s += r.solid * 25 + (r.blocked - r.solid) * 2 + (clean(line[k - 1], line[k]) ? 0 : 60) +
          len(line[k - 1], line[k]) / CELL * 0.05;
        if (k >= 2) {
          const u = unit(line[k - 2], line[k - 1]), v = unit(line[k - 1], line[k]);
          s += u[0] * v[0] + u[1] * v[1] < -0.2 ? 40 : 3;   // doubling back : plain corner
        }
      }
      // the first hall point must be on the hall (not inside the bank or a room)
      const i1 = cellAt(grid, line[1][0], line[1][1]);
      if (i1 < 0 || grid.solid[i1]) s += 50;
      return s;
    }
    let best = pts, bs = Infinity;
    cands.forEach((c) => { const s = score(c); if (s < bs) { bs = s; best = c; } });
    return dropStraight([start].concat(best)).slice(1);
  }

  // Starting cost for each doorway cell: its distance from the middle of the
  // nearest wall of the room, plus extra close to the room's corners, so the
  // search prefers to end mid-wall and never right at a corner.
  function endSeeds(grid, room, targets) {
    const polys = room.polys || room.shapes.map((d) => {
      const n = d.match(/-?\d+(\.\d+)?/g).map(Number), p = [];
      for (let i = 0; i + 1 < n.length; i += 2) p.push([n[i], n[i + 1]]);
      return p;
    });
    return targets.map((i) => {
      const [x, y] = cellXY(grid, i);
      let bestD = Infinity, off = 0, corner = Infinity;
      polys.forEach((p) => p.forEach((q, k) => {
        corner = Math.min(corner, Math.hypot(x - q[0], y - q[1]));
        const a = p[(k + p.length - 1) % p.length], dx = q[0] - a[0], dy = q[1] - a[1], L2 = dx * dx + dy * dy;
        if (!L2) return;
        const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / L2));
        const d = Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
        if (d < bestD) { bestD = d; off = Math.abs(t - 0.5) * Math.sqrt(L2); }
      }));
      return (params.endMid * off + params.endCorner * Math.max(0, params.cornerZone * CELL - corner)) / CELL;
    });
  }

  /* ---------------- public: plan routes to one room ---------------- */
  // Returns { banks: [{...bank, reachable, cost}], pathFrom(bank) -> [[x,y], ...] }
  function planTo(grid, room, banks) {
    // a room inside another room (6207B inside 6207) has no hallway next to it:
    // look a little farther out, so the route ends at the outer room's door
    let targets = [];
    for (const reach of [2, 6, 12, 20]) {
      targets = cellsNear(grid, room.shapes, reach);
      if (targets.length) break;
    }
    const res = targets.length ? dijkstra(grid, targets, endSeeds(grid, room, targets)) : null;
    // the room's doorway cells: where the line may end
    const set = new Set(targets);
    const ends = { cells: targets, has: (i) => set.has(i) };
    const out = banks.map((b) => {
      const doors = b.doors || (b.doors = cellsNear(grid, b.members.flatMap((m) => m.shapes), 2));
      let best = -1, bc = Infinity;
      if (res) {
        doors.forEach((i) => {
          let [c, s] = bestState(res, i);
          // ties (e.g. a doorway cell shared with the room): take the one nearest the marker
          const [x, y] = cellXY(grid, i);
          c += Math.hypot(x - b.x, y - b.y) * 1e-4;
          if (c < bc) { bc = c; best = s; }
        });
      }
      return Object.assign({}, b, { reachable: best >= 0 && isFinite(bc), cost: bc, entry: best });
    });
    function pathFrom(bank) {
      if (!res || !bank.reachable) return null;
      const start = [bank.x, bank.y];
      let pts = corners(grid, res, bank.entry);
      pts = straightenSteps(grid, pts, ends);
      pts = joinStart(grid, start, pts, ends);
      return [start].concat(pts, [room.labelAt.slice()]);
    }
    return { banks: out, pathFrom };
  }

  /* ---------------- public: turn-by-turn steps ---------------- */
  // pts: map points from the start bank to the room centre (y grows downward)
  // startFloor: the floor the visitor starts on. Left out (or the same floor),
  // the walk starts right at the bank, so the first step just says where.
  function steps(pts, bank, roomName, floor, startFloor) {
    const startAt = "the " + bank.name.toLowerCase() + (bank.near ? " near " + bank.near : "");
    const how = bank.kind === "elevator" ? "Take an elevator" : bank.kind === "escalator" ? "Take the escalator" : "Take the stairs";
    const otherFloor = startFloor != null && String(startFloor) !== String(floor);
    const out = [bank.kind === "entrance" ? "Come in from outside through " + startAt + "."
      : otherFloor ? how + " to floor " + floor + " (" + startAt + ")."
      : "Start at " + startAt + "."];
    // walking part: drop the first leg (inside the bank) and the last (into the room)
    const walk = pts.slice(1, -1);
    const seg = [];
    for (let i = 1; i < walk.length; i++) {
      const dx = walk[i][0] - walk[i - 1][0], dy = walk[i][1] - walk[i - 1][1];
      const len = Math.hypot(dx, dy);
      if (len > 1) seg.push({ dx: dx / len, dy: dy / len, len });
    }
    // merge nearly straight segments and tiny jogs
    const legs = [];
    seg.forEach((s) => {
      const last = legs[legs.length - 1];
      if (last && (s.dx * last.dx + s.dy * last.dy > Math.cos(Math.PI / 6) || s.len < 25)) {
        const tx = last.dx * last.len + s.dx * s.len, ty = last.dy * last.len + s.dy * s.len;
        const tl = Math.hypot(tx, ty) || 1;
        last.dx = tx / tl; last.dy = ty / tl; last.len = tl;
      } else legs.push(Object.assign({}, s));
    });
    if (!legs.length) {
      out.push(roomName + " is right next to the " + bank.name.toLowerCase() + ".");
      return out;
    }
    out.push("Follow the hallway along the line.");
    for (let i = 1; i < legs.length; i++) {
      const a = legs[i - 1], b = legs[i];
      const cross = a.dx * b.dy - a.dy * b.dx;          // > 0: right turn (y is down)
      const dot = a.dx * b.dx + a.dy * b.dy;
      const turn = dot < -0.5 ? "Turn around" : cross > 0 ? "Turn right" : "Turn left";
      out.push(turn + (i === legs.length - 1 ? " and keep going." : "."));
    }
    // which side is the room on, relative to the last walking direction?
    const last = legs[legs.length - 1], door = walk[walk.length - 1], c = pts[pts.length - 1];
    const vx = c[0] - door[0], vy = c[1] - door[1];
    const side = last.dx * vy - last.dy * vx;
    const ahead = last.dx * vx + last.dy * vy;
    const where = Math.abs(side) < Math.abs(ahead) * 0.6 ? "straight ahead" : side > 0 ? "on your right" : "on your left";
    out.push(roomName + " is " + where + ".");
    return out;
  }

  window.BeaverRoute = { startBanks, buildGrid, planTo, steps, CELL, params };
})();
