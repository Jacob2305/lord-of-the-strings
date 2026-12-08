/* ==========================================================
   BeaverSpot shared script (every page loads this first).
   - draws the site header and breadcrumb
   - loads data/buildings.json and the floor files it points to
   - photo(): an <img> that turns into a designed placeholder if the file is missing
   - the light/dark switch, on pages that opt in with <body data-theme-toggle>
   - an empty account slot in the header (#site-account) that js/backend.js fills
   - hash routes (see "routes" below): building.html#/nac, floor.html#/nac/6/6313 ...
   Everything is exposed on window.BeaverSite.
   ========================================================== */
(function () {
  "use strict";

  const SITE_DATA = "data/buildings.json";
  const THEME_KEY = "beaverspot_theme";

  /* ---------------- tiny helpers ---------------- */
  function h(tag, attrs, children) {
    const el = document.createElement(tag);
    for (const k in attrs || {}) {
      if (k === "text") el.textContent = attrs[k];
      else if (k === "html") el.innerHTML = attrs[k];
      else if (attrs[k] !== false && attrs[k] != null) el.setAttribute(k, attrs[k]);
    }
    (children || []).forEach((c) => c && el.append(c));
    return el;
  }

  /* ---------------- routes ---------------- */
  // The building, floor and room live in the URL hash, like a path:
  //   #/nac              building page        building.html#/nac
  //   #/nac/6            floor map            floor.html#/nac/6
  //   #/nac/6/6313       floor map, room open floor.html#/nac/6/6313
  //   #/nac/room/6313    room profile         room.html#/nac/room/6313
  // Any page given a route goes to the page that shows it, so a short link
  // like index.html#/nac/6/6313 works. Old ?building=...&floor=...&room=...
  // links still work: they are rewritten to the hash form when the page opens.
  // Hashes that don't start with "#/" (#main, #buildings, sign-in tokens) are
  // left alone.
  const PAGES = { building: "building.html", floor: "floor.html", room: "room.html" };
  // "#/nac/6/6313" -> { page: "floor", building: "nac", floor: "6", room: "6313" }, or null
  function parseRoute(hash) {
    if (typeof hash !== "string" || hash.slice(0, 2) !== "#/") return null;
    let seg;
    try { seg = hash.slice(2).split("/").filter(Boolean).map(decodeURIComponent); } catch (_) { return null; }
    if (!seg.length) return null;
    const building = seg[0].toLowerCase();
    if (seg.length === 1) return { page: "building", building, floor: null, room: null };
    if (seg[1] === "room") return seg[2] ? { page: "room", building, floor: null, room: seg[2] } : null;
    return { page: "floor", building, floor: seg[1], room: seg[2] || null };
  }
  // { page, building, floor, room } -> "#/nac/6/6313"
  function routeHash(r) {
    const e = encodeURIComponent;
    if (r.page === "building") return "#/" + e(r.building);
    if (r.page === "room") return "#/" + e(r.building) + "/room/" + e(r.room);
    return "#/" + e(r.building) + "/" + e(r.floor) + (r.room ? "/" + e(r.room) : "");
  }
  // link to a page: href("floor", { building: "nac", floor: "6", room: "6313" })
  function href(page, r) {
    return PAGES[page] + routeHash(Object.assign({ page }, r));
  }
  // an old-style link ("floor.html?building=nac&floor=6&room=6313") -> its route
  // form ("floor.html#/nac/6/6313"); other params stay in the query. Links that
  // aren't to a routed page, or lack what the route needs, come back unchanged.
  function link(url) {
    const m = /^([a-z]+\.html)\?([^#]*)$/.exec(url || "");
    if (!m) return url;
    const page = Object.keys(PAGES).find((k) => PAGES[k] === m[1]);
    const q = new URLSearchParams(m[2]);
    const r = { building: q.get("building"), floor: q.get("floor"), room: q.get("room") };
    if (!page || !r.building || (page === "floor" && !r.floor) || (page === "room" && !r.room)) return url;
    ["building", "floor", "room"].forEach((k) => q.delete(k));
    const rest = q.toString();
    return m[1] + (rest ? "?" + rest : "") + routeHash(Object.assign({ page }, r));
  }
  // query params, with the route's building/floor/room on top
  function params() {
    const p = new URLSearchParams(location.search);
    const r = parseRoute(location.hash);
    if (r) ["building", "floor", "room"].forEach((k) => { if (r[k]) p.set(k, r[k]); else p.delete(k); });
    return p;
  }
  // runs once, before the page's own script reads the URL
  (function settleRoute() {
    const here = location.pathname.split("/").pop() || "index.html";
    const r = parseRoute(location.hash);
    if (r) {
      // a route for another page (e.g. index.html#/nac/6): go there
      if (PAGES[r.page] !== here) location.replace(PAGES[r.page] + location.search + location.hash);
      return;
    }
    // an old ?building=... link: show it in the route form (same page, no reload)
    if (Object.values(PAGES).includes(here) && location.search) {
      const u = link(here + location.search);
      if (u !== here + location.search) history.replaceState(history.state, "", u);
    }
  })();

  // fetch() only rejects on network errors; this also rejects on 404 etc.
  function fetchJson(url) {
    return fetch(url).then((res) => {
      if (!res.ok) throw new Error(url + ": " + res.status + " " + res.statusText);
      return res.json();
    });
  }

  // Official / published photos of rooms, gathered from CCNY pages and other public
  // sources: data/photos/<building>.json maps a room id to a list of
  //   { src, alt, caption, credit, source }   (src is a file under images/rooms/,
  //   credit names who took or published it, source is the page it came from).
  // A building without the file just has none. Shown before student uploads.
  const photoFiles = new Map();
  function roomPhotos(building, room) {
    if (!photoFiles.has(building)) {
      photoFiles.set(building, fetchJson("data/photos/" + building + ".json").catch(() => ({})));
    }
    return photoFiles.get(building).then((all) => (Array.isArray(all[room]) ? all[room] : []));
  }

  // localStorage can throw (private mode, blocked storage): never let that break a page
  const store = {
    get(key) { try { return localStorage.getItem(key); } catch (_) { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); return true; } catch (_) { return false; } },
    remove(key) { try { localStorage.removeItem(key); } catch (_) { /* ignore */ } },
    keys() { try { return Object.keys(localStorage); } catch (_) { return []; } },
  };
  // simple line art for missing photos: a campus building with a tree
  const PH_ART = '<svg viewBox="0 0 120 80" aria-hidden="true"><path d="M10 72h100M22 72V30l28-14 28 14v42M50 16v-6M34 38h8v8h-8zM58 38h8v8h-8zM34 54h8v8h-8zM58 54h8v8h-8zM46 72V58h8v14"/><circle cx="96" cy="46" r="12"/><path d="M96 58v14"/></svg>';

  /* ---------------- data ---------------- */
  let sitePromise = null;
  function loadSite() {
    if (!sitePromise) sitePromise = fetchJson(SITE_DATA);
    return sitePromise;
  }
  function findBuilding(site, id) {
    id = (id || "").toLowerCase();
    return site.buildings.find((b) => b.id === id) || null;
  }

  // Every room on every live floor, from the floor files listed in buildings.json.
  let roomsPromise = null;
  function loadRooms() {
    if (!roomsPromise) {
      roomsPromise = loadSite().then((site) => {
        const jobs = [];
        site.buildings.filter((b) => b.status === "live").forEach((b) => {
          (b.floors || []).filter((f) => f.status === "live" && f.data).forEach((f) => {
            jobs.push(fetchJson(f.data).then((d) =>
              (d.rooms || []).filter((r) => r.type === "room").map((r) => ({
                id: r.id,
                aliases: r.aliases || [],
                name: r.name || "",
                category: r.category || "",
                building: b,
                floor: f,
                href: href("floor", { building: b.id, floor: f.floor, room: r.id }),
              }))).catch((err) => { console.warn(err.message); return []; }));
          });
        });
        return Promise.all(jobs).then((lists) => lists.flat());
      });
    }
    return roomsPromise;
  }

  /* ---------------- header / breadcrumb ---------------- */
  function renderChrome() {
    const page = document.body.getAttribute("data-page") || "";
    const main = document.querySelector("main");
    if (main && !main.id) main.id = "main";

    if (!document.querySelector(".site-skip")) {
      const skip = h("a", { class: "site-skip", href: "#" + (main ? main.id : "main"), text: "Skip to main content" });
      // move focus without changing the URL, so a route (#/nac/6/6313) stays in the address bar
      skip.addEventListener("click", (e) => {
        if (!main) return;
        e.preventDefault();
        if (!main.hasAttribute("tabindex")) main.setAttribute("tabindex", "-1");
        main.focus();
        main.scrollIntoView();
      });
      document.body.prepend(skip);
    }

    const header = document.getElementById("site-header");
    if (header) {
      header.className = "site-header";
      const link = (href, text, current) =>
        h("li", {}, [h("a", { href, "aria-current": current ? "page" : null, text })]);
      header.replaceChildren(h("div", { class: "site-header__inner wrap" }, [
        h("a", { class: "site-mark", href: "index.html", html: "Beaver<span>Spot</span>", "aria-label": "BeaverSpot home" }),
        // place / room search: filled in by js/places.js
        h("div", { class: "site-search", id: "site-search" }),
        h("nav", { class: "site-nav", "aria-label": "Main" }, [h("ul", {}, [
          link("index.html", "Home", page === "home"),
          link("index.html#buildings", "Buildings", false),
        ])]),
        // sign in / your account: filled in by js/backend.js
        h("div", { class: "site-account", id: "site-account" }),
        themeButton(),
      ]));
    }

    // floor.html builds its breadcrumb from the URL; other pages call setCrumbs()
    if (page === "floor") {
      const p = params();
      const bId = p.get("building") || "nac", fl = p.get("floor") || "6";
      setCrumbs([{ label: "Home", href: "index.html" }, { label: bId.toUpperCase() }, { label: "Floor " + fl }]);
      loadSite().then((site) => {
        const b = findBuilding(site, bId);
        if (!b) return;
        setCrumbs([
          { label: "Home", href: "index.html" },
          { label: b.short, href: href("building", { building: b.id }) },
          { label: "Floor " + fl },
        ]);
      }).catch(() => {});
    }
  }

  function setCrumbs(items) {
    const nav = document.getElementById("crumbs");
    if (!nav) return;
    nav.className = "crumbs";
    nav.setAttribute("aria-label", "Breadcrumb");
    const ol = h("ol", { class: "wrap" });
    items.forEach((it, i) => {
      const last = i === items.length - 1;
      ol.append(h("li", {}, [last || !it.href
        ? h("span", { "aria-current": last ? "page" : null, text: it.label })
        : h("a", { href: it.href, text: it.label })]));
    });
    nav.replaceChildren(ol);
  }

  /* ---------------- light / dark theme ---------------- */
  // Only pages with dark styles (floor.html) opt in with <body data-theme-toggle>.
  // The choice is remembered in localStorage and applied as body[data-theme="dark"].
  const themeable = () => document.body.hasAttribute("data-theme-toggle");

  function setTheme(dark, button) {
    if (dark) document.body.setAttribute("data-theme", "dark");
    else document.body.removeAttribute("data-theme");
    if (button) {
      button.textContent = dark ? "☀️" : "🌙";
      button.setAttribute("aria-pressed", String(dark));
    }
  }

  function themeButton() {
    if (!themeable()) return null;
    const button = h("button", { type: "button", class: "site-theme", "aria-label": "Dark mode" });
    setTheme(document.body.getAttribute("data-theme") === "dark", button);
    button.addEventListener("click", () => {
      const dark = document.body.getAttribute("data-theme") !== "dark";
      setTheme(dark, button);
      store.set(THEME_KEY, dark ? "dark" : "light");
    });
    return button;
  }

  // apply the saved theme right away (this script runs at the end of <body>),
  // before the header is drawn, so the page does not flash light first
  if (themeable() && store.get(THEME_KEY) === "dark") setTheme(true);

  /* ---------------- photo with placeholder ---------------- */
  // Returns <div class="photo"> holding an <img>. If the file is missing, the
  // img is swapped for a placeholder naming the expected path, so dropping the
  // real file at that path later needs no code change.
  function photo(opts) {
    const box = h("div", { class: "photo " + (opts.className || "") });
    const img = h("img", { alt: opts.alt || "", decoding: "async", loading: opts.eager ? "eager" : "lazy" });
    if (opts.focus) img.style.objectPosition = opts.focus;
    const fail = () => {
      box.classList.add("is-missing");
      const ph = h("div", { class: "photo__ph", role: opts.alt ? "img" : null,
        "aria-label": opts.alt ? "Photo not added yet: " + opts.alt : null }, []);
      ph.innerHTML = PH_ART;
      ph.append(h("span", { text: (opts.label || "Photo") + " photo goes here:" }), h("code", { text: opts.src || "(no path set)" }));
      img.replaceWith(ph);
    };
    img.addEventListener("error", fail, { once: true });
    if (opts.src) img.src = opts.src; else setTimeout(fail);
    box.append(img);
    return box;
  }

  window.BeaverSite = { loadSite, loadRooms, findBuilding, fetchJson, store, setCrumbs, photo, h, params, roomPhotos,
    parseRoute, routeHash, href, link };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", renderChrome);
  else renderChrome();
})();
