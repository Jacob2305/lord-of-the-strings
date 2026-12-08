/* ==========================================================
   Room profile (room.html#/nac/room/6313; old ?building=&room= links work too)
   - room info and amenities from data/buildings.json, the floor file and
     the floor's amenities file (same files the floor page uses)
   - rating, reviews and photos from Supabase through js/backend.js
   Without a backend (empty supabase-config.js) the room info and amenities
   still show, and the reviews/photos sections say accounts are not set up.
   All user text goes in with textContent, never innerHTML.
   ========================================================== */
(function () {
  "use strict";

  const S = window.BeaverSite;
  const API = window.BeaverAPI;
  const h = S.h;
  const $ = (id) => document.getElementById(id);
  const main = $("main");
  const want = { building: (S.params().get("building") || "nac").toLowerCase(), room: S.params().get("room") || "" };

  let room = null;        // { id, building, floor, href, aliases }
  let reviews = [];
  let photos = [];
  let official = [];     // published photos from data/photos/<building>.json, shown first
  let auth = API.current();
  let loaded = false;     // reviews/photos fetched at least once
  let listError = "";     // why they could not be fetched

  /* ---------------- find the room ---------------- */
  S.loadRooms().then((rooms) => {
    const q = want.room.toLowerCase();
    const r = q && rooms.find((x) => x.building.id === want.building &&
      (x.id.toLowerCase() === q || x.aliases.some((a) => a.toLowerCase() === q)));
    if (!r) return missing();
    room = r;
    showRoom();
    loadAmenities();
    API.onAuth((st) => {
      const before = auth;
      auth = st;
      renderForms();
      if (!loaded || (before.user && before.user.id) !== (st.user && st.user.id)) renderLists();
    });
    loadSocial();
  }).catch((err) => {
    console.error(err);
    missing("The room list did not load. Open the site through a local server (for example VS Code Live Server).");
  });

  function missing(why) {
    $("rm-loading").hidden = true;
    main.removeAttribute("aria-busy");
    const box = $("rm-missing");
    box.hidden = false;
    box.replaceChildren(
      h("h1", { text: "Room not found" }),
      h("p", { text: why || (want.room ? "We couldn’t find room “" + want.room + "” on a mapped floor of " + want.building.toUpperCase() + "." : "No room was given.") }),
      h("p", {}, [h("a", { class: "btn", href: S.href("building", { building: want.building }), text: "Browse the floors" })]));
    S.setCrumbs([{ label: "Home", href: "index.html" }, { label: "Room" }]);
  }

  const roomLabel = (r) => (r.id.includes("-") ? "Rooms " + r.id.replace(/^(\d+)-(\d+)$/, "$1–$2") : "Room " + r.id);

  function showRoom() {
    const b = room.building, f = room.floor;
    document.title = roomLabel(room) + " · " + b.short + " | BeaverSpot";
    S.setCrumbs([
      { label: "Home", href: "index.html" },
      { label: b.short, href: S.href("building", { building: b.id }) },
      { label: "Floor " + f.floor, href: S.link(f.page) },
      { label: roomLabel(room) },
    ]);
    // named rooms (data/places.json via the floor file): the name is the title
    $("rm-where").textContent = b.name + " · Floor " + f.floor + (room.name ? " · " + roomLabel(room) : "");
    $("rm-title").textContent = room.name || roomLabel(room);
    if (room.name) document.title = room.name + " (" + roomLabel(room) + ") · " + b.short + " | BeaverSpot";
    if (S.renderPlaceInfo) S.renderPlaceInfo($("rm-place"), room, { heading: true }).catch(() => {});
    const note = $("rm-note");
    const asked = want.room.toLowerCase() !== room.id.toLowerCase();
    if (asked) note.textContent = want.room.toUpperCase() + " is part of " + roomLabel(room) + ".";
    else if (room.aliases.length) note.textContent = room.id.includes("-") ? room.aliases.length + " small rooms in a row" : "Includes " + room.aliases.join(", ");
    note.hidden = !(asked || room.aliases.length);
    $("rm-map-link").href = room.href;
    $("rm-loading").hidden = true;
    $("rm-page").hidden = false;
    main.removeAttribute("aria-busy");
    renderScore();
  }

  /* ---------------- amenities (same fields as the floor page) ---------------- */
  // What shows = the floor's amenities file averaged with every student's
  // saved report (API.mergeAmenities), plus this visitor's unsaved changes
  // from the review form (amenDraft), which save with "Post review".
  const AMENITY_FIELDS = window.BeaverAmenities.FIELDS;
  let amenFile = null;      // this room's entry in the amenities file
  let amenReports = [];     // students' saved reports, oldest first
  let amenDraft = {};       // { field: value or null } changed in the form, not saved yet
  let amenEditor = null;    // the controls in the review form, once built
  function loadAmenities() {
    const fromFile = room.floor.amenities
      ? S.fetchJson(room.floor.amenities).then((json) => (json.rooms || {})[room.id] || null)
        .catch((err) => { console.warn("Could not load amenities: " + err.message); return null; })
      : Promise.resolve(null);
    const fromUsers = API && API.configured ? API.amenityReportsFor(room.building.id, room.id) : Promise.resolve([]);
    return Promise.all([fromFile, fromUsers]).then(([file, reps]) => {
      amenFile = file;
      amenReports = reps;
      renderAmenities();
      if (amenEditor) amenEditor.show(amenView().info || {});
      if (loaded) renderReviewList();
    });
  }
  function amenView() {
    const merged = API && API.mergeAmenities ? API.mergeAmenities(amenFile, amenReports)
      : { info: amenFile, reportCount: 0 };
    const info = Object.assign({}, merged.info || {});
    Object.keys(amenDraft).forEach((k) => {
      if (amenDraft[k] === null) delete info[k];
      else info[k] = amenDraft[k];
    });
    return { info: Object.keys(info).length ? info : null, merged };
  }
  function renderAmenities() {
    const { info, merged } = amenView();
    const list = $("rm-amen");
    list.hidden = !info;
    $("rm-amen-empty").hidden = !!info;
    if (!info) { list.replaceChildren(); $("rm-amen-extra").hidden = true; return; }
    list.replaceChildren(...AMENITY_FIELDS.map((f) => {
      const v = info[f.key];
      const text = v === undefined || v === null ? null : (f.show(v) || String(v));
      return h("div", { class: text === null ? "is-unknown" : null }, [
        h("dt", { text: f.label }), h("dd", { text: text === null ? "Not checked" : text })]);
    }));
    const bits = [info.notes, info.checked ? "Checked " + info.checked + "." : ""].filter(Boolean);
    if (merged.reportCount) {
      bits.push("Updated by " + merged.reportCount + (merged.reportCount === 1 ? " student" : " students") +
        ", last on " + API.formatDate(merged.lastReport) + ".");
    }
    if (Object.keys(amenDraft).length) bits.push("Your changes save when you post your review.");
    $("rm-amen-extra").textContent = bits.join(" ");
    $("rm-amen-extra").hidden = !bits.length;
  }
  // save the draft as this student's report (replacing their earlier one);
  // resolves true when something was saved
  function saveAmenities() {
    if (!Object.keys(amenDraft).length) return Promise.resolve(false);
    const mineRep = amenReports.find((x) => auth.user && x.user_id === auth.user.id);
    const data = Object.assign({}, mineRep ? mineRep.data : {});
    Object.keys(amenDraft).forEach((k) => {
      if (amenDraft[k] === null) delete data[k];
      else data[k] = amenDraft[k];
    });
    return API.saveAmenityReport(room.building.id, room.id, data).then(() => {
      amenDraft = {};
      return loadAmenities();
    }).then(() => true);
  }

  /* ---------------- reviews + photos ---------------- */
  function loadSocial() {
    const off = S.roomPhotos(room.building.id, room.id).then((list) => {
      official = list.map((p) => ({ url: p.src, caption: p.caption || p.alt || "", alt: p.alt,
        credit: p.credit || "", source: p.source || "", official: true }));
    });
    if (!API.configured) { off.finally(() => { loaded = true; renderLists(); }); return; }
    Promise.all([API.listReviews(room.building.id, room.id), API.listPhotos(room.building.id, room.id), off])
      .then(([r, p]) => { reviews = r; photos = p; })
      .catch((err) => { listError = err.message; })
      .finally(() => { loaded = true; renderLists(); renderScore(); });
  }
  const mine = (row) => auth.user && row.user_id === auth.user.id;

  function renderScore() {
    const n = reviews.length;
    const avg = n ? reviews.reduce((s, r) => s + r.rating, 0) / n : 0;
    const score = $("rm-score");
    if (!API.configured || !loaded) { score.textContent = ""; }
    else if (!n) score.textContent = "Not rated yet";
    else {
      score.replaceChildren(
        h("span", { class: "rm-stars", text: API.stars(avg), "aria-hidden": "true" }),
        h("strong", { text: avg.toFixed(1) }),
        h("span", { text: " (" + n + (n === 1 ? " review)" : " reviews)") }));
      score.setAttribute("aria-label", "Rated " + avg.toFixed(1) + " out of 5 from " + n + (n === 1 ? " review" : " reviews"));
    }

    const big = $("rm-big"), bars = $("rm-bars");
    // no backend: the Reviews card explains; a rating card would only repeat it
    big.closest(".rm-card").hidden = !API.configured;
    if (!API.configured) return;
    big.replaceChildren(
      h("span", { class: "rm-big__num", text: n ? avg.toFixed(1) : "–" }),
      h("span", {}, [
        h("span", { class: "rm-stars", text: API.stars(avg), "aria-hidden": "true" }),
        h("span", { class: "rm-small", text: n ? n + (n === 1 ? " review" : " reviews") : "No ratings yet" }),
      ]));
    bars.replaceChildren(...[5, 4, 3, 2, 1].map((s) => {
      const c = reviews.filter((r) => r.rating === s).length;
      const pct = n ? Math.round((c / n) * 100) : 0;
      return h("li", { "aria-label": s + " stars: " + c }, [
        h("span", { class: "rm-bars__label", text: s + "★", "aria-hidden": "true" }),
        h("span", { class: "rm-bars__track", "aria-hidden": "true" }, [h("span", { class: "rm-bars__fill", style: "width:" + pct + "%" })]),
        h("span", { class: "rm-bars__n", text: String(c), "aria-hidden": "true" }),
      ]);
    }));
  }

  function renderLists() {
    // photos
    const gallery = $("rm-gallery");
    const shown = official.concat(photos);
    $("rm-photo-count").textContent = shown.length ? String(shown.length) : "";
    const photosEmpty = $("rm-photos-empty");
    photosEmpty.hidden = !(loaded && !shown.length && !listError);
    photosEmpty.textContent = API.configured ? "No photos yet. Be the first to share one." : "Photos from students will show up here once accounts are set up.";
    gallery.replaceChildren(...shown.map((p, i) => {
      const img = h("img", { src: p.url, alt: p.alt || p.caption || "Photo of " + roomLabel(room), loading: "lazy", decoding: "async" });
      img.addEventListener("error", () => btn.classList.add("is-broken"), { once: true });
      const btn = h("button", { type: "button", class: "rm-thumb", "aria-label": "Open photo " + (i + 1) + (p.caption ? ": " + p.caption : "") }, [img]);
      btn.addEventListener("click", () => openViewer(p));
      return h("li", {}, [btn]);
    }));

    renderReviewList();
    renderForms();
  }

  function renderReviewList() {
    const list = $("rm-reviews");
    $("rm-review-count").textContent = reviews.length ? String(reviews.length) : "";
    const empty = $("rm-reviews-empty");
    empty.hidden = !(loaded && API.configured && (!reviews.length || listError));
    empty.textContent = listError ? "Could not load reviews: " + listError : "No reviews yet.";
    // your own review first
    const sorted = reviews.slice().sort((a, b) => (mine(b) ? 1 : 0) - (mine(a) ? 1 : 0));
    list.replaceChildren(...sorted.map(reviewCard));
  }

  function reviewCard(r) {
    const author = r.author || { display_name: "Student" };
    const edited = r.updated_at && r.created_at && new Date(r.updated_at) - new Date(r.created_at) > 60000;
    return h("li", { class: "rm-review" + (mine(r) ? " is-mine" : "") }, [
      h("div", { class: "rm-review__head" }, [
        API.avatar(author, 36),
        h("div", { class: "rm-review__who" }, [
          h("strong", { text: author.display_name + (mine(r) ? " (you)" : "") }),
          h("span", { class: "rm-small", text: API.formatDate(r.updated_at || r.created_at) + (edited ? " · edited" : "") }),
        ]),
        h("span", { class: "rm-stars", text: API.stars(r.rating), "aria-label": r.rating + " out of 5 stars", role: "img" }),
      ]),
      r.comment ? h("p", { class: "rm-review__text", text: r.comment }) : null,
      // the amenities this student reported for the room (amenity_reports)
      window.BeaverAmenities.summary((amenReports.find((x) => x.user_id === r.user_id) || {}).data),
    ]);
  }

  /* ---------------- forms: depend on sign-in ---------------- */
  function renderForms() {
    const reviewWrap = $("rm-review-form-wrap");
    const photoWrap = $("rm-photo-upload");
    if (!API.configured || auth.status === "off") {
      const why = auth.unreachable ? "We couldn’t reach the accounts service, so reviews and photos can’t load right now."
        : "Reviews and photo uploads need BeaverSpot accounts, which aren’t set up on this site yet.";
      reviewWrap.replaceChildren(h("div", { class: "notice" }, [h("strong", { text: "Coming soon" }), h("p", { text: why })]));
      photoWrap.replaceChildren();
      $("rm-write-link").hidden = true;
      return;
    }
    if (auth.status === "loading") { reviewWrap.replaceChildren(); photoWrap.replaceChildren(); return; }
    if (auth.status !== "signed-in") {
      const signIn = (what) => h("div", { class: "notice rm-signin" }, [
        h("p", {}, [h("a", { class: "btn btn--small", href: API.signInHref(), text: "Sign in" }), " " + what]),
      ]);
      reviewWrap.replaceChildren(signIn("to rate this room and leave a review."));
      photoWrap.replaceChildren(signIn("to add photos of this room."));
      return;
    }
    $("rm-write-link").hidden = false;
    // keep a form the user is typing in; rebuild otherwise
    if (!reviewWrap.contains(document.activeElement)) reviewWrap.replaceChildren(reviewForm());
    if (!photoWrap.querySelector("form")) photoWrap.replaceChildren(photoForm());
  }

  function say(el, text, kind) {
    el.textContent = text || "";
    el.classList.toggle("is-error", kind === "error");
    el.classList.toggle("is-ok", kind === "ok");
  }

  function reviewForm() {
    const own = reviews.find(mine);
    const form = h("form", { class: "rm-form", novalidate: "" });
    const stars = h("div", { class: "star-rating__stars" });
    for (let s = 5; s >= 1; s--) {
      const id = "rm-star" + s;
      const input = h("input", { type: "radio", id, name: "rating", value: String(s) });
      if (own && own.rating === s) input.checked = true;
      stars.append(input, h("label", { for: id, title: s + (s === 1 ? " star" : " stars") }, [
        h("span", { class: "visually-hidden", text: s + (s === 1 ? " star" : " stars") }),
        h("span", { "aria-hidden": "true", text: "★" }),
      ]));
    }
    const text = h("textarea", { class: "input", id: "rm-comment", maxlength: "1000", rows: "3", placeholder: "Quiet? Outlets? Good for groups?" });
    text.value = own ? own.comment : "";
    const status = h("p", { class: "form-status", role: "status" });
    const save = h("button", { class: "btn", type: "submit", text: own ? "Update review" : "Post review" });
    const del = own ? h("button", { class: "btn btn--danger", type: "button", text: "Delete" }) : null;

    form.append(
      h("h3", { class: "rm-form__title", text: own ? "Your review" : "Rate this room" }),
      h("fieldset", { class: "star-rating" }, [h("legend", { text: "Rating" }), stars]),
      amenityFieldset(),
      h("div", { class: "field" }, [h("label", { for: "rm-comment", text: "Comment (optional)" }), text]),
      h("div", { class: "rm-row" }, [save, del]),
      status);

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const picked = form.querySelector('input[name="rating"]:checked');
      if (!picked) return say(status, "Pick a star rating.", "error");
      save.disabled = true;
      say(status, "Saving…");
      let posted = false;
      API.saveReview(room.building.id, room.id, Number(picked.value), text.value.trim())
        .then(() => { posted = true; return saveAmenities(); })
        .then((amen) => refreshReviews(amen ? "Thanks! Your review and amenity updates are posted." : "Thanks! Your review is posted."))
        .catch((err) => {
          if (!posted) { say(status, err.message, "error"); save.disabled = false; return; }
          refreshReviews("Your review is posted, but the amenities did not save: " + err.message + " Post again to retry.");
        });
    });
    if (del) del.addEventListener("click", () => {
      if (!window.confirm("Delete your review of " + roomLabel(room) + "?")) return;
      del.disabled = true;
      API.deleteReview(own.id)
        .then(() => refreshReviews("Your review was deleted."))
        .catch((err) => { say(status, err.message, "error"); del.disabled = false; });
    });
    return form;
  }

  // amenity controls inside the review form (js/amenity-editor.js)
  function amenityFieldset() {
    const rows = h("div", { class: "fp-edit-rows" });
    const ed = amenEditor = window.BeaverAmenities.build(rows, {
      idPrefix: "rm-edit-",
      onChange: (key, value) => { amenDraft[key] = value; renderAmenities(); },
    });
    ed.show(amenView().info || {});
    return h("fieldset", { class: "fp-edit rm-edit" }, [
      h("legend", {}, ["Amenities ", h("span", { class: "fp-edit-opt", text: "(optional)" })]),
      h("p", { class: "fp-edit-note", text: "Slide or click to set what you saw. Leave it on N/A if you are not sure." }),
      rows,
    ]);
  }

  function refreshReviews(message) {
    return API.listReviews(room.building.id, room.id).then((r) => {
      reviews = r;
      const wrap = $("rm-review-form-wrap");
      wrap.replaceChildren(reviewForm());
      renderLists();
      renderScore();
      say(wrap.querySelector(".form-status"), message, "ok");
    });
  }

  function photoForm() {
    const form = h("form", { class: "rm-form rm-upload", novalidate: "" });
    const file = h("input", { type: "file", id: "rm-photo-file", accept: "image/jpeg,image/png,image/webp", class: "visually-hidden" });
    const pick = h("label", { for: "rm-photo-file", class: "btn btn--ghost btn--small", text: "Choose a photo" });
    const preview = h("div", { class: "rm-upload__preview", hidden: "" });
    const caption = h("input", { class: "input", id: "rm-photo-caption", type: "text", maxlength: "200", placeholder: "What does it show? (optional)" });
    const send = h("button", { class: "btn btn--small", type: "submit", text: "Upload", disabled: "" });
    const status = h("p", { class: "form-status", role: "status" });
    let previewUrl = null;

    file.addEventListener("change", () => {
      const f = file.files && file.files[0];
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = null;
      preview.hidden = !f;
      send.disabled = !f;
      say(status, "");
      if (!f) return;
      if (!/^image\//.test(f.type)) { say(status, "That isn’t an image file.", "error"); send.disabled = true; return; }
      previewUrl = URL.createObjectURL(f);
      preview.replaceChildren(h("img", { src: previewUrl, alt: "Preview of the photo you picked" }), h("span", { class: "rm-small", text: f.name }));
    });

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const f = file.files && file.files[0];
      if (!f) return say(status, "Choose a photo first.", "error");
      send.disabled = true;
      say(status, "Shrinking and uploading…");
      API.uploadPhoto(room.building.id, room.id, f, caption.value.trim())
        .then(() => API.listPhotos(room.building.id, room.id))
        .then((p) => {
          photos = p;
          form.reset();
          preview.hidden = true;
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          previewUrl = null;
          renderLists();
          say(status, "Photo added. Thanks!", "ok");
        })
        .catch((err) => { say(status, err.message, "error"); send.disabled = false; });
    });

    form.append(
      h("h3", { class: "rm-form__title", text: "Add a photo" }),
      h("div", { class: "rm-row" }, [pick, file]),
      preview,
      h("div", { class: "field" }, [h("label", { for: "rm-photo-caption", text: "Caption" }), caption]),
      h("div", { class: "rm-row" }, [send]),
      h("p", { class: "rm-small", text: "Photos are resized before upload. Please don’t include people’s faces without asking." }),
      status);
    return form;
  }

  /* ---------------- photo viewer ---------------- */
  let viewing = null;
  const viewer = $("rm-viewer");
  function openViewer(p) {
    viewing = p;
    $("rm-viewer-img").src = p.url;
    $("rm-viewer-img").alt = p.caption || "Photo of " + roomLabel(room);
    $("rm-viewer-caption").textContent = p.caption || "";
    $("rm-viewer-caption").hidden = !p.caption;
    const byLine = $("rm-viewer-by");
    if (p.official) {
      // published photo: credit it and link the page it came from
      byLine.replaceChildren("Photo: " + (p.credit || "published source"));
      if (p.source) {
        byLine.append(" · ", h("a", { href: p.source, target: "_blank", rel: "noopener", text: "source" }));
      }
    } else {
      const by = (p.author && p.author.display_name) || "Student";
      byLine.textContent = "Shared by " + by + " · " + API.formatDate(p.created_at);
    }
    $("rm-viewer-delete").hidden = p.official || !mine(p);
    $("rm-viewer-delete").disabled = false;
    say($("rm-viewer-status"), "");
    if (viewer.showModal) viewer.showModal(); else viewer.setAttribute("open", "");
  }
  // click on the dark backdrop closes it
  viewer.addEventListener("click", (e) => { if (e.target === viewer) viewer.close(); });
  $("rm-viewer-delete").addEventListener("click", () => {
    if (!viewing || !window.confirm("Delete this photo?")) return;
    const btn = $("rm-viewer-delete");
    btn.disabled = true;
    const gone = viewing;
    API.deletePhoto(gone)
      .then(() => {
        photos = photos.filter((x) => x.id !== gone.id);
        viewer.close();
        renderLists();
      })
      .catch((err) => { say($("rm-viewer-status"), err.message, "error"); btn.disabled = false; });
  });
})();
