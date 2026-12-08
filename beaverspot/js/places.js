/* ==========================================================
   Places and search (every page loads this right after js/site.js).
   - data/places.json: named places (offices, services, libraries, food...)
   - the search box in the site header, and a big one on the home page
     (<div data-search="hero">); search.html shows every result
   - the "about this place" block on the floor page's room details and on
     room.html (renderPlaceInfo)
   Everything from places.json goes in with textContent, never innerHTML.
   Adds to window.BeaverSite: loadPlaces, searchIndex, search, placesForRoom,
   renderPlaceInfo, CATEGORIES.
   ========================================================== */
(function () {
  "use strict";
  const S = window.BeaverSite;
  const h = S.h;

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
    restroom: "Restrooms",
    room: "Room",
  };
  const RANK = { high: 3, medium: 2, low: 1 };

  /* ---------------- data ---------------- */
  let placesPromise = null;
  function loadPlaces() {
    if (!placesPromise) {
      placesPromise = S.fetchJson("data/places.json").catch((err) => {
        console.warn("Could not load places: " + err.message);
        return { places: [], buildings: {} };
      });
    }
    return placesPromise;
  }

  const up = (s) => String(s || "").toUpperCase();
  // "1205B" on floor 1 -> "1/205B", the way CCNY writes NAC rooms
  function prettyRoom(p) {
    if (!p.room) return "";
    if (p.building === "nac" && p.floor && p.room.startsWith(p.floor) && /^\d/.test(p.room)) {
      return p.floor + "/" + p.room.slice(p.floor.length);
    }
    return p.room;
  }
  const isRoomNumber = (s) => /^[A-Z]*-?\d/.test(up(s));
  const roomMatches = (r, q) => up(r.id) === up(q) || r.aliases.some((a) => up(a) === up(q));

  // places in one map room: [{ place, direct }] (direct = the room itself, not "alsoRooms"),
  // the one that labels the map first
  function placesForRoom(doc, room) {
    const out = [];
    doc.places.forEach((p, i) => {
      if (p.building !== room.building.id || String(p.floor) !== String(room.floor.floor)) return;
      const direct = p.room && roomMatches(room, p.room);
      const also = (p.alsoRooms || []).some((x) => roomMatches(room, x));
      if (direct || also) out.push({ place: p, direct: !!direct, i });
    });
    const score = (x) => [x.place.primary ? 1 : 0, x.direct ? 1 : 0, RANK[x.place.confidence] || 1];
    out.sort((a, b) => {
      const sa = score(a), sb = score(b);
      for (let k = 0; k < 3; k++) if (sa[k] !== sb[k]) return sb[k] - sa[k];
      return a.i - b.i;
    });
    return out;
  }

  /* ---------------- search index ---------------- */
  const STOP = new Set(["the", "of", "a", "an", "in", "at", "for", "to", "and", "room", "rooms", "nac"]);
  function norm(s) {
    return String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
      .replace(/&/g, " and ").replace(/theatre/g, "theater").replace(/[’']/g, "")
      .replace(/[^a-z0-9]+/g, " ").trim();
  }
  const words = (s) => norm(s).split(" ").filter(Boolean);
  const compact = (s) => norm(s).replace(/ /g, "");

  let indexPromise = null;
  function searchIndex() {
    if (!indexPromise) {
      indexPromise = Promise.all([loadPlaces(), S.loadSite(), S.loadRooms().catch(() => [])])
        .then(([doc, site, rooms]) => buildIndex(doc, site, rooms));
    }
    return indexPromise;
  }

  function buildIndex(doc, site, rooms) {
    const entries = [];
    const bName = (id) => {
      const b = site.buildings.find((x) => x.id === id);
      if (b) return b.id === "nac" ? "NAC" : (doc.buildings && doc.buildings[id]) || b.name;
      return (doc.buildings && doc.buildings[id]) || id;
    };
    const liveFloor = (bid, fl) => {
      const b = site.buildings.find((x) => x.id === bid && x.status === "live");
      return b && (b.floors || []).find((f) => f.status === "live" && f.floor === String(fl));
    };
    const covered = new Set();   // map rooms that a place already stands for

    doc.places.forEach((p) => {
      const floor = p.floor != null ? liveFloor(p.building, p.floor) : null;
      let mapRoom = null;
      if (floor && p.room) {
        mapRoom = rooms.find((r) => r.building.id === p.building && r.floor.floor === floor.floor && roomMatches(r, p.room)) || null;
      }
      if (mapRoom) covered.add(mapRoom.building.id + "|" + mapRoom.floor.floor + "|" + mapRoom.id);
      const where = [bName(p.building)];
      if (p.floor != null) where.push("Floor " + p.floor);
      let note = "", href = null;
      if (p.room) where.push((isRoomNumber(p.room) ? "Room " : "") + prettyRoom(p));
      if (floor) {
        if (mapRoom) href = S.link(floor.page + "&room=" + encodeURIComponent(p.room));
        else {
          href = S.link(floor.page + "&place=" + encodeURIComponent(p.id));
          if (p.room) note = "Not on our map yet";
          else if (p.alsoRooms && p.alsoRooms.length) note = "Shaded on the floor map";
          else note = "Exact spot not mapped";
        }
      } else if (p.building !== "nac" || p.floor == null) {
        note = "Not mapped yet";
      }
      entries.push({
        kind: "place", id: p.id, place: p, bid: p.building, title: p.name, cat: p.category in CATEGORIES ? p.category : "other",
        where: where.join(" · "), note, href, mapRoom,
        conf: RANK[p.confidence] || 1,
        keys: [p.room, ...(p.alsoRooms || [])].filter(Boolean).map(compact),
        f: {
          name: words(p.name),
          kw: (p.keywords || []).flatMap(words),
          phrases: (p.keywords || []).map(norm),
          cat: words(CATEGORIES[p.category] || ""),
          where: words(where.join(" ") + " " + (doc.buildings && doc.buildings[p.building] || "") + " " + p.building),
          desc: words(p.description || ""),
        },
      });
    });

    // every map room, for room-number searches ("6313", "6/313")
    rooms.forEach((r) => {
      if (covered.has(r.building.id + "|" + r.floor.floor + "|" + r.id)) return;
      const label = (r.id.includes("-") ? "Rooms " + r.id.replace(/^(\d+)-(\d+)$/, "$1–$2") : "Room " + r.id);
      entries.push({
        kind: "room", id: r.building.id + "-" + r.id, bid: r.building.id, title: r.name || label, cat: r.category || "room",
        where: (r.building.short || r.building.name) + " · Floor " + r.floor.floor + (r.name ? " · " + label : ""),
        href: r.href, conf: 2, keys: [r.id, ...r.aliases].map(compact), roomOnly: !r.name,
        f: { name: words(r.name), kw: [], phrases: [], cat: [], where: [], desc: [] },
      });
    });

    // restrooms, one entry per mapped floor
    const jobs = [];
    site.buildings.filter((b) => b.status === "live").forEach((b) => {
      (b.floors || []).filter((f) => f.status === "live" && f.data).forEach((f) => {
        jobs.push(S.fetchJson(f.data).then((d) => {
          const n = (d.rooms || []).filter((x) => x.type === "restroom").length;
          if (!n) return;
          entries.push({
            kind: "restroom", id: "restrooms-" + b.id + "-" + f.floor, bid: b.id, title: "Restrooms, floor " + f.floor,
            cat: "restroom", where: b.short + " · Floor " + f.floor + " · " + n + " on the map (teal)",
            href: S.link(f.page), conf: 2, keys: [], floorNum: parseFloat(f.floor),
            f: { name: words("restrooms"), kw: words("bathroom bathrooms toilet toilets washroom mens womens"), phrases: [], cat: [], where: words(b.short + " floor " + f.floor), desc: [] },
          });
        }).catch(() => {}));
      });
    });
    return Promise.all(jobs).then(() => ({ entries, doc }));
  }

  // match one query word against one list of words: 1 exact, 0.8 prefix, 0.5 inside
  function wordScore(t, list) {
    let best = 0;
    for (const w of list) {
      if (w === t) return 1;
      if (w.startsWith(t)) best = Math.max(best, t.length >= 2 ? 0.8 : 0.4);
      else if (t.length >= 4 && w.includes(t)) best = Math.max(best, 0.5);
    }
    return best;
  }

  function search(index, query, opts) {
    opts = opts || {};
    const qn = norm(query);
    const qc = qn.replace(/ /g, "").replace(/^nac/, "");
    let hits = [];
    if (!qn) {
      hits = index.entries.filter((e) => e.kind !== "room").map((e) => ({ e, s: e.conf }));
    } else if (/^\d{1,4}[a-z]{0,2}$/.test(qc) || /^[a-z]{1,2}\d{1,4}[a-z]?$/.test(qc)) {
      // room number: exact beats prefix; plain rooms only here
      index.entries.forEach((e) => {
        let s = 0;
        for (const k of e.keys) {
          if (k === qc) s = Math.max(s, 100);
          else if (k.startsWith(qc)) s = Math.max(s, 60 - (k.length - qc.length));
        }
        if (s) hits.push({ e, s: s + (e.kind === "place" ? 5 : 0) + e.conf });
      });
    } else {
      const toks = qn.split(" ").filter((t) => !STOP.has(t));
      if (!toks.length) return [];
      index.entries.forEach((e) => {
        if (e.kind === "room" && e.roomOnly) return;
        let total = 0;
        for (const t0 of toks) {
          const variants = [t0];
          if (t0.length > 3 && t0.endsWith("s")) variants.push(t0.slice(0, -1));
          // best field counts fully; matches in other fields add a little
          let best = 0;
          for (const t of variants) {
            const s = [10 * wordScore(t, e.f.name), 6 * wordScore(t, e.f.kw), 5 * wordScore(t, e.f.cat),
              3 * wordScore(t, e.f.where), 1 * wordScore(t, e.f.desc), e.keys.includes(t) ? 8 : 0];
            const top = Math.max(...s);
            best = Math.max(best, top ? top + 0.25 * (s.reduce((a, b) => a + b, 0) - top) : 0);
          }
          if (!best) return;
          total += best;
        }
        const name = norm(e.title);
        if (name === qn) total += 12;
        else if (name.startsWith(qn)) total += 3;
        if (e.f.phrases.includes(qn)) total += 6;
        // places on a mapped floor rank above ones elsewhere on campus
        hits.push({ e, s: total + e.conf + (e.kind === "place" ? 1 : 0) + (e.href ? 2 : 0) });
      });
    }
    if (opts.building) hits = hits.filter((x) => x.e.bid === opts.building);
    if (opts.type) {
      hits = hits.filter((x) => x.e.cat === opts.type || (opts.type === "study" && x.e.cat === "library") ||
        (opts.type === "restroom" && x.e.f.kw.includes("restroom")));
    }
    hits.sort((a, b) => b.s - a.s || (a.e.floorNum || 0) - (b.e.floorNum || 0) ||
      a.e.title.localeCompare(b.e.title, undefined, { numeric: true }));
    return hits.map((x) => x.e);
  }

  /* ---------------- little category icons ---------------- */
  const ICON = {
    library: "M5 4h4v16H5zM10 4h4v16h-4zM15.5 5l3.5-1 2.5 15-3.5 1z",
    study: "M4 10h16M6 10v9M18 10v9M8 10V6h8v4",
    lab: "M3 5h18v11H3zM8 20h8M12 16v4",
    theater: "M4 5h16v6a8 8 0 0 1-16 0zM9 9h.01M15 9h.01M9 13c1.5 1.5 4.5 1.5 6 0",
    dining: "M5 8h11v5a5 5 0 0 1-10 0zM16 9h2a2 2 0 0 1 0 4h-2M8 3v2M11 3v2",
    service: "M12 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM4 21c1-4 4-6 8-6s7 2 8 6",
    office: "M3 8h18v12H3zM9 8V5h6v3M3 13h18",
    lounge: "M4 12V9a2 2 0 0 1 4 0v3h8V9a2 2 0 0 1 4 0v3M3 12h18v5H3zM5 17v2M19 17v2",
    athletics: "M3 17c2 1.5 4 1.5 6 0s4-1.5 6 0 4 1.5 6 0M3 13c2 1.5 4 1.5 6 0s4-1.5 6 0 4 1.5 6 0M14 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4",
    other: "M12 21s-7-6-7-11a7 7 0 0 1 14 0c0 5-7 11-7 11zM12 8a2 2 0 1 0 0 4 2 2 0 0 0 0-4",
    restroom: "M7 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM17 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM5 10h4v10H5zM15 10h4l1 6h-6z",
    room: "M6 3h12v18H6zM14 12h.01M4 21h16",
  };
  function icon(cat) {
    const span = h("span", { class: "cat-icon cat-" + (ICON[cat] ? cat : "other"), "aria-hidden": "true" });
    span.innerHTML = '<svg viewBox="0 0 24 24"><path d="' + (ICON[cat] || ICON.other) + '"/></svg>';
    return span;
  }

  // text with the query words wrapped in <mark>
  function highlight(text, query) {
    const toks = norm(query).split(" ").filter((t) => t.length > 1 && !STOP.has(t));
    const frag = document.createDocumentFragment();
    if (!toks.length) { frag.append(text); return frag; }
    const re = new RegExp("\\b(" + toks.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")", "ig");
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) frag.append(text.slice(last, m.index));
      frag.append(h("mark", { text: m[0] }));
      last = m.index + m[0].length;
      if (!m[0].length) re.lastIndex++;
    }
    frag.append(text.slice(last));
    return frag;
  }

  // when the title doesn't show why a result matched, the keyword that did ("registrar" for One Stop)
  function matchedKeyword(e, query) {
    if (!e.f || !e.f.phrases.length) return "";
    const toks = norm(query).split(" ").filter((t) => t.length > 1 && !STOP.has(t));
    const tw = words(e.title);
    if (!toks.length || toks.some((t) => tw.some((w) => w.startsWith(t)))) return "";
    return e.f.phrases.find((ph) => toks.every((t) => ph.split(" ").some((w) => w.startsWith(t)))) || "";
  }

  const resultsHref = (q, id) => "search.html?q=" + encodeURIComponent(q) + (id ? "#p-" + id : "");

  /* ---------------- the search box (header and home page) ---------------- */
  let uid = 0;
  function mountSearch(host, opts) {
    const n = ++uid;
    const big = opts.big;
    const listId = "srch-list-" + n;
    const input = h("input", {
      type: "search", class: "srch__input", id: "srch-input-" + n, name: "q", autocomplete: "off", spellcheck: "false",
      placeholder: big ? "Search rooms, offices, food, the library…" : "Search rooms & places",
      role: "combobox", "aria-expanded": "false", "aria-controls": listId, "aria-autocomplete": "list",
    });
    const label = h("label", { class: "visually-hidden", for: input.id, text: "Search rooms and places" });
    const list = h("ul", { class: "srch__list", id: listId, role: "listbox", "aria-label": "Search results", hidden: "" });
    const status = h("p", { class: "visually-hidden", role: "status", "aria-live": "polite" });
    const glass = h("span", { class: "srch__glass", "aria-hidden": "true", html: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>' });
    const form = h("form", { class: "srch" + (big ? " srch--big" : ""), role: "search", action: "search.html" }, [label, glass, input, list, status]);
    let toggle = null;
    if (opts.collapsible) {
      // phones: a magnifier button opens the field over the header row
      toggle = h("button", { type: "button", class: "site-search__toggle", "aria-label": "Search", "aria-expanded": "false",
        html: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>' });
      const close = h("button", { type: "button", class: "srch__close", "aria-label": "Close search", text: "×" });
      form.append(close);
      toggle.addEventListener("click", () => {
        host.classList.add("is-open");
        toggle.setAttribute("aria-expanded", "true");
        input.focus();
      });
      close.addEventListener("click", () => collapse(true));
      host.append(toggle);
    }
    host.append(form);

    let results = [], active = -1, index = null, timer = 0;
    function collapse(refocus) {
      closeList();
      if (!toggle) return;
      host.classList.remove("is-open");
      toggle.setAttribute("aria-expanded", "false");
      if (refocus) toggle.focus();
    }
    function closeList() {
      list.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
      active = -1;
    }
    function setActive(i) {
      const opts2 = list.querySelectorAll('[role="option"]');
      opts2.forEach((o, k) => o.setAttribute("aria-selected", k === i ? "true" : "false"));
      active = i;
      if (i >= 0 && opts2[i]) {
        input.setAttribute("aria-activedescendant", opts2[i].id);
        opts2[i].scrollIntoView({ block: "nearest" });
      } else input.removeAttribute("aria-activedescendant");
    }
    function go(i) {
      const q = input.value.trim();
      if (i < 0 || i >= results.length) { if (q) location.href = resultsHref(q); return; }
      const e = results[i];
      location.href = e.isAll ? resultsHref(q) : (e.href || resultsHref(e.title, e.id));
    }
    function render() {
      const q = input.value.trim();
      if (!q || !index) { closeList(); status.textContent = ""; return; }
      const all = search(index, q);
      const LIMIT = 7;
      results = all.slice(0, LIMIT);
      if (all.length > LIMIT) results.push({ isAll: true, count: all.length });
      list.replaceChildren(...(results.length ? results.map((e, i) => option(e, i, q)) :
        [h("li", { class: "srch__empty", text: "Nothing found for “" + q + "”. Try a room number like 6/313, or words like library, food, career." })]));
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
      status.textContent = all.length ? all.length + (all.length === 1 ? " result" : " results") : "No results";
      setActive(results.length && !results[0].isAll ? 0 : -1);
    }
    function option(e, i, q) {
      const li = h("li", { id: listId + "-" + i, role: "option", "aria-selected": "false", class: "srch__opt" + (e.isAll ? " srch__opt--all" : "") });
      if (e.isAll) {
        li.append(h("span", { text: "See all " + e.count + " results for “" + q + "”" }), h("span", { "aria-hidden": "true", text: "→" }));
      } else {
        const title = h("span", { class: "srch__title" }, [highlight(e.title, q)]);
        const sub = h("span", { class: "srch__sub", text: e.where });
        if (e.note) sub.append(h("span", { class: "srch__note", text: " · " + e.note }));
        const kw = matchedKeyword(e, q);
        if (kw) title.append(" ", h("span", { class: "srch__kw" }, [highlight(kw, q)]));
        li.append(icon(e.cat), h("span", { class: "srch__text" }, [title, sub]));
      }
      li.addEventListener("mousedown", (ev) => ev.preventDefault());   // keep focus in the field
      li.addEventListener("click", () => go(i));
      li.addEventListener("mousemove", () => { if (active !== i) setActive(i); });
      return li;
    }

    input.addEventListener("focus", () => {
      if (!index) searchIndex().then((ix) => { index = ix; if (document.activeElement === input) render(); });
      else if (input.value.trim()) render();
    }, { once: false });
    input.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (index) render();
        else searchIndex().then((ix) => { index = ix; render(); });
      }, 60);
    });
    input.addEventListener("keydown", (ev) => {
      const n2 = results.length;
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        if (list.hidden) render(); else if (n2) setActive((active + 1) % n2);
      } else if (ev.key === "ArrowUp") {
        ev.preventDefault();
        if (n2) setActive(active <= 0 ? n2 - 1 : active - 1);
      } else if (ev.key === "Enter") {
        ev.preventDefault();
        go(list.hidden ? -1 : active);
      } else if (ev.key === "Escape") {
        if (!list.hidden) { ev.preventDefault(); closeList(); }
        else if (toggle && host.classList.contains("is-open")) { ev.preventDefault(); collapse(true); }
      }
    });
    form.addEventListener("submit", (ev) => { ev.preventDefault(); go(-1); });
    document.addEventListener("click", (ev) => {
      if (!host.contains(ev.target)) {
        closeList();
        if (toggle && host.classList.contains("is-open") && !input.value) collapse(false);
      }
    });
    if (opts.value) input.value = opts.value;
    return { input };
  }

  /* ---------------- "about this place" block ---------------- */
  // Fills `box` with what places.json says about this map room (from loadRooms()).
  // Hides it when nothing is known. Returns the primary place, if any.
  // opts.heading: start with an <h2> naming the category (room page cards)
  function renderPlaceInfo(box, room, opts) {
    opts = opts || {};
    if (!box) return Promise.resolve(null);
    return loadPlaces().then((doc) => {
      const found = room ? placesForRoom(doc, room) : [];
      if (!found.length) { box.hidden = true; box.replaceChildren(); return null; }
      const main = found[0].place;
      const unsure = (RANK[main.confidence] || 1) < 2;
      const kids = [];
      if (opts.heading) {
        kids.push(h("h2", { class: "place__heading" }, [icon(main.category), h("span", { text: CATEGORIES[main.category] || "About this place" })]));
      }
      // the room's title already shows the name when the place labels the map
      if (unsure || main.name !== room.name) {
        kids.push(h("p", { class: "place__kicker" }, [opts.heading ? null : icon(main.category),
          h("span", { text: unsure ? "Possibly (unconfirmed)" : (found[0].direct ? "" : "Part of ") + (CATEGORIES[main.category] || "Place") })]));
        kids.push(h("p", { class: "place__name", text: main.name }));
      }
      if (main.description) kids.push(h("p", { class: "place__desc", text: main.description }));
      if (main.hours) kids.push(h("p", { class: "place__hours" }, [h("strong", { text: "Hours: " }), main.hours]));
      if (main.url && /^https?:\/\//.test(main.url)) {
        kids.push(h("p", {}, [h("a", { class: "place__link", href: main.url, target: "_blank", rel: "noopener noreferrer", text: "Official page" }),
          h("span", { class: "visually-hidden", text: " (opens in a new tab)" })]));
      }
      const others = found.slice(1).map((x) => x.place);
      if (others.length) {
        kids.push(h("p", { class: "place__also-title", text: "Also listed here" }));
        kids.push(h("ul", { class: "place__also" }, others.map((p) => {
          const li = h("li", {});
          const label = p.name + (p.room && isRoomNumber(p.room) ? " (" + prettyRoom(p) + ")" : "") + ((RANK[p.confidence] || 1) < 2 ? ", unconfirmed" : "");
          if (p.url && /^https?:\/\//.test(p.url)) li.append(h("a", { href: p.url, target: "_blank", rel: "noopener noreferrer", text: label }));
          else li.append(label);
          return li;
        })));
      }
      // where the info comes from: one short line, details behind a disclosure
      const src = (main.sources || []).find((s) => /^https?:\/\//.test(s) && s !== main.url);
      // "draft": true marks a place put on a draft map by hand, not taken from ccny.cuny.edu
      const line = !main.draft
        ? "Info from ccny.cuny.edu" + (doc.checked ? ", checked " + niceDate(doc.checked) : "") + ". May be out of date."
        : "Draft placement, not yet checked.";
      if (main.notes || src) {
        const more = h("details", { class: "place__src" }, [h("summary", { text: line })]);
        if (main.notes) more.append(h("p", { text: main.notes }));
        if (src) more.append(h("p", {}, [h("a", { href: src, target: "_blank", rel: "noopener noreferrer", text: "Source" })]));
        kids.push(more);
      } else kids.push(h("p", { class: "place__src", text: line }));
      box.replaceChildren(...kids);
      box.hidden = false;
      return main;
    });
  }
  function niceDate(iso) {
    const d = new Date(iso + "T12:00:00");
    return isNaN(d) ? iso : d.toLocaleDateString("en-US", { month: "short", year: "numeric" });
  }

  /* ---------------- page hooks ---------------- */
  function start() {
    const slot = document.getElementById("site-search");
    const page = document.body.getAttribute("data-page");
    if (slot && page !== "search") mountSearch(slot, { collapsible: true });
    document.querySelectorAll('[data-search="hero"]').forEach((host) => mountSearch(host, { big: true }));

    if (page === "floor") floorHooks();
  }

  // Floor page: fill the room details with what places.json says, and show a
  // note for ?place=<id> places that have no exact spot on the map.
  function floorHooks() {
    const box = document.getElementById("fp-place");
    const onRoom = (d) => {
      if (!d || !d.roomId) { if (box) box.hidden = true; return; }
      S.loadRooms().then((rooms) => {
        const r = rooms.find((x) => x.building.id === d.building && x.floor.floor === d.floor && x.id === d.roomId);
        renderPlaceInfo(box, r || null);
      });
    };
    document.addEventListener("beaverspot:roomchange", (e) => onRoom(e.detail));
    if (window.BeaverFloor && window.BeaverFloor.room) onRoom(window.BeaverFloor.room);

    const pid = S.params().get("place");
    if (!pid) return;
    loadPlaces().then((doc) => {
      const p = doc.places.find((x) => x.id === pid);
      const title = document.getElementById("fp-title");
      if (!p || !title) return;
      const msg = p.room
        ? p.name + " is listed at " + (isRoomNumber(p.room) ? "room " : "") + prettyRoom(p) + ", which is not drawn on this map yet."
        : p.alsoRooms && p.alsoRooms.length
          ? p.name + " is shaded on this floor."
          : p.name + " is on this floor; its exact spot is not pinpointed yet.";
      const close = h("button", { type: "button", class: "fp-place-note__close", "aria-label": "Dismiss", text: "×" });
      const note = h("div", { class: "fp-place-note", role: "note" }, [
        icon(p.category),
        h("div", {}, [h("strong", { text: p.name }), h("p", { text: msg + (p.notes && !p.room ? " " + p.notes : "") }),
          p.url ? h("a", { href: p.url, target: "_blank", rel: "noopener noreferrer", text: "Official page" }) : null]),
        close,
      ]);
      close.addEventListener("click", () => note.remove());
      title.after(note);
    });
  }

  Object.assign(S, { loadPlaces, searchIndex, search, placesForRoom: (room) => loadPlaces().then((d) => placesForRoom(d, room)),
    renderPlaceInfo, CATEGORIES, categoryIcon: icon, highlight, prettyRoom, mountSearch });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
