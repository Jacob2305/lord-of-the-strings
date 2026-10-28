/* ==========================================================
   BeaverSpot routing: walking directions on one floor plan.
   Pure functions, no page code: floor.js calls these.

   How it works
   - The floor is rasterised into a grid of CELL x CELL map units. A cell is
     walkable if it is inside the floor outline and not inside any room, stair,
     restroom, closet or shaft (each shape is drawn a little fatter so the thin
     gaps between neighbouring rooms are closed: only real hallways are left).
   - Start points are the floor's elevators, stairs and escalators ("core"
     entries), grouped into banks; stairs marked "emergency" in the data
     (corner stairs) are never used.
   - One Dijkstra search runs outward from the target room's doorway cells. It
     gives the walking cost to every bank at once (to pick the closest one) and
     the path from any bank back to the room. Cells near walls cost more, so
     the line stays in the middle of the hallway.
   - The cell path is straightened (string pulling with line-of-sight checks)
     and turned into simple turn-by-turn steps.
   ========================================================== */
(function () {
  "use strict";

  const CELL = 6;          // map units per grid cell
  const WALL_PAD = 12;     // shapes are stroked this wide: closes gaps between rooms
  const BANK_JOIN = 170;   // same-kind core shapes closer than this form one bank
  const NEAR_WALL = 4;     // extra cost scale for cells close to a wall

  const KIND = { Elev: "elevator", Stair: "stairs", Esc: "escalator" };
  const KIND_NAME = {
    elevator: ["Elevator", "Elevators"],
    stairs: ["Stairs", "Stairs"],
    escalator: ["Escalator", "Escalators"],
  };

  /* ---------------- start points ---------------- */
  function startBanks(data, rooms) {
    const cores = rooms.filter((r) => r.type === "core" && !r.emergency && KIND[r.label]);
    const banks = [];
    cores.forEach((c) => {
      const kind = KIND[c.label];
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

    const walk = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) walk[i] = inside[i * 4] > 127 && blocked[i * 4] < 128 ? 1 : 0;

    // distance (in cells) to the nearest non-walkable cell: keeps routes centred
    const dist = new Float32Array(W * H).fill(Infinity);
    const queue = new Int32Array(W * H);
    let qh = 0, qt = 0;
    for (let i = 0; i < W * H; i++) if (!walk[i]) { dist[i] = 0; queue[qt++] = i; }
    while (qh < qt) {
      const i = queue[qh++], x = i % W, y = (i / W) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if ((dx || dy) && nx >= 0 && ny >= 0 && nx < W && ny < H) {
          const j = ny * W + nx;
          if (dist[j] === Infinity) { dist[j] = dist[i] + 1; queue[qt++] = j; }
        }
      }
    }
    return { W, H, vx, vy, walk, dist, ctx, canvas };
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
  function dijkstra(grid, sources) {
    const { W, H, walk, dist } = grid;
    const N = W * H;
    const cost = new Float64Array(N).fill(Infinity);
    const prev = new Int32Array(N).fill(-1);
    // binary heap of [cost, index]
    const hc = [], hi = [];
    const push = (c, i) => {
      let k = hc.length; hc.push(c); hi.push(i);
      while (k > 0) {
        const p = (k - 1) >> 1;
        if (hc[p] <= hc[k]) break;
        [hc[p], hc[k]] = [hc[k], hc[p]]; [hi[p], hi[k]] = [hi[k], hi[p]]; k = p;
      }
    };
    const pop = () => {
      const c = hc[0], i = hi[0], lc = hc.pop(), li = hi.pop();
      if (hc.length) {
        hc[0] = lc; hi[0] = li;
        let k = 0;
        for (;;) {
          const l = 2 * k + 1, r = l + 1;
          let m = k;
          if (l < hc.length && hc[l] < hc[m]) m = l;
          if (r < hc.length && hc[r] < hc[m]) m = r;
          if (m === k) break;
          [hc[m], hc[k]] = [hc[k], hc[m]]; [hi[m], hi[k]] = [hi[k], hi[m]]; k = m;
        }
      }
      return [c, i];
    };
    sources.forEach((i) => { cost[i] = 0; push(0, i); });
    const SQ2 = Math.SQRT2;
    while (hc.length) {
      const [c, i] = pop();
      if (c > cost[i]) continue;
      const x = i % W, y = (i / W) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx;
        if (!walk[j]) continue;
        if (dx && dy && (!walk[y * W + nx] || !walk[ny * W + x])) continue;   // no corner cutting
        const step = (dx && dy ? SQ2 : 1) * (1 + NEAR_WALL / Math.max(dist[j], 1));
        const nc = c + step;
        if (nc < cost[j]) { cost[j] = nc; prev[j] = i; push(nc, j); }
      }
    }
    return { cost, prev };
  }

  function lineClear(grid, a, b) {
    const { W, walk } = grid;
    let x0 = a % W, y0 = (a / W) | 0;
    const x1 = b % W, y1 = (b / W) | 0;
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
    for (let k = 0; k <= n; k++) {
      const x = Math.round(x0 + (x1 - x0) * k / (n || 1)), y = Math.round(y0 + (y1 - y0) * k / (n || 1));
      if (!walk[y * W + x]) return false;
    }
    return true;
  }

  // keep only the corners: from each kept cell, jump to the farthest cell still in sight
  function straighten(grid, cells) {
    if (cells.length < 3) return cells.slice();
    const out = [cells[0]];
    let i = 0;
    while (i < cells.length - 1) {
      let j = cells.length - 1;
      while (j > i + 1 && !lineClear(grid, cells[i], cells[j])) j--;
      out.push(cells[j]);
      i = j;
    }
    return out;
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
    const res = targets.length ? dijkstra(grid, targets) : null;
    const cellXY = (i) => [grid.vx + ((i % grid.W) + 0.5) * CELL, grid.vy + (((i / grid.W) | 0) + 0.5) * CELL];
    const out = banks.map((b) => {
      const doors = b.doors || (b.doors = cellsNear(grid, b.members.flatMap((m) => m.shapes), 2));
      let best = -1, bc = Infinity;
      if (res) doors.forEach((i) => { if (res.cost[i] < bc) { bc = res.cost[i]; best = i; } });
      return Object.assign({}, b, { reachable: best >= 0 && isFinite(bc), cost: bc, entry: best });
    });
    function pathFrom(bank) {
      if (!res || !bank.reachable) return null;
      const cells = [];
      for (let i = bank.entry; i >= 0; i = res.prev[i]) cells.push(i);
      const pts = straighten(grid, cells).map(cellXY);
      return [[bank.x, bank.y]].concat(pts, [room.labelAt.slice()]);
    }
    return { banks: out, pathFrom };
  }

  /* ---------------- public: turn-by-turn steps ---------------- */
  // pts: map points from the start bank to the room centre (y grows downward)
  function steps(pts, bank, roomName, floor) {
    const how = bank.kind === "elevator" ? "Take an elevator" : bank.kind === "escalator" ? "Take the escalator" : "Take the stairs";
    const out = [how + " to floor " + floor + " (the " + bank.name.toLowerCase() + (bank.near ? " near " + bank.near : "") + ")."];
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

  window.BeaverRoute = { startBanks, buildGrid, planTo, steps, CELL };
})();
