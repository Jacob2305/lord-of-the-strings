/* ==========================================================
   Typed copy of js/reviews.js (the page loads the .js file).
   Keep the two in step; see reviews.js for what this does.
   ========================================================== */

interface Review {
  rating: number;     // 1-5, 0 = none
  comment: string;
  author: string;
  date: string;       // "YYYY-MM-DD", or "" for old saves
}

interface FloorReady { building: string; floor: string; roomIds: string[]; }
interface RoomChange { building: string; floor: string; roomId: string | null; name: string; }

interface SiteStore {
  get(key: string): string | null;
  set(key: string, value: string): boolean;
  remove(key: string): void;
}

declare global {
  interface Window {
    BeaverSite: { store: SiteStore };
    BeaverFloor?: { ready: FloorReady | null; room: RoomChange | null };
  }
}

(function () {
  const store = window.BeaverSite.store;
  const PREFIX = "beaverspot_reviews:";
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const list = $<HTMLUListElement>("fp-reviews-list");
  const empty = $<HTMLParagraphElement>("fp-reviews-empty");
  const form = $<HTMLFormElement>("fp-review-form");
  const text = $<HTMLTextAreaElement>("review-text");
  const status = $<HTMLParagraphElement>("fp-review-status");

  let floor: FloorReady | null = null;
  let room: RoomChange | null = null;

  const keyFor = (building: string, roomId: string) => PREFIX + building + ":" + roomId;

  function read(key: string): Review[] {
    let raw: unknown;
    try { raw = JSON.parse(store.get(key) || "[]"); } catch { raw = []; }
    if (!Array.isArray(raw)) return [];
    return raw.filter((r) => r && typeof r === "object").map((r: any) => ({
      rating: Math.min(5, Math.max(0, parseInt(r.rating != null ? r.rating : r.vibe, 10) || 0)),
      comment: String(r.comment || ""),
      author: String(r.author || "Student"),
      date: typeof r.date === "string" ? r.date : "",
    }));
  }

  function migrateOldKeys(f: FloorReady): void {
    f.roomIds.forEach((id) => {
      const shown = id.replace(/^(\d+)-(\d+)$/, "$1–$2");
      const old = "reviews_" + (id.includes("-") ? "Rooms " : "Room ") + shown;
      const oldReviews = read(old);
      if (!oldReviews.length) return;
      const key = keyFor(f.building, id);
      if (store.set(key, JSON.stringify(read(key).concat(oldReviews)))) store.remove(old);
    });
  }

  const stars = (n: number) => "★".repeat(n) + "☆".repeat(5 - n);

  function card(r: Review): HTMLLIElement {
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
    body.textContent = r.comment;
    head.append(author, rating);
    li.append(head, body);
    return li;
  }

  function showRoom(): void {
    const reviews = room && room.roomId ? read(keyFor(room.building, room.roomId)) : [];
    list.replaceChildren(...reviews.map(card));
    list.hidden = !reviews.length;
    empty.hidden = !!reviews.length;
  }

  function highlight(): void {
    if (!floor) return;
    const f = floor;
    f.roomIds.forEach((id) => {
      const has = read(keyFor(f.building, id)).length > 0;
      const sel = '[data-room="' + CSS.escape(id) + '"]';
      document.querySelectorAll("#fp-svg .fp-room" + sel + ", #fp-list li" + sel)
        .forEach((n) => n.classList.toggle("has-reviews", has));
    });
  }

  form.addEventListener("submit", (e: Event) => {
    e.preventDefault();
    if (!room || !room.roomId) return;
    const picked = form.querySelector<HTMLInputElement>('input[name="rating"]:checked');
    const comment = text.value.trim();
    if (!picked || !comment) { status.textContent = "Pick a rating and write a comment."; return; }

    const key = keyFor(room.building, room.roomId);
    const review: Review = { rating: Number(picked.value), comment, author: "Student",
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

  function onFloor(f: FloorReady): void { floor = f; migrateOldKeys(f); highlight(); }
  function onRoom(r: RoomChange): void { room = r; status.textContent = ""; showRoom(); }

  document.addEventListener("beaverspot:floorready", (e) => onFloor((e as CustomEvent<FloorReady>).detail));
  document.addEventListener("beaverspot:roomchange", (e) => onRoom((e as CustomEvent<RoomChange>).detail));
  const already = window.BeaverFloor;
  if (already && already.ready) onFloor(already.ready);
  if (already && already.room) onRoom(already.room);
})();

export {};
