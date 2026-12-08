/* ==========================================================
   BeaverSpot floor plan (floor.html?building=nac&floor=6[&room=6313])
   Draws one floor as a flat SVG from its data/floor-<n>.json, found through
   data/buildings.json. Nothing about the rooms is hard-coded here: shapes,
   labels and positions all come from the JSON, which tools/extract_rooms.py
   generates from the sign photos.

   Map coordinates ("units") are pixels of the straightened, stitched photo
   (see "units" in the JSON). The view is { cx, cy, s }: the map point at
   the center of the screen and the zoom in screen px per map unit.

   Other scripts can follow along through events on document:
     "beaverspot:floorready"  detail { building, floor, roomIds }
     "beaverspot:roomchange"  detail { building, floor, roomId, name } (roomId null = none)
   The latest of each is also kept on window.BeaverFloor, for scripts that
   start listening late.
   ========================================================== */
(function () {
  "use strict";

  const S = window.BeaverSite;
  const API = window.BeaverAPI;
  const CONFIG = {
    labelPx: 13,          // room numbers, constant size on screen
    minorPx: 11,          // "Stair", "Men" ... labels
    labelPad: 3,          // px of air between a label and the walls around it
    minZoom: 0.8,         // x the "whole floor" zoom
    maxZoom: 14,          // x the "whole floor" zoom (raised if a room needs more)
    animMs: 450,
    wheelSpeed: 0.0015,
  };
  const NAME_EM = 0.85;   // a room's name line, relative to its number

  const NS = "http://www.w3.org/2000/svg";
  const $ = (id) => document.getElementById(id);
  const map = $("fp-map");
  const svg = $("fp-svg");
  const statusEl = $("fp-status");
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  let data = null;
  let rooms = [];               // every entry in the JSON, with parsed geometry
  let amenities = {};           // room id -> amenities shown: file + students' saved reports + unsaved edits
  let amenitiesFromFile = {};   // the file as loaded, never edited
  const reports = new Map();    // room id -> students' saved amenity reports, oldest first (Supabase)
  const drafts = new Map();     // room id -> { field: value or null } changed with "Update amenities", not saved yet
  const byId = new Map();
  let selected = null;
  let bounds = null;            // floor bounding box in map units
  let labelNeedScale = 0;       // zoom at which every room number fits (set by prepareLabels)
  const view = { cx: 0, cy: 0, s: 1 };
  let fitScale = 1, minScale = 0.1, maxScale = 10;
  let viewW = 1, viewH = 1;
  let layers = {};

  /* ---------------- helpers ---------------- */
  function el(tag, attrs, parent) {
    const n = document.createElementNS(NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  function parsePath(d) {
    const nums = d.match(/-?\d+(\.\d+)?/g).map(Number);
    const pts = [];
    for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i], nums[i + 1]]);
    return pts;
  }

  const deepCopy = (o) => JSON.parse(JSON.stringify(o));

  function bboxOf(polys) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    polys.forEach((p) => p.forEach(([x, y]) => {
      if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
    }));
    return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
  }

  function inside(poly, x, y) {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  }

  // Does segment a-b pass through the open box? (Liang-Barsky clipping)
  function segHitsBox(ax, ay, bx, by, x0, y0, x1, y1) {
    let t0 = 0, t1 = 1;
    const dx = bx - ax, dy = by - ay;
    const p = [-dx, dx, -dy, dy], q = [ax - x0, x1 - ax, ay - y0, y1 - ay];
    for (let i = 0; i < 4; i++) {
      if (p[i] === 0) { if (q[i] <= 0) return false; }
      else {
        const r = q[i] / p[i];
        if (p[i] < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
        else { if (r < t0) return false; if (r < t1) t1 = r; }
      }
    }
    return t1 - t0 > 1e-6;
  }

  function boxFits(poly, cx, cy, hw, hh) {
    const x0 = cx - hw, x1 = cx + hw, y0 = cy - hh, y1 = cy + hh;
    if (!inside(poly, x0, y0) || !inside(poly, x1, y0) || !inside(poly, x1, y1) || !inside(poly, x0, y1)) return false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      if (segHitsBox(poly[j][0], poly[j][1], poly[i][0], poly[i][1], x0, y0, x1, y1)) return false;
    }
    return true;
  }

  // Largest k so a w x h box (screen px) scaled by k fits in the polygon around
  // (cx, cy). The label then fits at any zoom s >= 1 / k.
  function maxFit(poly, cx, cy, w, h) {
    let lo = 0, hi = 50;
    if (!boxFits(poly, cx, cy, 1e-3, 1e-3)) return 0;
    for (let i = 0; i < 22; i++) {
      const k = (lo + hi) / 2;
      if (boxFits(poly, cx, cy, (k * w) / 2, (k * h) / 2)) lo = k; else hi = k;
    }
    return lo;
  }

  const measureCtx = document.createElement("canvas").getContext("2d");
  function textWidth(text, px, weight) {
    measureCtx.font = weight + " " + px + "px system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
    return measureCtx.measureText(text).width;
  }

  function natural(a, b) {
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  }

  function displayName(r) {
    // strips are stored as "6225-6265": show a real range dash
    return r.id.replace(/^(\d+)-(\d+)$/, "$1–$2");
  }
  // "Room 6313", or "Rooms 6225–6265" for a strip of small rooms
  const roomName = (r) => (r.id.includes("-") ? "Rooms " : "Room ") + displayName(r);
  // "Aronow Theater (Room 1101)" when the room has a name, else "Room 1101"
  const fullName = (r) => (r.name ? r.name + " (" + roomName(r) + ")" : roomName(r));

  /* ---------------- kinds and categories (drive the map colors) ----------------
     Non-room spaces: data "type" is room / core / restroom / closet / void. A
     "core" space is split by its label into stair / elevator / escalator /
     entrance, so each gets its own color (css/floor.css, .k-*).
     Rooms may carry an optional "category" (one of CATEGORIES) and "name";
     a category tints the room (.c-*) and adds a legend entry on floors that
     have one. Unknown categories fall back to "other". */
  const CATEGORIES = {
    library: "Library",
    study: "Study space",
    lab: "Computer lab",
    theater: "Theater, auditorium",
    dining: "Food, café",
    service: "Student services",
    office: "Office, department",
    lounge: "Lounge, club space",
    athletics: "Pool, athletics",
    other: "Other place",
  };
  function kindOf(r) {
    if (r.type !== "core") return r.type;
    const t = ((r.label || "") + " " + r.id).toLowerCase();
    if (/\besc|escalator/.test(t)) return "escalator";
    if (/\belev/.test(t)) return "elevator";
    if (/\bstair/.test(t)) return "stair";
    if (/entrance|\bentry/.test(t)) return "entrance";
    return "core";
  }
  function categoryOf(r) {
    if (r.type !== "room" || !r.category) return null;
    const c = String(r.category).toLowerCase();
    return Object.prototype.hasOwnProperty.call(CATEGORIES, c) ? c : "other";
  }

  /* ---------------- load ---------------- */
  // URL: floor.html?building=nac&floor=6[&room=6313]. Without params it shows
  // NAC floor 6. The floor's data file is looked up in data/buildings.json.
  const urlParams = S.params();
  const want = {
    building: (urlParams.get("building") || "nac").toLowerCase(),
    floor: urlParams.get("floor") || "6",
    room: urlParams.get("room"),
  };

  let otherFloors = [];         // this building's mapped floors, for the floor menu in the title

  class NotMapped extends Error {
    constructor(building) { super("not mapped"); this.building = building; }
  }

  function resolveFloor() {
    return S.loadSite().then((site) => {
      const b = S.findBuilding(site, want.building);
      const live = (b && b.status === "live" ? b.floors || [] : []).filter((x) => x.status === "live" && x.data);
      const f = live.find((x) => x.floor === want.floor);
      if (!f) throw new NotMapped(b);
      otherFloors = live.filter((x) => x.page).sort((p, q) => parseFloat(p.floor) - parseFloat(q.floor));
      return f;
    });
  }

  // The amenities file is optional: if it is missing or broken the map still
  // loads and every room just shows "no amenity info yet".
  function loadAmenities(url) {
    if (!url) return Promise.resolve({});
    return S.fetchJson(url)
      .then((json) => json.rooms || {})
      .catch((err) => { console.warn("Could not load amenities: " + err.message); return {}; });
  }

  function showLoadError(err) {
    if (err instanceof NotMapped) {
      const b = err.building;
      const a = document.createElement("a");
      a.href = b ? "building.html?building=" + encodeURIComponent(b.id) : "index.html";
      a.textContent = b ? "See " + b.short + "'s mapped floors" : "Back to home";
      statusEl.replaceChildren("This floor is not mapped yet. ", a);
      return;
    }
    console.error(err);
    statusEl.textContent = "Could not load this floor plan (" + err.message +
      "). Open this page through a local server, for example VS Code Live Server.";
  }

  statusEl.textContent = "Loading floor plan…";
  resolveFloor()
    .then((f) => Promise.all([S.fetchJson(f.data), loadAmenities(f.amenities)]))
    .then(([json, info]) => {
      amenitiesFromFile = deepCopy(info);   // untouched copy; saved reports go on top of it
      amenities = deepCopy(info);
      statusEl.textContent = "";
      init(json);
      openRoomFromUrl();
      loadReports();
    })
    .catch(showLoadError);

  // Students' saved amenity updates come from Supabase after the map is up.
  function loadReports() {
    if (!API || !API.configured) return;
    API.amenityReportsFor(want.building).then((rows) => {
      reports.clear();
      rows.forEach((r) => {
        if (!reports.has(r.room)) reports.set(r.room, []);
        reports.get(r.room).push(r);
      });
      reports.forEach((_, id) => rebuildRoom(id));
      if (selected) { showAmenities(selected); loadEditor(selected); }
      if (activeFilters.size) applyFilters();
    });
  }

  /* ---------------- events for other scripts (js/reviews.js) ---------------- */
  const shared = window.BeaverFloor = { ready: null, room: null };
  function announce(type, detail) {
    shared[type === "floorready" ? "ready" : "room"] = detail;
    document.dispatchEvent(new CustomEvent("beaverspot:" + type, { detail }));
  }
  function announceRoom(r) {
    announce("roomchange", { building: want.building, floor: String(data.floor),
      roomId: r ? r.id : null, name: r ? roomName(r) : "" });
  }

  // ?room=6313 (or a lettered office like 6295B): open with it selected and zoomed
  function openRoomFromUrl() {
    if (!want.room) return;
    const q = want.room.toLowerCase();
    const r = rooms.find((x) => x.clickable &&
      (x.id.toLowerCase() === q || (x.aliases || []).some((a) => a.toLowerCase() === q)));
    if (r) select(r, { zoom: true, instant: true });
    else statusEl.textContent = "Room " + want.room + " is not on this floor plan.";
  }

  // "Floor 1" in the title is a button: it opens the list of mapped floors
  // of this building, and picking one opens that floor's page.
  function buildFloorMenu() {
    if (otherFloors.length < 2) return;
    const h = $("fp-title");
    h.replaceChildren(data.building + " · ");
    const wrap = document.createElement("span");
    wrap.className = "fp-floor-pick";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "fp-floor-btn";
    btn.setAttribute("aria-haspopup", "true");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-controls", "fp-floor-menu");
    btn.setAttribute("aria-label", "Floor " + data.floor + ", change floor");
    const caret = document.createElement("span");
    caret.setAttribute("aria-hidden", "true");
    caret.textContent = "▾";
    btn.append("Floor " + data.floor + " ", caret);
    const menu = document.createElement("ul");
    menu.id = "fp-floor-menu";
    menu.className = "fp-floor-menu";
    menu.hidden = true;
    otherFloors.forEach((f) => {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = f.page;
      a.textContent = "Floor " + f.floor;
      if (f.floor === String(data.floor)) a.setAttribute("aria-current", "page");
      li.appendChild(a);
      menu.appendChild(li);
    });
    wrap.append(btn, menu);
    h.appendChild(wrap);

    const links = () => [...menu.querySelectorAll("a")];
    function open(show) {
      menu.hidden = !show;
      btn.setAttribute("aria-expanded", String(show));
      if (show) (menu.querySelector("[aria-current]") || links()[0]).focus();
    }
    btn.addEventListener("click", () => open(menu.hidden));
    document.addEventListener("click", (e) => { if (!wrap.contains(e.target)) open(false); });
    wrap.addEventListener("keydown", (e) => {
      if (menu.hidden) return;
      const all = links(), i = all.indexOf(document.activeElement);
      if (e.key === "Escape") { e.stopPropagation(); open(false); btn.focus(); }
      else if (e.key === "ArrowDown") { e.preventDefault(); all[(i + 1) % all.length].focus(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); all[(i - 1 + all.length) % all.length].focus(); }
    });
  }

  function init(json) {
    data = json;
    const title = data.building + " · Floor " + data.floor;
    $("fp-title").textContent = title;
    document.title = title + " | BeaverSpot";
    buildFloorMenu();

    // floor-specific notice from the data file (floor 4: the two halves are not connected)
    if (data.note) {
      const note = document.createElement("p");
      note.className = "fp-floor-note";
      note.setAttribute("role", "note");
      note.textContent = data.note;
      $("fp-title").after(note);
    }

    rooms = data.rooms.map((r) => {
      const polys = r.shapes.map(parsePath);
      const room = Object.assign({}, r, { polys, bbox: bboxOf(polys), clickable: r.type === "room" });
      room.kind = kindOf(r);
      room.cat = categoryOf(r);
      byId.set(r.id, room);
      return room;
    });
    const [vx, vy, vw, vh] = data.viewBox;
    bounds = { x0: vx, y0: vy, x1: vx + vw, y1: vy + vh, w: vw, h: vh };

    buildSvg();
    buildLegend();
    prepareLabels();
    buildList();
    markPhotos();
    buildFilters();
    buildEditor();
    bindEvents();
    bindSplitter();
    setupDirections();

    const ro = new ResizeObserver(() => onResize());
    ro.observe(map);
    onResize(true);

    announce("floorready", { building: want.building, floor: String(data.floor),
      roomIds: rooms.filter((r) => r.clickable).map((r) => r.id) });
  }

  /* ---------------- drawing ---------------- */
  function buildSvg() {
    svg.replaceChildren();
    svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
    const defs = el("defs", {}, svg);
    const hatch = el("pattern", { id: "fp-hatch", patternUnits: "userSpaceOnUse", width: 14, height: 14,
      patternTransform: "rotate(45)" }, defs);
    el("rect", { width: 14, height: 14, class: "fp-hatch-bg" }, hatch);
    el("line", { x1: 0, y1: 0, x2: 0, y2: 14, class: "fp-hatch-line", "stroke-width": 4 }, hatch);

    layers.floor = el("g", { class: "fp-floor", "aria-hidden": "true" }, svg);
    (data.outline || []).forEach((d) => el("path", { d }, layers.floor));
    // plain text on the map outside the rooms (floor 3: the campus between the two buildings)
    layers.areas = el("g", { class: "fp-areas", "aria-hidden": "true" }, svg);
    (data.areas || []).forEach((a) => {
      el("text", { x: a.at[0], y: a.at[1] }, layers.areas).textContent = a.label;
    });

    layers.spaces = el("g", { class: "fp-spaces", "aria-hidden": "true" }, svg);
    layers.rooms = el("g", { class: "fp-rooms" }, svg);
    layers.top = el("g", { class: "fp-top", "aria-hidden": "true" }, svg);
    layers.route = el("g", { class: "fp-route", "aria-hidden": "true" }, svg);     // directions line
    layers.labelsMinor = el("g", { class: "fp-labels", "aria-hidden": "true" }, svg);
    layers.labels = el("g", { class: "fp-labels", "aria-hidden": "true" }, svg);
    layers.starts = el("g", { class: "fp-starts" }, svg);                           // start points + end pin

    // keyboard order follows the plan: rows top to bottom, then left to right
    const ordered = rooms.slice().sort((a, b) =>
      Math.round(a.labelAt[1] / 120) - Math.round(b.labelAt[1] / 120) || a.labelAt[0] - b.labelAt[0]);

    ordered.forEach((r) => {
      const g = el("g", { "data-room": r.id }, r.clickable ? layers.rooms : layers.spaces);
      if (r.clickable) {
        g.setAttribute("class", "fp-room" + (r.cat ? " c-" + r.cat : ""));
        g.setAttribute("tabindex", "0");
        g.setAttribute("role", "button");
        g.setAttribute("aria-pressed", "false");
        g.setAttribute("aria-label", fullName(r));
      } else {
        g.setAttribute("class", "fp-space t-" + r.type + " k-" + r.kind);
      }
      r.shapes.forEach((d) => el("path", { d }, g));
      r.g = g;
    });
    // A big utility space can hold smaller ones (floor 7's 73MR3 holds two
    // stairs): draw the bigger shapes first so the smaller ones stay on top.
    const area = (g) => { const b = g.getBBox(); return b.width * b.height; };
    [...layers.spaces.children]
      .map((g) => [g, area(g)])
      .sort((a, b) => b[1] - a[1])
      .forEach(([g]) => layers.spaces.appendChild(g));
  }

  function prepareLabels() {
    const area = (poly) => { const b = bboxOf([poly]); return b.w * b.h; };
    let need = 0;
    rooms.forEach((r) => {
      if (!r.label) return;
      const minor = r.type !== "room";
      const px = minor ? CONFIG.minorPx : CONFIG.labelPx;
      const w = textWidth(r.label, px, minor ? 500 : 600) + 2 * CONFIG.labelPad;
      const h = px * 0.9 + 2 * CONFIG.labelPad;
      const [cx, cy] = r.labelAt;
      // the shape holding the label point, else the biggest one
      const poly = r.polys.find((p) => inside(p, cx, cy)) ||
        r.polys.reduce((a, b) => (area(b) > area(a) ? b : a));
      const kH = maxFit(poly, cx, cy, w, h);
      // turn the label on its side only in clearly tall, narrow rooms (as the
      // sign does for 6116-6120); square rooms just wait until it fits flat
      const pb = bboxOf([poly]);
      const kV = pb.h >= 1.5 * pb.w ? maxFit(poly, cx, cy, h, w) : 0;
      // zoom at which the label first fits flat / turned on its side
      r.minH = kH > 0 ? 1 / kH : Infinity;
      r.minV = kV > 0 ? 1 / kV : Infinity;
      r.labelScale = Math.min(r.minH, r.minV);
      if (r.clickable && isFinite(r.labelScale)) need = Math.max(need, r.labelScale);
      const t = el("text", { x: cx, y: cy, hidden: "" }, minor ? layers.labelsMinor : layers.labels);
      if (minor) t.setAttribute("class", "is-minor");
      t.textContent = r.label;
      r.text = t;
      r.labelMode = null;
      // named rooms: the name goes under the number once both fit flat
      r.minName = Infinity;
      if (r.name && !minor) {
        const nameText = r.name.length > 34 ? r.name.slice(0, 32).trimEnd() + "…" : r.name;
        const nw = Math.max(w, textWidth(nameText, CONFIG.labelPx * NAME_EM, 500) + 2 * CONFIG.labelPad);
        const nh = px * 0.9 * (1 + NAME_EM * 1.15) + 2 * CONFIG.labelPad;
        const kN = maxFit(poly, cx, cy, nw, nh);
        if (kN > 0) {
          r.minName = 1 / kN;
          t.textContent = "";
          r.numSpan = el("tspan", { x: cx, dy: "0" }, t);
          r.numSpan.textContent = r.label;
          r.nameSpan = el("tspan", { x: cx, class: "fp-label-name" }, t);
          r.nameSpan.textContent = nameText;
        }
      }
    });
    labelNeedScale = need;
    prepareSubLabels();
  }

  // A room drawn as several boxes (403 with 403A and 403B) can name each box:
  // shapeLabels[i] is the label for shapes[i] ("" or null = none). The main
  // label already sits in its box, so a box holding labelAt is skipped. Each
  // extra label is small and shows once it fits inside its own box.
  function prepareSubLabels() {
    rooms.forEach((r) => {
      r.subs = [];
      if (!Array.isArray(r.shapeLabels)) return;
      r.polys.forEach((poly, i) => {
        const text = r.shapeLabels[i];
        if (!text || text === r.label || inside(poly, r.labelAt[0], r.labelAt[1])) return;
        const b = bboxOf([poly]);
        const cx = b.x0 + b.w / 2, cy = b.y0 + b.h / 2;
        const w = textWidth(text, CONFIG.minorPx, 500) + 2 * CONFIG.labelPad;
        const h = CONFIG.minorPx * 0.9 + 2 * CONFIG.labelPad;
        const kH = maxFit(poly, cx, cy, w, h);
        const kV = b.h >= 1.5 * b.w ? maxFit(poly, cx, cy, h, w) : 0;
        const t = el("text", { x: cx, y: cy, hidden: "", class: "is-minor fp-sublabel" }, layers.labelsMinor);
        t.textContent = text;
        r.subs.push({ t, cx, cy, minH: kH > 0 ? 1 / kH : Infinity, minV: kV > 0 ? 1 / kV : Infinity, mode: null });
      });
    });
  }

  function updateSubLabels(s) {
    rooms.forEach((r) => (r.subs || []).forEach((u) => {
      const mode = s >= u.minH ? "h" : s >= u.minV ? "v" : null;
      if (mode === u.mode) return;
      u.mode = mode;
      if (!mode) { u.t.setAttribute("hidden", ""); return; }
      u.t.removeAttribute("hidden");
      if (mode === "v") u.t.setAttribute("transform", "rotate(-90 " + u.cx + " " + u.cy + ")");
      else u.t.removeAttribute("transform");
    }));
  }

  function updateLabels() {
    const s = view.s;
    layers.labels.setAttribute("font-size", (CONFIG.labelPx / s).toFixed(4));
    layers.labelsMinor.setAttribute("font-size", (CONFIG.minorPx / s).toFixed(4));
    layers.areas.setAttribute("font-size", (CONFIG.minorPx / s).toFixed(4));
    updateSubLabels(s);
    rooms.forEach((r) => {
      if (!r.text) return;
      // flat if it fits; on its side only if that fits and flat does not;
      // "n" = flat with the room's name on a second line
      const mode = s >= r.minName ? "n" : s >= r.minH ? "h" : s >= r.minV ? "v" : null;
      if (mode === r.labelMode) return;
      r.labelMode = mode;
      if (!mode) { r.text.setAttribute("hidden", ""); return; }
      r.text.removeAttribute("hidden");
      if (mode === "v") r.text.setAttribute("transform", "rotate(-90 " + r.labelAt[0] + " " + r.labelAt[1] + ")");
      else r.text.removeAttribute("transform");
      if (r.nameSpan) {
        const two = mode === "n";
        r.nameSpan.style.display = two ? "" : "none";
        // two lines: lift the number half a line so the pair stays centred
        r.numSpan.setAttribute("dy", two ? "-0.55em" : "0");
        r.nameSpan.setAttribute("dy", two ? "1.15em" : "0");
      }
    });
  }

  /* ---------------- legend: only what this floor has ---------------- */
  const LEGEND = [
    ["k-room", "Room", (r) => r.type === "room" && !r.cat],
    ["k-restroom", "Restroom", (r) => r.kind === "restroom"],
    ["k-stair", "Stairs", (r) => r.kind === "stair"],
    ["k-escalator", "Escalator", (r) => r.kind === "escalator"],
    ["k-elevator", "Elevator", (r) => r.kind === "elevator"],
    ["k-entrance", "Entrance", (r) => r.kind === "entrance"],
    ...Object.keys(CATEGORIES).map((c) => ["c-" + c, CATEGORIES[c], (r) => r.cat === c]),
    ["k-closet", "Utility", (r) => r.kind === "closet"],
    ["k-void", "Open shaft", (r) => r.kind === "void"],
  ];
  // The key starts open on a wide map and folds to a "Map key" button while a
  // room's details take half the stage (or on phones); the button overrides that.
  let legendPref = null;       // null = automatic, else true (open) / false (closed)
  const narrow = window.matchMedia("(max-width: 760px)");
  function syncLegend() {
    const ul = $("fp-legend");
    if (!ul) return;
    const open = legendPref !== null ? legendPref
      : !($("fp-stage").classList.contains("has-room") || narrow.matches);
    ul.classList.toggle("is-closed", !open);
    const b = ul.querySelector(".fp-legend-toggle");
    if (b) b.setAttribute("aria-expanded", String(open));
  }
  function buildLegend() {
    const ul = $("fp-legend");
    if (!ul) return;
    ul.querySelectorAll("li[data-auto]").forEach((li) => li.remove());
    const match = $("fp-legend-match");
    const head = document.createElement("li");
    head.dataset.auto = "";
    head.className = "fp-legend-head";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "fp-legend-toggle";
    toggle.textContent = "Map key";
    toggle.addEventListener("click", () => {
      legendPref = ul.classList.contains("is-closed");
      syncLegend();
    });
    head.appendChild(toggle);
    ul.prepend(head);
    LEGEND.forEach(([cls, text, has]) => {
      if (!rooms.some(has)) return;
      const li = document.createElement("li");
      li.dataset.auto = "";
      const sw = document.createElement("i");
      sw.className = "sw " + cls;
      li.append(sw, text);
      ul.insertBefore(li, match);
    });
    narrow.addEventListener("change", syncLegend);
    syncLegend();
  }

  /* ---------------- view / zoom / pan ---------------- */
  let raf = 0;
  function render() {
    raf = 0;
    const w = viewW / view.s, h = viewH / view.s;
    svg.setAttribute("viewBox", [view.cx - w / 2, view.cy - h / 2, w, h].map((v) => v.toFixed(2)).join(" "));
    updateLabels();
    sizeRouteMarkers();
  }
  function schedule() { if (!raf) raf = requestAnimationFrame(render); }

  function clampView(v) {
    v.s = clamp(v.s, minScale, maxScale);
    // the screen center may not leave the floor, so the plan cannot get lost
    v.cx = clamp(v.cx, bounds.x0, bounds.x1);
    v.cy = clamp(v.cy, bounds.y0, bounds.y1);
    return v;
  }
  function setView(v) { Object.assign(view, clampView(v)); schedule(); }

  function fitView() {
    return { cx: bounds.x0 + bounds.w / 2, cy: bounds.y0 + bounds.h / 2, s: fitScale };
  }

  function onResize(first) {
    const r = map.getBoundingClientRect();
    if (!r.width || !r.height) return;
    viewW = r.width; viewH = r.height;
    fitScale = Math.min(viewW / bounds.w, viewH / bounds.h);
    minScale = fitScale * CONFIG.minZoom;
    // make sure that fully zoomed in, every room has its number
    maxScale = Math.max(fitScale * CONFIG.maxZoom, labelNeedScale * 1.05);
    if (first === true) Object.assign(view, fitView());
    setView(Object.assign({}, view));
    render();
  }

  function screenPoint(e) {
    const r = map.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  function toMap(p, v) {
    v = v || view;
    return { x: v.cx + (p.x - viewW / 2) / v.s, y: v.cy + (p.y - viewH / 2) / v.s };
  }
  // a view at zoom s that keeps map point m under screen point p
  function viewKeeping(m, p, s) {
    return { s, cx: m.x - (p.x - viewW / 2) / s, cy: m.y - (p.y - viewH / 2) / s };
  }

  function zoomAt(p, factor) {
    const s = clamp(view.s * factor, minScale, maxScale);
    setView(viewKeeping(toMap(p), p, s));
  }

  let anim = 0;
  function stopAnim() { if (anim) cancelAnimationFrame(anim); anim = 0; }
  function animateTo(target) {
    stopAnim();
    target = clampView(Object.assign({}, target));
    if (reduceMotion.matches) { setView(target); return; }
    const from = Object.assign({}, view);
    const t0 = performance.now();
    const ease = (t) => 1 - Math.pow(1 - t, 3);
    const step = (now) => {
      const t = Math.min(1, (now - t0) / CONFIG.animMs);
      const e = ease(t);
      // zoom moves in log space so it feels even; center follows linearly
      const s = from.s * Math.pow(target.s / from.s, e);
      Object.assign(view, { s, cx: from.cx + (target.cx - from.cx) * e, cy: from.cy + (target.cy - from.cy) * e });
      render();
      anim = t < 1 ? requestAnimationFrame(step) : 0;
    };
    anim = requestAnimationFrame(step);
  }
  function animateZoomAt(p, factor) {
    const s = clamp(view.s * factor, minScale, maxScale);
    animateTo(viewKeeping(toMap(p), p, s));
  }

  function zoomToRoom(r, instant) {
    const b = r.bbox;
    let s = Math.min(viewW / (b.w * 3), viewH / (b.h * 3));   // room about a third of the view
    s = Math.max(s, (isFinite(r.labelScale) ? r.labelScale : 0) * 1.15, fitScale * 2.5);
    if (instant) setView({ cx: b.cx, cy: b.cy, s });           // page load: no animation
    else animateTo({ cx: b.cx, cy: b.cy, s });
  }

  /* ---------------- selection ---------------- */
  function drawCopy(r, cls) {
    const g = el("g", { class: cls }, layers.top);
    r.shapes.forEach((d) => el("path", { d }, g));
    return g;
  }

  function select(r, opts) {
    opts = opts || {};
    if (!r || !r.clickable) return;
    if (selected) {
      selected.g.classList.remove("is-selected");
      selected.g.setAttribute("aria-pressed", "false");
    }
    selected = r;
    r.g.classList.add("is-selected");
    r.g.setAttribute("aria-pressed", "true");
    layers.top.querySelectorAll(".fp-sel").forEach((n) => n.remove());
    drawCopy(r, "fp-sel");

    $("fp-details-title").textContent = r.name || roomName(r);
    $("fp-details-where").textContent = [r.cat && r.cat !== "other" ? CATEGORIES[r.cat] : null,
      data.building + " · Floor " + data.floor, r.name ? roomName(r) : null].filter(Boolean).join(" · ");
    const notes = [];
    if (r.aliases && r.aliases.length) {
      notes.push(r.id.includes("-") ? r.aliases.length + " small rooms in a row"
        : "Includes " + r.aliases.join(", "));
    }
    // a floor not traced from a sign photo says where its guesses came from (lowNote)
    if (r.confidence === "low") notes.push(data.lowNote || "Room number read from a photo of the floor sign; not checked yet.");
    const note = $("fp-details-note");
    note.textContent = notes.join(" ");
    note.hidden = !notes.length;
    fillPhotos(r);
    showAmenities(r);
    loadEditor(r);
    if (nav.active) exitDirections(false);
    clearRoute();
    showDetails(true);
    announceRoom(r);

    // jump the picker to this room's hundred (while filtering, the list shows matches instead)
    if (!activeFilters.size && seriesOf(r) !== series) showSeries(seriesOf(r));
    listButtons.forEach((b, id) => b.setAttribute("aria-current", id === r.id ? "true" : "false"));
    const b = listButtons.get(r.id);
    if (b && b.offsetParent) b.scrollIntoView({ block: "nearest" });
    if (opts.zoom) zoomToRoom(r, opts.instant);
  }

  function clearSelection() {
    if (!selected) return;
    selected.g.classList.remove("is-selected");
    selected.g.setAttribute("aria-pressed", "false");
    if (nav.active) exitDirections(false);
    selected = null;
    layers.top.querySelectorAll(".fp-sel").forEach((n) => n.remove());
    clearRoute();
    showDetails(false);
    listButtons.forEach((b) => b.setAttribute("aria-current", "false"));
    announceRoom(null);
  }

  // Opening/closing the details panel changes the map's size. Measure it right
  // away (not on the next ResizeObserver tick) so a zoom that follows fits the
  // new, smaller map.
  function showDetails(open) {
    const stage = $("fp-stage");
    if (stage.classList.contains("has-room") === open) return;
    $("fp-details").hidden = !open;
    stage.classList.toggle("has-room", open);
    syncLegend();
    onResize();
  }

  /* ---------------- map / details splitter ---------------- */
  // The handle between the map and the details panel. Dragging it (or arrow
  // keys, Home/End) changes how much of the stage the map gets; double-click
  // goes back to the default. The map keeps its zoom while resizing (onResize
  // keeps view.s), so it shows more or less of the floor instead of stretching.
  function bindSplitter() {
    const handle = $("fp-split");
    const stage = $("fp-stage");
    const DEFAULT = 55, MIN = 15, MAX = 85;   // map's share of the stage, in %
    const MIN_PX = 120;                       // neither side gets smaller than this
    let share = DEFAULT;

    function setShare(pct) {
      // stage height minus padding and the handle strip = space to split
      const total = $("fp-map").offsetHeight + $("fp-details").offsetHeight;
      const lo = total ? Math.max(MIN, (MIN_PX / total) * 100) : MIN;
      const hi = total ? Math.min(MAX, 100 - (MIN_PX / total) * 100) : MAX;
      share = Math.round(clamp(pct, lo, Math.max(lo, hi)) * 10) / 10;
      stage.style.setProperty("--fp-map-fr", share + "fr");
      stage.style.setProperty("--fp-details-fr", (100 - share) + "fr");
      handle.setAttribute("aria-valuenow", String(Math.round(share)));
      onResize();
    }

    let drag = null;
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const mapBox = $("fp-map").getBoundingClientRect();
      const total = mapBox.height + $("fp-details").getBoundingClientRect().height;
      drag = { id: e.pointerId, top: mapBox.top, total, grab: e.clientY - mapBox.bottom };
      handle.setPointerCapture(e.pointerId);
      handle.classList.add("is-dragging");
      document.body.classList.add("is-splitting");
    });
    handle.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id || !drag.total) return;
      const mapH = e.clientY - drag.grab - drag.top;
      setShare((mapH / drag.total) * 100);
    });
    const endDrag = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      handle.classList.remove("is-dragging");
      document.body.classList.remove("is-splitting");
    };
    handle.addEventListener("pointerup", endDrag);
    handle.addEventListener("pointercancel", endDrag);
    handle.addEventListener("dblclick", () => setShare(DEFAULT));

    handle.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 10 : 3;
      const next = { ArrowUp: share - step, ArrowDown: share + step, Home: MIN, End: MAX }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      setShare(next);
    });
  }

  /* ---------------- room amenities ---------------- */
  // Checked-in-person amenities from the amenities file (see its _readme for the
  // fields). Fields left out of a room's entry show as "Not checked"; a value
  // outside the allowed list shows as-is and logs a warning so typos get noticed.
  const LEVELS = {
    outlets: { none: "None", few: "A few", some: "Some", many: "Many", "every-seat": "At every seat" },
    wifi: { none: "None", weak: "Weak", ok: "OK", good: "Good", excellent: "Excellent" },
    noise: { silent: "Silent", quiet: "Quiet", moderate: "Moderate", loud: "Loud" },
  };
  const AMENITY_FIELDS = [
    { key: "capacity",     label: "Seats",         show: (v) => (Number.isInteger(v) && v >= 0 ? String(v) : null) },
    { key: "outlets",      label: "Outlets",       show: (v) => LEVELS.outlets[v] || null },
    { key: "wifi",         label: "Wi-Fi",         show: (v) => LEVELS.wifi[v] || null },
    { key: "noise",        label: "Noise",         show: (v) => LEVELS.noise[v] || null },
    { key: "hours",        label: "Hours",         show: (v) => (typeof v === "string" && v.trim()) || null },
  ];

  function showAmenities(r) {
    const info = amenities[r.id];
    const list = $("fp-amenities-list");
    const extra = $("fp-amenities-extra");
    list.replaceChildren();
    list.hidden = !info;
    $("fp-amenities-empty").hidden = !!info;
    extra.hidden = true;
    if (!info) return;

    AMENITY_FIELDS.forEach((f) => {
      const v = info[f.key];
      const given = v !== undefined && v !== null;
      let text = given ? f.show(v) : null;
      if (given && text === null) {
        console.warn("amenities: room " + r.id + " has an unexpected " + f.key + ":", v);
        text = String(v);
      }
      const row = document.createElement("div");
      if (text === null) row.className = "is-unknown";
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = f.label;
      dd.textContent = text === null ? "Not checked" : text;
      row.append(dt, dd);
      list.appendChild(row);
    });

    const bits = [];
    if (info.notes) bits.push(info.notes);
    if (info.checked) bits.push("Checked " + info.checked + ".");
    const reps = reports.get(r.id) || [];
    if (reps.length) {
      bits.push("Updated by " + reps.length + (reps.length === 1 ? " student" : " students") +
        ", last on " + API.formatDate(reps[reps.length - 1].updated_at) + ".");
    }
    if (drafts.has(r.id)) bits.push(canSave ? "Your changes save when you submit a review." : "Your changes are not saved.");
    extra.textContent = bits.join(" ");
    extra.hidden = !bits.length;
  }

  /* ---------------- amenity editor ---------------- */
  // Part of the "Leave a Review" form: one control per field in AMENITY_FIELDS,
  // each starting at "N/A" when the room has no value for it. Changes show at
  // once (boxes and map filters) as a draft; "Submit Review" (js/reviews.js)
  // saves the review, then calls shared.saveAmenities() to store the draft in
  // Supabase as the student's own report for the room (one per student per
  // room, like reviews; see amenity_reports in supabase/schema.sql). What a room
  // shows is the average of the amenities file and every saved report
  // (API.mergeAmenities in js/backend.js).
  const EDIT_KIND = {
    capacity: "number", outlets: "level", wifi: "level", noise: "level", hours: "text",
  };
  const NA = "N/A";
  const editors = new Map();      // field key -> { show(value) } that puts a value into its control
  const canSave = !!(API && API.configured);

  // what a room shows without unsaved edits: file, then each saved report on top
  function savedInfo(id) {
    return API && API.mergeAmenities
      ? API.mergeAmenities(amenitiesFromFile[id], reports.get(id) || []).info
      : (amenitiesFromFile[id] ? deepCopy(amenitiesFromFile[id]) : null);
  }
  // recompute what room `id` shows: saved data plus its draft, if any
  function rebuildRoom(id) {
    const info = savedInfo(id) || {};
    const draft = drafts.get(id);
    if (draft) Object.keys(draft).forEach((k) => {
      if (draft[k] === null) delete info[k];
      else info[k] = draft[k];
    });
    if (Object.keys(info).length) amenities[id] = info;
    else delete amenities[id];
  }

  function setAmenity(key, value) {
    if (!selected) return;
    const r = selected;
    const draft = drafts.get(r.id) || {};
    draft[key] = value;
    drafts.set(r.id, draft);
    rebuildRoom(r.id);
    showAmenities(r);
    if (activeFilters.size) applyFilters();
    updateFoot(r);
  }

  function editRow(f) {
    const row = document.createElement("div");
    row.className = "fp-edit-row fp-edit-" + EDIT_KIND[f.key];
    const id = "fp-edit-" + f.key;
    const label = document.createElement(EDIT_KIND[f.key] === "yesno" ? "span" : "label");
    label.className = "fp-edit-label";
    label.id = id + "-label";
    label.textContent = f.label;
    if (label.tagName === "LABEL") label.htmlFor = id;
    row.appendChild(label);
    return { row, id, label };
  }

  // slider: position 0 is N/A, then the field's allowed values, e.g. noise:
  // N/A, Silent, Quiet, Moderate, Loud. Drag it, click anywhere on the track,
  // click a step name under it, or use the arrow keys.
  function levelEditor(f) {
    const { row, id } = editRow(f);
    const keys = [null].concat(Object.keys(LEVELS[f.key]));
    const names = [NA].concat(keys.slice(1).map((k) => LEVELS[f.key][k]));
    const short = names.map((n) => (n === "At every seat" ? "Every seat" : n));   // step names under the track
    const last = keys.length - 1;
    const out = document.createElement("output");
    out.htmlFor = id;
    const input = document.createElement("input");
    Object.assign(input, { type: "range", id, min: 0, max: last, step: 1, value: 0 });
    const steps = document.createElement("div");
    steps.className = "fp-edit-steps";
    steps.style.setProperty("--n", keys.length);
    const stepBtns = short.map((name, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.tabIndex = -1;            // the slider itself is the keyboard control
      b.textContent = name;
      b.setAttribute("aria-hidden", "true");
      b.style.setProperty("--i", i);
      b.addEventListener("click", () => { input.value = i; commit(); input.focus(); });
      steps.appendChild(b);
      return b;
    });
    row.append(out, input, steps);

    function show(v) {
      const i = Math.max(0, keys.indexOf(v === undefined ? null : v));
      input.value = i;
      input.dataset.set = i > 0 ? "true" : "false";
      input.style.setProperty("--fill", (i / last) * 100 + "%");
      out.textContent = names[i];
      input.setAttribute("aria-valuetext", names[i]);
      stepBtns.forEach((b, j) => b.classList.toggle("is-on", j === i));
    }
    function commit() {
      const v = keys[Number(input.value)];
      show(v);
      setAmenity(f.key, v);
    }
    input.addEventListener("input", commit);
    return { row, show };
  }

  // N/A | Yes | No
  function yesNoEditor(f) {
    const { row, label } = editRow(f);
    const group = document.createElement("div");
    group.className = "fp-edit-pair";
    group.setAttribute("role", "group");
    group.setAttribute("aria-labelledby", label.id);
    const vals = [null, true, false];
    const buttons = vals.map((val) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = val === null ? NA : val ? "Yes" : "No";
      if (val === null) b.className = "is-na";
      b.addEventListener("click", () => { show(val); setAmenity(f.key, val); });
      group.appendChild(b);
      return b;
    });
    row.appendChild(group);
    function show(v) {
      const cur = v === true || v === false ? v : null;
      buttons.forEach((b, i) => b.setAttribute("aria-pressed", vals[i] === cur ? "true" : "false"));
    }
    return { row, show };
  }

  function inputEditor(f, type) {
    const { row, id } = editRow(f);
    const input = document.createElement("input");
    input.id = id;
    input.type = type;
    input.placeholder = NA;
    if (type === "number") Object.assign(input, { min: 0, max: 999, step: 1, inputMode: "numeric" });
    else input.maxLength = 60;
    row.appendChild(input);
    input.addEventListener("input", () => {
      if (type === "number") {
        const n = parseInt(input.value, 10);
        setAmenity(f.key, Number.isInteger(n) && n >= 0 && n <= 999 ? n : null);
      } else {
        setAmenity(f.key, input.value.trim() || null);
      }
    });
    const show = (v) => { input.value = v === undefined || v === null ? "" : v; };
    return { row, show };
  }

  function buildEditor() {
    const rows = $("fp-edit-rows");
    rows.replaceChildren();
    // sliders first (one row on a wide panel), then the seats and hours boxes
    const order = (f) => (EDIT_KIND[f.key] === "level" ? 0 : 1);
    AMENITY_FIELDS.slice().sort((a, b) => order(a) - order(b)).forEach((f) => {
      const kind = EDIT_KIND[f.key];
      const ed = kind === "level" ? levelEditor(f)
        : kind === "yesno" ? yesNoEditor(f)
        : inputEditor(f, kind === "number" ? "number" : "text");
      rows.appendChild(ed.row);
      editors.set(f.key, ed);
    });
    // reviews.js resets the form after posting or when a room opens; a reset
    // moves sliders back to the middle, so put this room's values back after it
    $("fp-review-form").addEventListener("reset", () => {
      setTimeout(() => { if (selected) loadEditor(selected); }, 0);
    });
    shared.saveAmenities = saveDraft;
    if (canSave) API.onAuth(() => { if (selected) updateFoot(selected); });
  }

  // the signed-in user's saved report for room `id`, or null
  function myReport(id) {
    const st = API.current();
    if (!st.user) return null;
    return (reports.get(id) || []).find((x) => x.user_id === st.user.id) || null;
  }

  // Save the open room's draft as the signed-in student's report. Resolves with
  // true when something was saved, false when there was nothing to save;
  // rejects with the error when saving failed (the draft is kept).
  function saveDraft() {
    if (!selected || !canSave) return Promise.resolve(false);
    const r = selected;
    const draft = drafts.get(r.id);
    if (!draft) return Promise.resolve(false);
    const mine = myReport(r.id);
    const data = Object.assign({}, mine ? mine.data : {});
    Object.keys(draft).forEach((k) => {
      if (draft[k] === null) delete data[k];
      else data[k] = draft[k];
    });
    return API.saveAmenityReport(want.building, r.id, data).then((row) => {
      const list = (reports.get(r.id) || []).filter((x) => x !== mine);
      if (row) list.push({ room: r.id, user_id: row.user_id, data: row.data || {}, updated_at: row.updated_at });
      if (list.length) reports.set(r.id, list);
      else reports.delete(r.id);
      drafts.delete(r.id);
      rebuildRoom(r.id);
      if (selected === r) { showAmenities(r); loadEditor(r); }
      if (activeFilters.size) applyFilters();
      return true;
    });
  }

  // hint above the amenity controls, for room r
  function updateFoot(r) {
    const status = $("fp-edit-status");
    if (drafts.has(r.id)) {
      status.textContent = canSave ? "Your changes save when you submit your review."
        : "Changes show on this page only: saving is not set up on this site.";
    } else {
      status.textContent = "Slide or click to set what you saw. Leave it on N/A if you are not sure.";
    }
  }

  function loadEditor(r) {
    const info = amenities[r.id] || {};
    editors.forEach((ed, key) => ed.show(info[key]));
    updateFoot(r);
  }

  /* ---------------- rooms with photos, in the room picker ---------------- */
  // Marks a picker tile with .has-photos (yellow bar) when the room has a
  // published photo (data/photos/<building>.json) or a student upload. A tile
  // with reviews gets .has-reviews (orange bar, js/reviews.js), which wins.
  function markPhotos() {
    const S = window.BeaverSite;
    const ids = rooms.filter((r) => r.li).map((r) => r.id);
    const published = S && S.roomPhotos
      ? Promise.all(ids.map((id) => S.roomPhotos(want.building, id).then((l) => (l.length ? id : null))))
        .then((found) => new Set(found.filter(Boolean)))
      : Promise.resolve(new Set());
    const uploads = API && API.photoRoomsFor
      ? API.photoRoomsFor(want.building).catch((err) => { console.warn("Could not load photo list: " + err.message); return new Set(); })
      : Promise.resolve(new Set());
    Promise.all([published, uploads]).then(([a, b]) => {
      rooms.forEach((r) => { if (r.li) r.li.classList.toggle("has-photos", a.has(r.id) || b.has(r.id)); });
    });
  }

  /* ---------------- photos strip in the details panel ---------------- */
  // Published photos of the room (data/photos/<building>.json, via BeaverSite.roomPhotos).
  // A click opens the photo full size in an overlay on this page (#fp-viewer);
  // the credit shows under each thumbnail. Student uploads stay on the room page.
  const PHOTOS_EMPTY = "No photos yet. Add one from the room profile.";
  let stripPhotos = [], viewIndex = 0;
  function fillPhotos(r) {
    const strip = $("fp-photos-strip");
    const empty = () => {
      const p = document.createElement("p");
      p.className = "fp-photos-empty";
      p.textContent = PHOTOS_EMPTY;
      strip.replaceChildren(p);
    };
    empty();
    stripPhotos = [];
    if (!window.BeaverSite || !window.BeaverSite.roomPhotos) return;
    window.BeaverSite.roomPhotos(want.building, r.id).then((list) => {
      if (selected !== r || !list.length) return;
      stripPhotos = list.map((ph) => Object.assign({}, ph, {
        alt: ph.alt || ph.caption || "Photo of " + (r.name || roomName(r)) }));
      strip.replaceChildren(...stripPhotos.map((ph, i) => {
        const fig = document.createElement("figure");
        fig.className = "fp-photo";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "fp-photo__open";
        btn.setAttribute("aria-label", "Open photo " + (i + 1) + " of " + stripPhotos.length + ": " + ph.alt);
        const img = document.createElement("img");
        img.src = ph.src;
        img.alt = "";
        img.loading = "lazy";
        img.decoding = "async";
        btn.appendChild(img);
        btn.addEventListener("click", () => openViewer(i));
        const cap = document.createElement("figcaption");
        cap.textContent = ph.credit ? "Photo: " + ph.credit : "";
        fig.append(btn, cap);
        return fig;
      }));
    });
  }

  const viewer = $("fp-viewer");
  function showViewerPhoto() {
    const ph = stripPhotos[viewIndex];
    if (!ph) return;
    $("fp-viewer-img").src = ph.src;
    $("fp-viewer-img").alt = ph.alt;
    $("fp-viewer-caption").textContent = ph.caption || ph.alt;
    const credit = $("fp-viewer-credit");
    credit.replaceChildren(ph.credit ? "Photo: " + ph.credit : "");
    if (ph.source) {
      const a = document.createElement("a");
      a.href = ph.source;
      a.target = "_blank";
      a.rel = "noopener";
      a.textContent = "source";
      credit.append(ph.credit ? " · " : "", a);
    }
    const many = stripPhotos.length > 1;
    $("fp-viewer-prev").hidden = !many;
    $("fp-viewer-next").hidden = !many;
  }
  function openViewer(i) {
    if (!viewer) return;
    viewIndex = i;
    showViewerPhoto();
    if (viewer.showModal) viewer.showModal(); else viewer.setAttribute("open", "");
  }
  function stepViewer(d) {
    if (stripPhotos.length < 2) return;
    viewIndex = (viewIndex + d + stripPhotos.length) % stripPhotos.length;
    showViewerPhoto();
  }
  if (viewer) {
    const close = () => (viewer.close ? viewer.close() : viewer.removeAttribute("open"));
    $("fp-viewer-close").addEventListener("click", close);
    $("fp-viewer-prev").addEventListener("click", () => stepViewer(-1));
    $("fp-viewer-next").addEventListener("click", () => stepViewer(1));
    // a click on the dark backdrop (the dialog itself, outside its content) closes it
    viewer.addEventListener("click", (e) => { if (e.target === viewer) close(); });
    viewer.addEventListener("keydown", (e) => {
      if (e.key === "ArrowLeft") { e.preventDefault(); stepViewer(-1); }
      if (e.key === "ArrowRight") { e.preventDefault(); stepViewer(1); }
    });
  }

  /* ---------------- sidebar room picker ---------------- */
  // Step 1 picks the hundred (6100s / 6200s / 6300s: every digit of the room
  // number but the last two, so 3-digit buildings give 300s and 1003 gives
  // 1000s). Step 2 lists that hundred's rooms by their last digits: 6313 shows
  // as "13", 6207A as "07A", 403B as "03B".
  const listButtons = new Map();
  const seriesButtons = new Map();
  let series = null;

  // Only the NAC, with 150+ rooms a floor, needs the hundreds step. Other
  // buildings list every room at once by its full number, with no group row.
  const byHundreds = () => want.building === "nac";
  // rooms without a number (MR1, cafe, pool) share one "Named" group
  const seriesOf = (r) => {
    if (!byHundreds()) return "all";
    const m = r.id.match(/^\d+/);
    if (!m) return "*";
    return m[0].length >= 3 ? m[0].slice(0, -2) : r.id.slice(0, 2);
  };
  const seriesName = (k) => (k === "all" ? "All rooms" : k === "*" ? "Named" : k + "00s");
  function shortName(r) {
    if (!byHundreds() || seriesOf(r) === "*") return r.label || r.id;
    // "6313" -> "13", "6207A" -> "07A", "6225-6265" -> "25-65", "403B" -> "03B"
    const m = r.id.match(/^(\d+?)(\d\d)-\d+?(\d\d)$/) ||
              r.id.match(/^(\d+?)(\d\d[A-Za-z]*(?:-[A-Za-z0-9]+)?)$/);
    if (!m) return r.id;
    return m[3] ? m[2] + "–" + m[3] : m[2];
  }

  function buildList() {
    const list = $("fp-list"), row = $("fp-series");
    list.replaceChildren();
    row.replaceChildren();
    const groups = new Map();
    rooms.filter((r) => r.clickable).sort((a, b) => natural(a.id, b.id)).forEach((r) => {
      const k = seriesOf(r);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(r);
    });

    row.hidden = !byHundreds();
    [...groups.keys()].sort(natural).forEach((k) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = seriesName(k);
      b.setAttribute("aria-pressed", "false");
      b.addEventListener("click", () => showSeries(k));
      row.appendChild(b);
      seriesButtons.set(k, b);
    });

    groups.forEach((rs) => rs.forEach((r) => {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = shortName(r);
      b.setAttribute("aria-label", fullName(r));
      if (r.name) b.title = r.name;
      if (r.cat) b.dataset.cat = r.cat;
      b.setAttribute("aria-current", "false");
      li.dataset.room = r.id;
      if (r.id.includes("-")) { b.className = "fp-range"; li.className = "is-wide"; }
      b.addEventListener("click", () => select(r, { zoom: true }));
      li.appendChild(b);
      list.appendChild(li);
      r.li = li;
      listButtons.set(r.id, b);
    }));

    showSeries([...groups.keys()].sort()[0]);
  }

  /* ---------------- amenity filters ---------------- */
  // Toggle buttons above the picker. With any on, rooms matching all of them
  // are highlighted on the map (the rest fade) and the list shows just those
  // rooms, by full number since they can come from different hundreds. A room
  // with no amenity info, or without the field a filter needs, never matches.
  const FILTERS = [
    { key: "quiet",     label: "Quiet",         test: (a) => a.noise === "silent" || a.noise === "quiet" },
    { key: "outlets",   label: "Outlets",       test: (a) => ["some", "many", "every-seat"].includes(a.outlets) },
    { key: "wifi",      label: "Good Wi-Fi",    test: (a) => a.wifi === "good" || a.wifi === "excellent" },
    { key: "group",     label: "6+ seats",      test: (a) => Number.isInteger(a.capacity) && a.capacity >= 6 },
  ];
  const activeFilters = new Set();

  function matchesFilters(r) {
    const a = amenities[r.id];
    return !!a && FILTERS.every((f) => !activeFilters.has(f.key) || f.test(a));
  }

  function buildFilters() {
    const row = $("fp-filters");
    row.replaceChildren();
    FILTERS.forEach((f) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = f.label;
      b.setAttribute("aria-pressed", "false");
      b.addEventListener("click", () => {
        if (activeFilters.has(f.key)) activeFilters.delete(f.key);
        else activeFilters.add(f.key);
        b.setAttribute("aria-pressed", activeFilters.has(f.key) ? "true" : "false");
        applyFilters();
      });
      row.appendChild(b);
    });
    $("fp-filter-clear").addEventListener("click", () => {
      activeFilters.clear();
      row.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", "false"));
      applyFilters();
      row.querySelector("button").focus();
    });
  }

  function applyFilters() {
    const on = activeFilters.size > 0;
    map.classList.toggle("is-filtering", on);
    $("fp-legend-match").hidden = !on;
    $("fp-filter-clear").hidden = !on;
    $("fp-series").hidden = on;

    let n = 0;
    rooms.forEach((r) => {
      if (!r.clickable) return;
      const m = on && matchesFilters(r);
      r.g.classList.toggle("is-match", m);
      if (r.text) r.text.classList.toggle("is-faded", on && !m);
      listButtons.get(r.id).textContent = on ? displayName(r) : shortName(r);
      if (on) r.li.hidden = !m;
      if (m) n++;
    });

    if (!on) { showSeries(series); return; }
    let text = n + (n === 1 ? " room matches" : " rooms match");
    if (!n) text += Object.keys(amenities).length
      ? ". Try turning a filter off."
      : ". No rooms have amenity info yet.";
    $("fp-count").textContent = text;
    $("fp-list").scrollTop = 0;
  }

  function showSeries(k) {
    if (!seriesButtons.has(k)) return;
    series = k;
    seriesButtons.forEach((b, key) => b.setAttribute("aria-pressed", key === k ? "true" : "false"));
    let n = 0;
    rooms.forEach((r) => {
      if (!r.li) return;
      r.li.hidden = seriesOf(r) !== k;
      if (!r.li.hidden) n++;
    });
    $("fp-count").textContent = (byHundreds() ? seriesName(k) + " · " : "") + n + (n === 1 ? " room" : " rooms");
    $("fp-list").scrollTop = 0;
  }

  /* ---------------- directions ---------------- */
  // "Get directions" (next to the room's name) switches to a map-only
  // directions mode: the room panel and the sidebar step aside, the floor's
  // stairs / elevators / escalators light up, and the visitor taps where they
  // are coming from (a marker, the space itself, or any other room; the card
  // also lists every start point as a button, closest first). js/route.js
  // finds the path; the card then shows the steps. Esc or the card's close
  // button brings the room panel back. Corner stairs marked "emergency" in the
  // data are never offered.
  const nav = { grid: null, banks: null, plan: null, start: null, active: false, pickFromMap: () => {} };
  const START_MARK = { elevator: "E", escalator: "Es", entrance: "In", stairs: "S" };
  let enterDirections = () => {};
  let exitDirections = () => {};

  function routeReady() {
    if (!window.BeaverRoute) return false;
    if (!nav.grid) {
      nav.grid = BeaverRoute.buildGrid(data, rooms);
      nav.banks = BeaverRoute.startBanks(data, rooms);
    }
    return true;
  }

  function clearRoute() {
    if (layers.top) layers.top.querySelectorAll(".fp-from-room").forEach((n) => n.remove());
    if (layers.route) layers.route.replaceChildren();
    if (layers.starts) layers.starts.replaceChildren();
    nav.plan = null; nav.start = null;
  }

  // markers stay the same size on screen at every zoom (called from render())
  // Start markers that would sit on top of each other at this zoom (two banks
  // side by side, seen from far out) are nudged apart on screen; the offset is
  // in screen pixels, so they settle back onto their spaces as you zoom in.
  const MARK_GAP = 34;
  function sizeRouteMarkers() {
    if (!layers.starts || !layers.starts.firstChild) return;
    const k = 1 / view.s;
    const marks = [];
    layers.starts.querySelectorAll("[data-at]").forEach((g) => {
      const [x, y] = g.getAttribute("data-at").split(" ").map(Number);
      marks.push({ g, x, y, sx: x * view.s, sy: y * view.s, dx: 0, dy: 0, fixed: !g.classList.contains("fp-start") });
    });
    for (let it = 0; it < 8; it++) {
      let moved = false;
      for (let i = 0; i < marks.length; i++) {
        for (let j = i + 1; j < marks.length; j++) {
          const a = marks[i], b = marks[j];
          if (a.fixed && b.fixed) continue;
          let vx = (b.sx + b.dx) - (a.sx + a.dx), vy = (b.sy + b.dy) - (a.sy + a.dy);
          let d = Math.hypot(vx, vy);
          if (d >= MARK_GAP) continue;
          if (d < 0.01) { vx = 1; vy = 0; d = 1; }
          const push = (MARK_GAP - d) / (a.fixed || b.fixed ? 1 : 2);
          const ux = vx / d, uy = vy / d;
          if (!a.fixed) { a.dx -= ux * push; a.dy -= uy * push; }
          if (!b.fixed) { b.dx += ux * push; b.dy += uy * push; }
          moved = true;
        }
      }
      if (!moved) break;
    }
    marks.forEach((m) => {
      const x = m.x + m.dx * k, y = m.y + m.dy * k;
      m.g.setAttribute("transform", "translate(" + x.toFixed(1) + " " + y.toFixed(1) + ") scale(" + k.toFixed(5) + ")");
    });
  }

  const at = (p) => p[0].toFixed(1) + " " + p[1].toFixed(1);

  // Start markers (pulsing while the visitor is choosing), the route line once
  // a start is picked, and the pin at the destination. Returns the route points.
  function drawRoute() {
    layers.route.replaceChildren();
    layers.starts.replaceChildren();
    layers.top.querySelectorAll(".fp-from-room").forEach((n) => n.remove());
    if (!nav.plan || !selected) return null;
    if (nav.start && nav.start.kind === "room") drawCopy(nav.start.members[0], "fp-from-room");
    const picking = !nav.start;
    nav.plan.banks.forEach((b) => {
      if (!b.reachable || b.kind === "room") return;
      const on = nav.start && b.id === nav.start.id;
      const g = el("g", { class: "fp-start k-" + b.kind + (on ? " is-on" : "") + (picking ? " is-picking" : ""),
        "data-bank": b.id, "data-at": at([b.x, b.y]), role: "button", tabindex: "0",
        "aria-label": "Start from " + b.label + (on ? " (current start)" : "") }, layers.starts);
      el("circle", { r: 19, class: "fp-start-hit" }, g);        // 38px touch target
      if (picking && !reduceMotion.matches) el("circle", { r: 14, class: "fp-start-pulse" }, g);
      el("circle", { r: on ? 15 : 14, class: "fp-start-dot" }, g);
      el("text", { y: 0.5 }, g).textContent = START_MARK[b.kind] || "S";
    });
    const pts = nav.start ? nav.plan.pathFrom(nav.start) : null;
    let end = selected.labelAt;
    if (pts) {
      // the line stops where the room meets the hallway (the sign shows no doors,
      // so a line into the room centre would cut through its wall); a room start
      // likewise begins at its door, not its middle
      let drawn = pts.length > 2 ? pts.slice(0, -1) : pts;
      if (nav.start.kind === "room" && drawn.length > 2) drawn = drawn.slice(1);
      const d = "M" + drawn.map(at).join(" L");
      el("path", { d, class: "fp-route-casing" }, layers.route);
      el("path", { d, class: "fp-route-line" }, layers.route);
      end = drawn[drawn.length - 1];
      if (nav.start.kind === "room") {
        const from = el("g", { class: "fp-route-from", "data-at": at(drawn[0]) }, layers.starts);
        el("circle", { r: 7 }, from);
      }
    }
    const pin = el("g", { class: "fp-route-end", "data-at": at(end) }, layers.starts);
    el("path", { d: "M0 0 C-4 -9 -11 -13 -11 -21 A11 11 0 1 1 11 -21 C11 -13 4 -9 0 0 Z" }, pin);
    el("circle", { cx: 0, cy: -21, r: 4.2 }, pin);
    sizeRouteMarkers();
    return pts;
  }

  // zoom so the given map points fit, leaving room for the card over the map
  // (top-left on wide screens, along the bottom on phones)
  function fitPoints(pts, pad, cap) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    pts.forEach(([x, y]) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); });
    const card = $("fp-dir").getBoundingClientRect();
    const phone = narrow.matches;
    const freeW = phone ? viewW : Math.max(viewW - card.width - 24, viewW * 0.45);
    const freeH = phone ? Math.max(viewH - card.height - 16, viewH * 0.35) : viewH;
    const w = Math.max(x1 - x0, 120), h = Math.max(y1 - y0, 120);
    const s = clamp(Math.min(freeW / (w * pad), freeH / (h * pad), cap || Infinity), minScale, maxScale);
    // aim the middle of the points at the middle of the area the card leaves free
    const offX = phone ? 0 : (viewW - freeW) / 2;
    const offY = phone ? -(viewH - freeH) / 2 : 0;
    animateTo({ cx: (x0 + x1) / 2 - offX / s, cy: (y0 + y1) / 2 - offY / s, s });
  }

  // a room used as a starting point, shaped like a start bank for js/route.js
  function roomStart(r) {
    return { kind: "room", members: [r], x: r.labelAt[0], y: r.labelAt[1],
      id: "room-" + r.id, name: roomName(r), near: "", label: fullName(r) };
  }

  function setupDirections() {
    const card = $("fp-dir");
    const openBtn = $("fp-dir-btn");
    const pickBox = $("fp-dir-pick");
    const routeBox = $("fp-dir-route");
    const startsList = $("fp-dir-starts");
    const stepsWrap = $("fp-dir-steps-wrap");
    const stepsList = $("fp-dir-steps");

    // the plan without any room start (a room start is added only while used)
    function basePlan() {
      if (!nav.plan || nav.plan.banks.some((x) => x.kind === "room")) {
        nav.plan = BeaverRoute.planTo(nav.grid, selected, nav.banks);
      }
    }

    function fillStarts() {
      startsList.replaceChildren();
      const ok = nav.plan.banks.filter((b) => b.reachable && b.kind !== "room").sort((a, b) => a.cost - b.cost);
      ok.forEach((b, i) => {
        const li = document.createElement("li");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "fp-dir-start k-" + b.kind;
        btn.dataset.bank = b.id;
        const sw = document.createElement("i");
        sw.className = "fp-dir-sw";
        sw.textContent = START_MARK[b.kind] || "S";
        sw.setAttribute("aria-hidden", "true");
        const label = document.createElement("span");
        label.textContent = b.label;
        btn.append(sw, label);
        if (i === 0) {
          const tag = document.createElement("small");
          tag.textContent = "closest";
          btn.appendChild(tag);
        }
        li.appendChild(btn);
        startsList.appendChild(li);
      });
      if (!ok.length) {
        const li = document.createElement("li");
        li.className = "fp-dir-none";
        li.textContent = "No stairs or elevators connect to this room on the floor plan. Tap a room to start from it.";
        startsList.appendChild(li);
      }
    }

    function showPick() {
      basePlan();
      nav.start = null;
      map.classList.add("is-picking");
      pickBox.hidden = false;
      routeBox.hidden = true;
      fillStarts();
      drawRoute();
      // zoom out to the whole floor so every start point is in view
      fitPoints([[bounds.x0, bounds.y0], [bounds.x1, bounds.y1]], 1.04);
    }

    function showRoute() {
      map.classList.remove("is-picking");
      pickBox.hidden = true;
      routeBox.hidden = false;
      const pts = drawRoute();
      const name = fullName(selected);
      let steps;
      if (!pts) steps = ["No hallway route was found from " + nav.start.label + " to " + name + " on this floor plan."];
      else {
        steps = BeaverRoute.steps(pts, nav.start, name, data.floor, data.floor);
        if (nav.start.kind === "room") steps[0] = "Leave " + nav.start.label + " into the hallway.";
      }
      $("fp-dir-from").textContent = "From " + (nav.start.kind === "room" ? nav.start.label
        : "the " + nav.start.label.charAt(0).toLowerCase() + nav.start.label.slice(1));
      stepsList.replaceChildren(...steps.map((t) => {
        const li = document.createElement("li");
        li.textContent = t;
        return li;
      }));
      $("fp-dir-steps-sum").textContent = steps.length + (steps.length === 1 ? " step" : " steps");
      stepsWrap.open = !narrow.matches;     // phones: keep the card short, steps one tap away
      // fit the line and the room, but don't dive in on a short route
      const rb = selected.bbox;
      const cap = Math.max(fitScale * 3, (isFinite(selected.labelScale) ? selected.labelScale : 0) * 1.1);
      if (pts) fitPoints(pts.concat([[rb.x0, rb.y0], [rb.x1, rb.y1]]), 1.3, cap);
    }

    function pickBank(id) {
      if (!nav.active) return;
      basePlan();
      const b = nav.plan.banks.find((x) => x.id === id && x.reachable);
      if (!b) return;
      nav.start = b;
      showRoute();
    }

    function pickRoom(r) {
      if (!nav.active || !r || r === selected) return;
      const rs = roomStart(r);
      nav.plan = BeaverRoute.planTo(nav.grid, selected, nav.banks.concat([rs]));
      nav.start = nav.plan.banks.find((x) => x.id === rs.id);
      showRoute();
    }

    // taps on the plan while in directions mode (the click handler in bindEvents sends them here)
    nav.pickFromMap = (target) => {
      const g = target.closest && target.closest("[data-room]");
      if (!g) return;
      const r = byId.get(g.getAttribute("data-room"));
      if (!r) return;
      if (r.clickable) { pickRoom(r); return; }
      basePlan();
      const b = nav.plan.banks.find((x) => x.reachable && x.members.some((m) => m.id === r.id));
      if (b) pickBank(b.id);
    };

    openBtn.addEventListener("click", () => enterDirections());
    $("fp-dir-close").addEventListener("click", () => exitDirections(true));
    $("fp-dir-change").addEventListener("click", () => {
      showPick();
      const first = startsList.querySelector("button");
      if (first) first.focus({ preventScroll: true });
    });
    startsList.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-bank]");
      if (btn) pickBank(btn.dataset.bank);
    });

    // start markers on the map: click / Enter picks that start
    layers.starts.addEventListener("click", (e) => {
      const g = e.target.closest(".fp-start");
      if (g) { e.stopPropagation(); pickBank(g.getAttribute("data-bank")); }
    });
    layers.starts.addEventListener("keydown", (e) => {
      const g = e.target.closest(".fp-start");
      if (g && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); e.stopPropagation(); pickBank(g.getAttribute("data-bank")); }
    });

    enterDirections = function () {
      if (!selected || !routeReady()) return;
      nav.active = true;
      nav.plan = null;
      $("fp-dir-title").textContent = fullName(selected);
      document.body.classList.add("is-directing");
      card.hidden = false;
      showDetails(false);     // also re-measures the map, now that the sidebar is gone too
      onResize();
      showPick();
      $("fp-dir-title").focus({ preventScroll: true });
    };
    exitDirections = function (restore) {
      if (!nav.active) return;
      nav.active = false;
      document.body.classList.remove("is-directing");
      map.classList.remove("is-picking");
      card.hidden = true;
      clearRoute();
      if (restore && selected) {
        showDetails(true);
        onResize();
        zoomToRoom(selected, false);
        openBtn.focus({ preventScroll: true });
      } else onResize();
    };
  }


  /* ---------------- events ---------------- */
  function bindEvents() {
    $("fp-zoom-in").addEventListener("click", () => animateZoomAt({ x: viewW / 2, y: viewH / 2 }, 1.6));
    $("fp-zoom-out").addEventListener("click", () => animateZoomAt({ x: viewW / 2, y: viewH / 2 }, 1 / 1.6));
    $("fp-zoom-reset").addEventListener("click", () => animateTo(fitView()));
    $("fp-details-close").addEventListener("click", () => {
      const r = selected;
      clearSelection();
      if (r) r.g.focus({ preventScroll: true });
    });

    // --- pointer: drag to pan, two fingers to pinch / pan ---
    const pointers = new Map();
    let gesture = null, moved = false, downAt = null, swallowClick = false;
    const isControl = (t) => t.closest && t.closest(".fp-zoom, .fp-legend");

    function startGesture() {
      const pts = [...pointers.values()];
      if (pts.length === 1) {
        gesture = { type: "pan", m: toMap(pts[0]) };
      } else if (pts.length >= 2) {
        const [a, b] = pts;
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        gesture = { type: "pinch", m: toMap(mid), s: view.s, d: Math.hypot(a.x - b.x, a.y - b.y) || 1 };
      } else gesture = null;
    }

    map.addEventListener("pointerdown", (e) => {
      if (isControl(e.target)) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      stopAnim();
      pointers.set(e.pointerId, screenPoint(e));
      if (pointers.size === 1) { moved = false; downAt = screenPoint(e); }
      else moved = true;            // a second finger is always a gesture
      startGesture();
    });

    map.addEventListener("pointermove", (e) => {
      if (!pointers.has(e.pointerId)) return;
      const p = screenPoint(e);
      pointers.set(e.pointerId, p);
      if (!moved) {
        if (Math.hypot(p.x - downAt.x, p.y - downAt.y) < 5) return;   // still a click
        moved = true;
      }
      // keep receiving moves if the pointer leaves the map mid-drag
      try { if (!map.hasPointerCapture(e.pointerId)) map.setPointerCapture(e.pointerId); } catch (_) { /* pointer already gone */ }
      map.classList.add("is-dragging");
      if (gesture.type === "pan") {
        setView(viewKeeping(gesture.m, p, view.s));
      } else {
        const [a, b] = [...pointers.values()];
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const s = clamp(gesture.s * Math.hypot(a.x - b.x, a.y - b.y) / gesture.d, minScale, maxScale);
        setView(viewKeeping(gesture.m, mid, s));
      }
    });

    function endPointer(e) {
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      if (moved) swallowClick = true;
      if (pointers.size) startGesture();     // pinch -> pan with the finger that is left
      else { gesture = null; map.classList.remove("is-dragging"); }
    }
    map.addEventListener("pointerup", endPointer);
    map.addEventListener("pointercancel", endPointer);

    svg.addEventListener("click", (e) => {
      if (swallowClick) { swallowClick = false; return; }
      if (e.target.closest(".fp-start, .fp-route-end")) return;   // handled by the directions code
      if (nav.active) { nav.pickFromMap(e.target); return; }      // directions mode: a tap picks the start
      const g = e.target.closest(".fp-room");
      if (g) select(byId.get(g.getAttribute("data-room")), { zoom: true });
      else clearSelection();
    });
    // a drag that ends outside the svg would leave the flag set
    map.addEventListener("pointerdown", () => { swallowClick = false; }, true);

    map.addEventListener("dblclick", (e) => {
      if (isControl(e.target)) return;
      e.preventDefault();
      animateZoomAt(screenPoint(e), 2);
    });

    map.addEventListener("wheel", (e) => {
      if (isControl(e.target)) return;
      e.preventDefault();
      stopAnim();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewH : 1;
      // trackpad pinch arrives as ctrl+wheel with small deltas
      const k = e.ctrlKey ? 0.01 : CONFIG.wheelSpeed;
      zoomAt(screenPoint(e), Math.exp(-e.deltaY * unit * k));
    }, { passive: false });

    // --- keyboard ---
    // (listeners live on the HTML container: in Chromium an SVG <g> with focus
    //  listeners becomes a tab stop itself)
    map.addEventListener("keydown", (e) => {
      const g = e.target.closest && e.target.closest(".fp-room");
      if (!g) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (nav.active) { nav.pickFromMap(g); return; }
        select(byId.get(g.getAttribute("data-room")), { zoom: true });
      }
    });
    map.addEventListener("keydown", (e) => {
      if (e.target.closest(".fp-zoom")) return;
      const c = { x: viewW / 2, y: viewH / 2 };
      const step = 80 / view.s;
      const keys = {
        "+": () => animateZoomAt(c, 1.6), "=": () => animateZoomAt(c, 1.6),
        "-": () => animateZoomAt(c, 1 / 1.6), "0": () => animateTo(fitView()),
        ArrowLeft: () => setView({ s: view.s, cx: view.cx - step, cy: view.cy }),
        ArrowRight: () => setView({ s: view.s, cx: view.cx + step, cy: view.cy }),
        ArrowUp: () => setView({ s: view.s, cx: view.cx, cy: view.cy - step }),
        ArrowDown: () => setView({ s: view.s, cx: view.cx, cy: view.cy + step }),
      };
      if (keys[e.key]) { e.preventDefault(); stopAnim(); keys[e.key](); }
    });
    // Escape closes the room, but not while typing in a form field (review, hours)
    // (in directions mode it leaves directions and brings the room back)
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !selected) return;
      if (e.target.closest && e.target.closest("input, textarea, select")) return;
      if (nav.active) { exitDirections(true); return; }
      clearSelection();
    });

    // keyboard focus ring (drawn on top) + keep the focused room on screen
    map.addEventListener("focusin", (e) => {
      const g = e.target.closest && e.target.closest(".fp-room");
      if (!g) return;
      layers.top.querySelectorAll(".fp-focus").forEach((n) => n.remove());
      if (!g.matches(":focus-visible")) return;
      const r = byId.get(g.getAttribute("data-room"));
      drawCopy(r, "fp-focus");
      const b = r.bbox, hw = viewW / 2 / view.s, hh = viewH / 2 / view.s;
      const out = b.x0 < view.cx - hw || b.x1 > view.cx + hw || b.y0 < view.cy - hh || b.y1 > view.cy + hh;
      if (out) animateTo({ cx: b.cx, cy: b.cy, s: Math.max(view.s, Math.min(r.labelScale * 1.1, maxScale)) });
    });
    map.addEventListener("focusout", () => {
      layers.top.querySelectorAll(".fp-focus").forEach((n) => n.remove());
    });
  }
})();
