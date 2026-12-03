/* ==========================================================
   Typed copy of js/reviews.js (the page loads the .js file).
   Keep the two in step; see reviews.js for what this does.
   ========================================================== */

interface Review {
  rating: number;     // 1-5, 0 = none
  comment: string;
  author: string;
  date: string;       // "YYYY-MM-DD" (local) or a formatted date (Supabase), "" for old saves
  mine?: boolean;     // the signed-in user's own review (Supabase only)
}

interface FloorReady { building: string; floor: string; roomIds: string[]; }
interface RoomChange { building: string; floor: string; roomId: string | null; name: string; }

interface SiteStore {
  get(key: string): string | null;
  set(key: string, value: string): boolean;
  remove(key: string): void;
}

// what js/backend.js puts on window.BeaverAPI (only the parts used here)
interface Profile { display_name: string; avatar_url: string | null; }
interface AuthState {
  status: "off" | "loading" | "signed-out" | "signed-in";
  user: { id: string; email?: string } | null;
  profile: Profile | null;
  unreachable?: boolean;
}
interface DbReview {
  id: number;
  user_id: string;
  rating: number;
  comment: string;
  created_at: string;
  updated_at: string;
  author: Profile | null;
}
interface BeaverAPI {
  configured: boolean;
  current(): AuthState;
  onAuth(cb: (st: AuthState) => void): () => void;
  listReviews(building: string, room: string): Promise<DbReview[]>;
  saveReview(building: string, room: string, rating: number, comment: string): Promise<unknown>;
  deleteReview(id: number): Promise<unknown>;
  ratingsFor(building: string): Promise<Map<string, { avg: number; count: number }>>;
  formatDate(iso: string): string;
  signInHref(next?: string): string;
}

declare global {
  interface Window {
    BeaverSite: { store: SiteStore };
    BeaverAPI?: BeaverAPI;
    BeaverFloor?: { ready: FloorReady | null; room: RoomChange | null };
  }
}

