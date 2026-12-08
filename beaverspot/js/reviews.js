/* ==========================================================
   Student reviews on the floor page (floor.html).
   Two places to keep them, picked once when the page loads:
   - Supabase (js/backend.js), when js/supabase-config.js is filled in:
     everyone sees everyone's reviews; posting needs a signed-in account;
     one review per person per room (posting again edits it).
   - Otherwise this browser's localStorage, one key per room, as before:
       beaverspot_reviews:<building>:<room id>   e.g. beaverspot_reviews:nac:6313
   Either way, rooms with reviews get a highlight on the map and in the room
   list, and the details panel links to the room's own page (room.html).
   Follows js/floor.js through its "beaverspot:floorready" and
   "beaverspot:roomchange" events (see the top of floor.js).
   reviews.ts is the typed copy of this file: keep the two in step.
   ========================================================== */
(function () {
  "use strict";

  const store = window.BeaverSite.store;
  const API = window.BeaverAPI;
  const remote = !!(API && API.configured);
  const PREFIX = "beaverspot_reviews:";
  const $ = (id) => document.getElementById(id);
  const list = $("fp-reviews-list");
  const empty = $("fp-reviews-empty");
  const avgEl = $("fp-reviews-avg");
  const adder = $("fp-add-review");
  const form = $("fp-review-form");
  const text = $("review-text");
  const status = $("fp-review-status");
  const submitBtn = $("fp-review-submit");
  const deleteBtn = $("fp-review-delete");
  const signIn = $("fp-review-signin");
  const signInLink = $("fp-review-signin-link");
  const roomLink = $("fp-room-link");
  const photoAdder = $("fp-add-photo");
  const photoForm = $("fp-photo-form");
  const photoFile = $("fp-photo-file");
  const photoCaption = $("fp-photo-caption");
  const photoPreview = $("fp-photo-preview");
  const photoStatus = $("fp-photo-status");
  const photoBtn = $("fp-photo-submit");
  const EMPTY_TEXT = empty.textContent;

  let floor = null;   // { building, floor, roomIds }
  let room = null;    // { building, floor, roomId, name } of the open room
  let auth = remote ? API.current() : null;
  let own = null;     // the signed-in user's review of the open room (Supabase only)
  let request = 0;    // ignore answers for a room that is no longer open

  /* ---------------- localStorage store ---------------- */
  const keyFor = (building, roomId) => PREFIX + building + ":" + roomId;

  // A review is { rating: 1-5, comment, author, date }. Older saves stored the
  // rating as text ("5 ★") under "vibe"; read those too.
  function read(key) {
    let raw;
    try { raw = JSON.parse(store.get(key) || "[]"); } catch (_) { raw = []; }
    if (!Array.isArray(raw)) return [];
    return raw.filter((r) => r && typeof r === "object").map((r) => ({
      rating: Math.min(5, Math.max(0, parseInt(r.rating != null ? r.rating : r.vibe, 10) || 0)),
      comment: String(r.comment || ""),
      author: String(r.author || "Student"),
      date: typeof r.date === "string" ? r.date : "",
    }));
  }

  // The first version keyed reviews by the details title ("reviews_Room 6313").
  // Move those to the new keys once, so nothing already written is lost.
  function migrateOldKeys(f) {
    f.roomIds.forEach((id) => {
      const shown = id.replace(/^(\d+)-(\d+)$/, "$1–$2");
      const old = "reviews_" + (id.includes("-") ? "Rooms " : "Room ") + shown;
      const oldReviews = read(old);
      if (!oldReviews.length) return;
      const key = keyFor(f.building, id);
      if (store.set(key, JSON.stringify(read(key).concat(oldReviews)))) store.remove(old);
    });
  }

  /* ---------------- drawing ---------------- */
  function stars(n) {
    const full = Math.round(n);
    return "★".repeat(full) + "☆".repeat(5 - full);
  }

  // r: { rating, comment, author, date, mine }
  function card(r) {
    const li = document.createElement("li");
    li.className = "review-card" + (r.mine ? " is-mine" : "");
    const head = document.createElement("div");
    head.className = "review-header";
    const author = document.createElement("span");
    author.className = "review-author";
    author.textContent = r.author + (r.mine ? " (you)" : "") + (r.date ? " · " + r.date : "");
    const rating = document.createElement("span");
    rating.className = "review-rating";
    rating.textContent = r.rating ? stars(r.rating) : "No rating";
    if (r.rating) rating.setAttribute("aria-label", r.rating + " out of 5 stars");
    head.append(author, rating);
    li.append(head);
    if (r.comment) {
      const body = document.createElement("p");
      body.className = "review-text";
      body.textContent = r.comment;   // textContent, never innerHTML: comments are user input
      li.append(body);
    }
    // the amenities this student reported for the room (amenity_reports)
    const amen = window.BeaverAmenities && window.BeaverAmenities.summary(r.amenities);
    if (amen) li.append(amen);
    return li;
  }

  function showList(reviews) {
    list.replaceChildren(...reviews.map(card));
    list.hidden = !reviews.length;
    empty.hidden = !!reviews.length;
    empty.textContent = EMPTY_TEXT;
    const rated = reviews.filter((r) => r.rating);
    if (rated.length) {
      const avg = rated.reduce((s, r) => s + r.rating, 0) / rated.length;
      avgEl.textContent = stars(avg) + " " + avg.toFixed(1) + " average from " + rated.length + (rated.length === 1 ? " review" : " reviews");
    }
    avgEl.hidden = !rated.length;
  }

  function showMessage(message) {
    list.replaceChildren();
    list.hidden = true;
    avgEl.hidden = true;
    empty.hidden = false;
    empty.textContent = message;
  }

  /* ---------------- the open room ---------------- */
  function showRoom() {
    const id = room && room.roomId;
    roomLink.hidden = !id;
    if (id) roomLink.href = "room.html?building=" + encodeURIComponent(room.building) + "&room=" + encodeURIComponent(id);
    if (!id) { showList([]); return; }
    if (!remote) { showList(read(keyFor(room.building, id))); return; }

    const mine = ++request;
    if (auth && auth.status === "off") { showForm(); return; }   // service unreachable
    own = null;
    fillForm();
    showMessage("Loading reviews…");
    const reportsP = API.amenityReportsFor(room.building, id).catch(() => []);
    Promise.all([API.listReviews(room.building, id), reportsP]).then(([rows, reports]) => {
      const byUser = new Map(reports.map((x) => [x.user_id, x.data]));
      if (mine !== request) return;
      const uid = auth && auth.user ? auth.user.id : null;
      own = rows.find((r) => r.user_id === uid) || null;
      fillForm();
      // your own review first
      rows.sort((a, b) => (b === own ? 1 : 0) - (a === own ? 1 : 0));
      showList(rows.map((r) => ({
        rating: r.rating,
        comment: r.comment,
        author: (r.author && r.author.display_name) || "Student",
        date: API.formatDate(r.updated_at || r.created_at),
        mine: r === own,
        amenities: byUser.get(r.user_id) || null,
      })));
    }).catch((err) => {
      if (mine === request) showMessage("Could not load reviews: " + err.message);
    });
  }

  /* ---------------- the form: who can post ---------------- */
  function showForm() {
    if (!remote) { adder.hidden = false; signIn.hidden = true; return; }
    const st = auth ? auth.status : "loading";
    adder.hidden = st !== "signed-in";
    photoAdder.hidden = st !== "signed-in";   // uploads need Supabase and a sign-in
    signIn.hidden = st !== "signed-out";
    if (st === "off") showMessage("Reviews can’t load right now: the accounts service is unreachable.");
    // come back to this floor and room after signing in
    signInLink.href = API.signInHref();
  }

  // prefill with your own review, so posting again edits it
  function fillForm() {
    if (!remote) return;
    form.reset();
    if (own) {
      const star = form.querySelector('input[name="rating"][value="' + own.rating + '"]');
      if (star) star.checked = true;
      text.value = own.comment;
    }
    submitBtn.textContent = own ? "Update My Review" : "Submit Review";
    deleteBtn.hidden = !own;
  }

  /* ---------------- highlight rooms that have reviews ---------------- */
  function highlight() {
    if (!floor) return;
    const f = floor;
    const apply = (has) => f.roomIds.forEach((id) => {
      const sel = '[data-room="' + CSS.escape(id) + '"]';
      document.querySelectorAll("#fp-svg .fp-room" + sel + ", #fp-list li" + sel)
        .forEach((n) => n.classList.toggle("has-reviews", has(id)));
    });
    if (!remote) { apply((id) => read(keyFor(f.building, id)).length > 0); return; }
    API.ratingsFor(f.building)
      .then((ratings) => apply((id) => (ratings.get(id) || { count: 0 }).count > 0))
      .catch((err) => console.warn("Could not load ratings: " + err.message));
  }

  /* ---------------- leave a review ---------------- */
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!room || !room.roomId) return;
    const picked = form.querySelector('input[name="rating"]:checked');
    const comment = text.value.trim();
    if (!picked || !comment) { status.textContent = "Pick a rating and write a comment."; return; }

    if (remote) {
      submitBtn.disabled = true;
      status.textContent = "Saving…";
      // the review first, then the amenities set in the same form (js/floor.js)
      const saveAmenities = (window.BeaverFloor && window.BeaverFloor.saveAmenities) || (() => Promise.resolve(false));
      let posted = false;
      API.saveReview(room.building, room.roomId, Number(picked.value), comment)
        .then(() => { posted = true; return saveAmenities(); })
        .then((amen) => {
          status.textContent = amen ? "Thanks! Your review and amenity updates are posted." : "Thanks! Your review is posted.";
          showRoom(); highlight();
        })
        .catch((err) => {
          if (!posted) { status.textContent = err.message; return; }
          status.textContent = "Your review is posted, but the amenities did not save: " +
            err.message + " Submit again to retry.";
          showRoom(); highlight();
        })
        .finally(() => { submitBtn.disabled = false; });
      return;
    }

    const key = keyFor(room.building, room.roomId);
    const review = { rating: Number(picked.value), comment, author: "Student",
      date: new Date().toISOString().slice(0, 10) };
    if (!store.set(key, JSON.stringify([review].concat(read(key))))) {
      status.textContent = "Could not save: this browser is blocking site storage.";
      return;
    }
    form.reset();
    status.textContent = "Thanks! Your review is saved in this browser.";
    showRoom();
    highlight();
  });

  deleteBtn.addEventListener("click", () => {
    if (!remote || !own || !window.confirm("Delete your review of " + room.name + "?")) return;
    deleteBtn.disabled = true;
    API.deleteReview(own.id)
      .then(() => { status.textContent = "Your review was deleted."; showRoom(); highlight(); })
      .catch((err) => { status.textContent = err.message; })
      .finally(() => { deleteBtn.disabled = false; });
  });

  /* ---------------- add a photo (Supabase Storage) ---------------- */
  let previewUrl = null;
  function clearPhotoForm() {
    photoForm.reset();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    photoPreview.hidden = true;
    photoPreview.removeAttribute("src");
  }
  photoFile.addEventListener("change", () => {
    const f = photoFile.files && photoFile.files[0];
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    photoPreview.hidden = true;
    photoStatus.textContent = "";
    if (!f) return;
    if (!/^image\//.test(f.type)) { photoStatus.textContent = "That isn’t an image file."; return; }
    previewUrl = URL.createObjectURL(f);
    photoPreview.src = previewUrl;
    photoPreview.hidden = false;
  });
  photoForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!remote || !room || !room.roomId) return;
    const f = photoFile.files && photoFile.files[0];
    if (!f) { photoStatus.textContent = "Choose a photo first."; return; }
    if (!/^image\//.test(f.type)) { photoStatus.textContent = "That isn’t an image file."; return; }
    const forRoom = room;
    photoBtn.disabled = true;
    photoStatus.textContent = "Shrinking and uploading…";
    API.uploadPhoto(forRoom.building, forRoom.roomId, f, photoCaption.value.trim())
      .then(() => {
        if (room !== forRoom) return;
        clearPhotoForm();
        photoStatus.textContent = "Photo added. Thanks!";
        const fl = window.BeaverFloor;
        if (fl && fl.refreshPhotos) fl.refreshPhotos();
      })
      .catch((err) => { photoStatus.textContent = "Could not upload: " + err.message; })
      .finally(() => { photoBtn.disabled = false; });
  });

  /* ---------------- follow floor.js and sign-in ---------------- */
  function onFloor(f) {
    floor = f;
    if (!remote) migrateOldKeys(f);
    highlight();
  }
  function onRoom(r) {
    room = r;
    status.textContent = "";
    clearPhotoForm();
    photoStatus.textContent = "";
    showRoom();
  }

  showForm();
  if (remote) {
    API.onAuth((st) => {
      const was = auth && auth.user ? auth.user.id : null;
      auth = st;
      showForm();
      // signed in or out: reload so "(you)" and the prefilled form are right
      if (room && room.roomId && was !== (st.user ? st.user.id : null) && st.status !== "loading") showRoom();
    });
  }
  document.addEventListener("beaverspot:floorready", (e) => onFloor(e.detail));
  document.addEventListener("beaverspot:roomchange", (e) => onRoom(e.detail));
  // in case floor.js got there before this script was listening
  const already = window.BeaverFloor || {};
  if (already.ready) onFloor(already.ready);
  if (already.room) onRoom(already.room);
})();
