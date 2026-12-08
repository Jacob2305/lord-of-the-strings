/* ==========================================================
   Search page (search.html?q=...&type=...)
   Results come from js/places.js (S.searchIndex / S.search). The URL keeps
   the query and type, so results can be linked and the back button works.
   With no query and no type, every place is listed by category.
   ========================================================== */
(function () {
  "use strict";
  const S = window.BeaverSite;
  const h = S.h;
  const $ = (id) => document.getElementById(id);

  // filter chips: [type, label]; "study" also shows libraries
  const TYPES = [
    ["", "All"], ["study", "Library & study"], ["dining", "Food"], ["service", "Student services"],
    ["lab", "Computer labs"], ["office", "Offices & departments"], ["theater", "Theaters & events"],
    ["lounge", "Lounges & clubs"], ["athletics", "Pool & athletics"], ["restroom", "Restrooms"], ["other", "Other"],
  ];
  const GROUP_ORDER = ["library", "study", "dining", "service", "lab", "theater", "lounge", "athletics", "office", "other", "restroom"];

  const p = S.params();
  const state = { q: p.get("q") || "", type: p.get("type") || "", building: (p.get("building") || "").toLowerCase() };
  const input = $("sr-q");
  input.value = state.q;
  let index = null;

  S.setCrumbs([{ label: "Home", href: "index.html" }, { label: "Search" }]);

  const chips = TYPES.map(([t, label]) => {
    const b = h("button", { type: "button", class: "sr-chip", "aria-pressed": String(state.type === t), text: label });
    b.addEventListener("click", () => {
      state.type = state.type === t ? "" : t;
      chips.forEach((c, i) => c.setAttribute("aria-pressed", String(TYPES[i][0] === state.type)));
      update(true);
    });
    return b;
  });
  $("sr-types").replaceChildren(...chips);
  // building dropdown, first in the chip row; ?building=nac (from a building page) preselects it
  const bSelect = h("select", { id: "sr-building", class: "sr-building__select" }, [h("option", { value: "", text: "All buildings" })]);
  const bWrap = h("label", { class: "sr-building" }, [h("span", { class: "visually-hidden", text: "Building" }), bSelect]);
  bWrap.insertAdjacentHTML("afterbegin", '<svg class="sr-building__icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 21h18M5 21V9l7-5 7 5v12M9 21v-6h6v6M9 11h.01M15 11h.01"/></svg>');
  $("sr-types").prepend(bWrap);
  let site = null;
  function buildingCrumbs() {
    const b = site && state.building ? S.findBuilding(site, state.building) : null;
    S.setCrumbs(b
      ? [{ label: "Home", href: "index.html" }, { label: b.short, href: S.href("building", { building: b.id }) }, { label: "Search" }]
      : [{ label: "Home", href: "index.html" }, { label: "Search" }]);
  }
  S.loadSite().then((s) => {
    site = s;
    s.buildings.forEach((b) => bSelect.append(h("option", { value: b.id, text: b.short + (b.status === "live" ? "" : " (map coming soon)") })));
    if (!S.findBuilding(s, state.building)) state.building = "";
    bSelect.value = state.building;
    buildingCrumbs();
    update(false);
  }).catch(() => {});
  bSelect.addEventListener("change", () => {
    state.building = bSelect.value;
    buildingCrumbs();
    update(true);
  });

  let timer = 0;
  input.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => update(true), 120); });
  $("sr-form").addEventListener("submit", (e) => { e.preventDefault(); update(true); });

  S.searchIndex().then((ix) => {
    index = ix;
    update(false);
    if (location.hash) {
      const card = document.getElementById(decodeURIComponent(location.hash.slice(1)));
      if (card) {
        card.classList.add("is-target");
        card.scrollIntoView({ block: "center" });
        const t = card.querySelector("h3");
        if (t) { t.setAttribute("tabindex", "-1"); t.focus({ preventScroll: true }); }
      }
    }
  }).catch((err) => {
    console.error(err);
    $("sr-count").textContent = "Could not load the place list. Open the site through a local server.";
  });

  function update(pushUrl) {
    state.q = input.value.trim();
    if (pushUrl) {
      const qs = new URLSearchParams();
      if (state.q) qs.set("q", state.q);
      if (state.type) qs.set("type", state.type);
      if (state.building) qs.set("building", state.building);
      history.replaceState(null, "", "search.html" + (qs.toString() ? "?" + qs : ""));
    }
    document.title = (state.q ? "“" + state.q + "” · " : "") + "Search | BeaverSpot";
    if (!index) return;
    const list = S.search(index, state.q, { type: state.type, building: state.building });
    const out = $("sr-results");
    const label = (TYPES.find((t) => t[0] === state.type) || ["", ""])[1];
    const bInfo = site && state.building ? S.findBuilding(site, state.building) : null;
    const inB = bInfo ? " in " + bInfo.short : "";
    if (!list.length) {
      $("sr-count").textContent = "Nothing found" + (state.q ? " for “" + state.q + "”" : "") + (state.type ? " in " + label : "") + inB + ".";
      out.replaceChildren(h("p", { class: "sr-empty", text: "Try a room number like 6/313, or a word like library, food, career, advising or restroom." }));
      return;
    }
    $("sr-count").textContent = list.length + (list.length === 1 ? " result" : " results") +
      (state.q ? " for “" + state.q + "”" : "") + inB + (state.type ? " · " + label : "");

    if (!state.q) {
      // browse: group by category
      const groups = new Map();
      list.forEach((e) => {
        if (!groups.has(e.cat)) groups.set(e.cat, []);
        groups.get(e.cat).push(e);
      });
      const cats = [...groups.keys()].sort((a, b) => GROUP_ORDER.indexOf(a) - GROUP_ORDER.indexOf(b));
      out.replaceChildren(...cats.map((c) => {
        const items = groups.get(c).sort((a, b) => sortKey(a).localeCompare(sortKey(b), undefined, { numeric: true }));
        return h("section", { class: "sr-group", "aria-labelledby": "g-" + c }, [
          h("h2", { id: "g-" + c }, [S.categoryIcon(c), h("span", { text: S.CATEGORIES[c] || c }), h("span", { class: "sr-group__n", text: String(items.length) })]),
          h("ul", { class: "sr-list" }, items.map((e) => card(e, ""))),
        ]);
      }));
    } else {
      out.replaceChildren(h("ul", { class: "sr-list" }, list.slice(0, 200).map((e) => card(e, state.q))));
    }
  }
  // NAC first, then by floor and name
  const sortKey = (e) => (e.place && e.place.building !== "nac" ? "z" : "a") + (e.place ? (e.place.floor || "9") : (e.floorNum || "")) + e.title;

  function card(e, q) {
    const p = e.place;
    const unsure = p && p.confidence === "low";
    const head = h("div", { class: "sr-card__head" }, [
      S.categoryIcon(e.cat),
      h("div", {}, [
        h("h3", {}, [S.highlight(e.title, q)]),
        h("p", { class: "sr-card__where" }, [e.where, e.note ? h("span", { class: "sr-badge", text: e.note }) : null,
          unsure ? h("span", { class: "sr-badge sr-badge--warn", text: "Unconfirmed" }) : null]),
      ]),
    ]);
    const body = [];
    if (p && p.description) body.push(h("p", { class: "sr-card__desc", text: p.description }));
    if (p && p.hours) body.push(h("p", { class: "sr-card__hours" }, [h("strong", { text: "Hours: " }), p.hours]));
    const actions = [];
    if (e.href) actions.push(h("a", { class: "btn btn--small", href: e.href, text: e.kind === "restroom" ? "Open floor map" : "Show on map" }));
    if (e.mapRoom) actions.push(h("a", { class: "btn btn--small btn--ghost", href: S.href("room", { building: e.mapRoom.building.id, room: e.mapRoom.id }), text: "Room page" }));
    else if (e.kind === "room") {
      const rt = S.parseRoute(e.href.slice(e.href.indexOf("#")));
      if (rt && rt.room) actions.push(h("a", { class: "btn btn--small btn--ghost", href: S.href("room", { building: rt.building, room: rt.room }), text: "Room page" }));
    }
    if (p && p.url && /^https?:\/\//.test(p.url)) {
      actions.push(h("a", { class: "sr-official", href: p.url, target: "_blank", rel: "noopener noreferrer" },
        ["Official page", h("span", { "aria-hidden": "true", text: " ↗" }), h("span", { class: "visually-hidden", text: " (opens in a new tab)" })]));
    }
    if (actions.length) body.push(h("div", { class: "sr-card__actions" }, actions));
    if (p && p.notes) body.push(h("details", { class: "sr-card__notes" }, [h("summary", { text: "About this info" }), h("p", { text: p.notes })]));
    return h("li", { class: "sr-card", id: "p-" + e.id }, [head, ...body]);
  }
})();
