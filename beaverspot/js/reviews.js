/* ==========================================================
   Student reviews on the floor page (floor.html).
   - Shows and saves reviews for the selected room. Front end only: reviews
     live in this browser's localStorage, one key per room:
       beaverspot_reviews:<building>:<room id>   e.g. beaverspot_reviews:nac:6313
   - Rooms with reviews get a highlight on the map and in the room list.
   Follows js/floor.js through its "beaverspot:floorready" and
   "beaverspot:roomchange" events (see the top of floor.js).
   reviews.ts is the typed copy of this file: keep the two in step.
   ========================================================== */
(function () {
  "use strict";

  const store = window.BeaverSite.store;
  const PREFIX = "beaverspot_reviews:";
  const $ = (id) => document.getElementById(id);
  const list = $("fp-reviews-list");
  const empty = $("fp-reviews-empty");
  const form = $("fp-review-form");
  const text = $("review-text");
  const status = $("fp-review-status");

  let floor = null;   // { building, floor, roomIds }
  let room = null;    // { building, floor, roomId, name } of the open room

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

  /* ---------------- the open room's reviews ---------------- */
  function stars(n) {
    return "★".repeat(n) + "☆".repeat(5 - n);
  }

  function card(r) {
    const li = document.createElement("li");
    li.className = "review-card";
    const head = document.createElement("div");
    head.className = "review-header";
    const author = document.createElement("span");
    author.className = "review-author";
    author.textContent = r.author + (r.date ? " · " + r.date : "");
    const rating = document.createElement("span");
    rating.className = "review-rating";
    rating.textContent = r.rating ? stars(r.rating) : "No rating";
    if (r.rating) rating.setAttribute("aria-label", r.rating + " out of 5 stars");
    const body = document.createElement("p");
    body.className = "review-text";
    body.textContent = r.comment;   // textContent, never innerHTML: comments are user input
    head.append(author, rating);
    li.append(head, body);
    return li;
  }

  function showRoom() {
    const reviews = room && room.roomId ? read(keyFor(room.building, room.roomId)) : [];
    list.replaceChildren(...reviews.map(card));
    list.hidden = !reviews.length;
    empty.hidden = !!reviews.length;
  }

  /* ---------------- highlight rooms that have reviews ---------------- */
  function highlight() {
    if (!floor) return;
    floor.roomIds.forEach((id) => {
      const has = read(keyFor(floor.building, id)).length > 0;
      const sel = '[data-room="' + CSS.escape(id) + '"]';
      document.querySelectorAll("#fp-svg .fp-room" + sel + ", #fp-list li" + sel)
        .forEach((n) => n.classList.toggle("has-reviews", has));
    });
  }

  /* ---------------- leave a review ---------------- */
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!room || !room.roomId) return;
    const picked = form.querySelector('input[name="rating"]:checked');
    const comment = text.value.trim();
    if (!picked || !comment) { status.textContent = "Pick a rating and write a comment."; return; }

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

  /* ---------------- follow floor.js ---------------- */
  function onFloor(f) {
    floor = f;
    migrateOldKeys(f);
    highlight();
  }
  function onRoom(r) {
    room = r;
    status.textContent = "";
    showRoom();
  }

  document.addEventListener("beaverspot:floorready", (e) => onFloor(e.detail));
  document.addEventListener("beaverspot:roomchange", (e) => onRoom(e.detail));
  // in case floor.js got there before this script was listening
  const already = window.BeaverFloor || {};
  if (already.ready) onFloor(already.ready);
  if (already.room) onRoom(already.room);
})();