(function () {
  const store = window.BeaverSite.store;
  const API = window.BeaverAPI;
  const remote = !!(API && API.configured);
  const PREFIX = "beaverspot_reviews:";
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const list = $<HTMLUListElement>("fp-reviews-list");
  const empty = $<HTMLParagraphElement>("fp-reviews-empty");
  const avgEl = $<HTMLParagraphElement>("fp-reviews-avg");
  const adder = $<HTMLDetailsElement>("fp-add-review");
  const form = $<HTMLFormElement>("fp-review-form");
  const text = $<HTMLTextAreaElement>("review-text");
  const status = $<HTMLParagraphElement>("fp-review-status");
  const submitBtn = $<HTMLButtonElement>("fp-review-submit");
  const deleteBtn = $<HTMLButtonElement>("fp-review-delete");
  const signIn = $<HTMLParagraphElement>("fp-review-signin");
  const signInLink = $<HTMLAnchorElement>("fp-review-signin-link");
  const roomLink = $<HTMLAnchorElement>("fp-room-link");
  const EMPTY_TEXT = empty.textContent || "";

  let floor: FloorReady | null = null;
  let room: RoomChange | null = null;
  let auth: AuthState | null = remote && API ? API.current() : null;
  let own: DbReview | null = null;
  let request = 0;

  /* ---------------- localStorage store ---------------- */
  const keyFor = (building: string, roomId: string): string => PREFIX + building + ":" + roomId;

  function read(key: string): Review[] {
    let raw: unknown;
    try { raw = JSON.parse(store.get(key) || "[]"); } catch (_) { raw = []; }
    if (!Array.isArray(raw)) return [];
    return raw.filter((r): r is Record<string, unknown> => !!r && typeof r === "object").map((r) => ({
      rating: Math.min(5, Math.max(0, parseInt(String(r.rating != null ? r.rating : r.vibe), 10) || 0)),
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

  /* ---------------- drawing ---------------- */
  function stars(n: number): string {
    const full = Math.round(n);
    return "★".repeat(full) + "☆".repeat(5 - full);
  }

  function card(r: Review): HTMLLIElement {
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
      body.textContent = r.comment;
      li.append(body);
    }
    return li;
  }

  function showList(reviews: Review[]): void {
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

  function showMessage(message: string): void {
    list.replaceChildren();
    list.hidden = true;
    avgEl.hidden = true;
    empty.hidden = false;
    empty.textContent = message;
  }

  /* ---------------- the open room ---------------- */
  function showRoom(): void {
    const id = room && room.roomId;
    roomLink.hidden = !id;
    if (room && id) roomLink.href = "room.html?building=" + encodeURIComponent(room.building) + "&room=" + encodeURIComponent(id);
    if (!room || !id) { showList([]); return; }
    if (!remote || !API) { showList(read(keyFor(room.building, id))); return; }

    const mine = ++request;
    if (auth && auth.status === "off") { showForm(); return; }
    own = null;
    fillForm();
    showMessage("Loading reviews…");
    API.listReviews(room.building, id).then((rows) => {
      if (mine !== request) return;
      const uid = auth && auth.user ? auth.user.id : null;
      own = rows.find((r) => r.user_id === uid) || null;
      fillForm();
      rows.sort((a, b) => (b === own ? 1 : 0) - (a === own ? 1 : 0));
      showList(rows.map((r) => ({
        rating: r.rating,
        comment: r.comment,
        author: (r.author && r.author.display_name) || "Student",
        date: API.formatDate(r.updated_at || r.created_at),
        mine: r === own,
      })));
    }).catch((err: Error) => {
      if (mine === request) showMessage("Could not load reviews: " + err.message);
    });
  }

  /* ---------------- the form: who can post ---------------- */
  function showForm(): void {
    if (!remote || !API) { adder.hidden = false; signIn.hidden = true; return; }
    const st = auth ? auth.status : "loading";
    adder.hidden = st !== "signed-in";
    signIn.hidden = st !== "signed-out";
    if (st === "off") showMessage("Reviews can’t load right now: the accounts service is unreachable.");
    signInLink.href = API.signInHref();
  }

  function fillForm(): void {
    if (!remote) return;
    form.reset();
    if (own) {
      const star = form.querySelector<HTMLInputElement>('input[name="rating"][value="' + own.rating + '"]');
      if (star) star.checked = true;
      text.value = own.comment;
    }
    submitBtn.textContent = own ? "Update My Review" : "Submit Review";
    deleteBtn.hidden = !own;
  }

  /* ---------------- highlight rooms that have reviews ---------------- */
  function highlight(): void {
    if (!floor) return;
    const f = floor;
    const apply = (has: (id: string) => boolean) => f.roomIds.forEach((id) => {
      const sel = '[data-room="' + CSS.escape(id) + '"]';
      document.querySelectorAll("#fp-svg .fp-room" + sel + ", #fp-list li" + sel)
        .forEach((n) => n.classList.toggle("has-reviews", has(id)));
    });
    if (!remote || !API) { apply((id) => read(keyFor(f.building, id)).length > 0); return; }
    API.ratingsFor(f.building)
      .then((ratings) => apply((id) => (ratings.get(id) || { count: 0 }).count > 0))
      .catch((err: Error) => console.warn("Could not load ratings: " + err.message));
  }

  /* ---------------- leave a review ---------------- */
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!room || !room.roomId) return;
    const picked = form.querySelector<HTMLInputElement>('input[name="rating"]:checked');
    const comment = text.value.trim();
    if (!picked || !comment) { status.textContent = "Pick a rating and write a comment."; return; }

    if (remote && API) {
      submitBtn.disabled = true;
      status.textContent = "Saving…";
      API.saveReview(room.building, room.roomId, Number(picked.value), comment)
        .then(() => { status.textContent = "Thanks! Your review is posted."; showRoom(); highlight(); })
        .catch((err: Error) => { status.textContent = err.message; })
        .finally(() => { submitBtn.disabled = false; });
      return;
    }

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

  deleteBtn.addEventListener("click", () => {
    if (!remote || !API || !own || !room || !window.confirm("Delete your review of " + room.name + "?")) return;
    deleteBtn.disabled = true;
    API.deleteReview(own.id)
      .then(() => { status.textContent = "Your review was deleted."; showRoom(); highlight(); })
      .catch((err: Error) => { status.textContent = err.message; })
      .finally(() => { deleteBtn.disabled = false; });
  });

  /* ---------------- follow floor.js and sign-in ---------------- */
  function onFloor(f: FloorReady): void { floor = f; if (!remote) migrateOldKeys(f); highlight(); }
  function onRoom(r: RoomChange): void { room = r; status.textContent = ""; showRoom(); }

  showForm();
  if (remote && API) {
    API.onAuth((st) => {
      const was = auth && auth.user ? auth.user.id : null;
      auth = st;
      showForm();
      if (room && room.roomId && was !== (st.user ? st.user.id : null) && st.status !== "loading") showRoom();
    });
  }
  document.addEventListener("beaverspot:floorready", (e) => onFloor((e as CustomEvent<FloorReady>).detail));
  document.addEventListener("beaverspot:roomchange", (e) => onRoom((e as CustomEvent<RoomChange>).detail));
  const already = window.BeaverFloor;
  if (already && already.ready) onFloor(already.ready);
  if (already && already.room) onRoom(already.room);
})();

export {};
