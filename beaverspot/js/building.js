/* ==========================================================
   Building page (building.html#/<id>; old ?building= links work too)
   Banner, floor cards and "browse by type" links to the search page (search.html).
   ========================================================== */
(function () {
  "use strict";
  const S = window.BeaverSite;
  const h = S.h;
  const main = document.getElementById("main");
  const id = (S.params().get("building") || "").toLowerCase();

  // "Browse by type": each chip opens the search page filtered to this building
  // ([label, search params]; places come from data/places.json, see js/places.js)
  const TYPES = [
    ["Study spaces", "type=study"], ["Library", "type=library"], ["Food", "type=dining"],
    ["Printers", "q=printing"], ["Restrooms", "type=restroom"], ["Student services", "type=service"],
    ["Computer labs", "type=lab"], ["Offices & departments", "type=office"],
  ];

  S.loadSite().then((site) => {
    const b = S.findBuilding(site, id);
    if (!b || b.status !== "live") return notAvailable(b);
    render(b);
  }).catch(() => {
    document.body.classList.add("plain");
    done([h("div", { class: "plain-msg" }, [
      h("h1", { text: "Could not load this page" }),
      h("p", { text: "The building list did not load. Open the site through a local server (for example VS Code Live Server)." }),
      h("p", {}, [h("a", { href: "index.html", text: "Back to home" })]),
    ])]);
  });

  function done(children) {
    main.replaceChildren(...children);
    main.removeAttribute("aria-busy");
  }

  function render(b) {
    document.title = b.name + " (" + b.short + ") | BeaverSpot";
    S.setCrumbs([{ label: "Home", href: "index.html" }, { label: b.short }]);

    const floors = (b.floors || []).filter((f) => f.status === "live");

    const banner = h("section", { class: "banner", "aria-labelledby": "b-title" }, [
      S.photo({ src: b.image, alt: b.alt, focus: b.focus, label: b.short, eager: true, className: "banner__photo" }),
      h("div", { class: "banner__text wrap" }, [
        h("p", { class: "banner__short", text: b.short }),
        h("h1", { id: "b-title", text: b.name }),
      ]),
    ]);

    const floorList = h("ul", { class: "floors" }, floors.map((f) => {
      const meta = h("span", { class: "floor__meta", text: "Floor plan" });
      // count the rooms once the floor file is loaded
      S.loadRooms().then((rooms) => {
        const n = rooms.filter((r) => r.building.id === b.id && r.floor.floor === f.floor).length;
        if (n) meta.textContent = n + " rooms mapped";
      });
      return h("li", {}, [h("a", { class: "floor", href: S.link(f.page) }, [
        h("span", { class: "floor__num", "aria-hidden": "true", text: f.floor }),
        h("span", { class: "floor__body" }, [
          h("span", { class: "floor__label", text: f.label }),
          meta,
        ]),
        h("span", { class: "floor__go", "aria-hidden": "true", html:
          '<svg viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>' }),
      ])]);
    }));

    const floorsSection = h("section", { class: "block wrap", "aria-labelledby": "floors-title" }, [
      h("h2", { id: "floors-title", text: "Choose a floor" }),
      floors.length ? floorList : h("p", { class: "muted", text: "No floors are mapped yet." }),
      h("p", { class: "more-soon", text: "More floors coming soon." }),
    ]);

    const typeLinks = TYPES.map(([label, qs]) => {
      const count = h("span", { class: "type-chip__n" });
      const a = h("a", { class: "type-chip", href: "search.html?building=" + encodeURIComponent(b.id) + "&" + qs }, [h("span", { text: label }), count]);
      return { a, qs, count };
    });
    // show how many places each chip finds (and hide chips that find none)
    if (S.searchIndex) {
      S.searchIndex().then((ix) => {
        typeLinks.forEach((t) => {
          const p = new URLSearchParams(t.qs);
          const n = S.search(ix, p.get("q") || "", { type: p.get("type") || "", building: b.id }).length;
          t.count.textContent = String(n);
          t.a.setAttribute("aria-label", t.a.firstChild.textContent + ", " + n + (n === 1 ? " place" : " places"));
          if (!n) t.a.parentElement.hidden = true;
        });
      }).catch(() => {});
    }
    const typesSection = h("section", { class: "block wrap", "aria-labelledby": "types-title" }, [
      h("div", { class: "block__head" }, [
        h("h2", { id: "types-title", text: "Browse by type" }),
      ]),
      h("ul", { class: "types" }, typeLinks.map((t) => h("li", {}, [t.a]))),
      h("p", { class: "muted types-note" }, ["Or ", h("a", { href: "search.html?building=" + encodeURIComponent(b.id), text: "see every place in " + b.short }), "."]),
    ]);

    done([banner, floorsSection, typesSection]);
  }

  // Not mapped yet (or unknown id): just words on a white page.
  function notAvailable(b) {
    document.title = (b ? b.name + ": coming soon" : "Coming soon") + " | BeaverSpot";
    document.body.classList.add("plain");
    done([h("div", { class: "plain-msg" }, [
      h("h1", { text: b ? b.name + " is coming soon." : "Coming soon." }),
      h("p", {}, [h("a", { href: "index.html", text: "Back to home" })]),
    ])]);
  }
})();
