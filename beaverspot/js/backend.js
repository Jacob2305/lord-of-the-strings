/* ==========================================================
   BeaverSpot backend: accounts, reviews and room photos on Supabase.
   Load after js/supabase-config.js and js/site.js, before page scripts.

   - If supabase-config.js is empty, nothing is loaded from the network:
     BeaverAPI.configured is false, every call resolves to null / [] and
     pages show their "accounts are not set up yet" state.
   - Otherwise supabase-js is loaded from jsdelivr (pinned version) on first use.
   - Draws the account control in the site header (sign in / your name).

   Room ids in the database are "<building>-<room>", e.g. "nac-6313"
   (see supabase/schema.sql). Everything is on window.BeaverAPI.
   ========================================================== */
(function () {
  "use strict";

  const LIB = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js";
  const PHOTO_BUCKET = "room-photos";
  const AVATAR_BUCKET = "avatars";
  const cfg = window.BEAVERSPOT_SUPABASE || {};
  const configured = /^https:\/\/[^\s/]+/.test(cfg.url || "") && typeof cfg.anonKey === "string" && cfg.anonKey.length > 20;

  /* ---------------- client ---------------- */
  let clientPromise = null;
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.crossOrigin = "anonymous";
      s.onload = resolve;
      s.onerror = () => reject(new Error("could not load " + src));
      document.head.append(s);
    });
  }
  // Resolves to the Supabase client, or null if not configured / unreachable.
  function ready() {
    if (!configured) return Promise.resolve(null);
    if (!clientPromise) {
      clientPromise = (window.supabase ? Promise.resolve() : loadScript(LIB))
        .then(() => window.supabase.createClient(cfg.url.replace(/\/+$/, ""), cfg.anonKey, {
          auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
        }))
        .catch((err) => { console.warn("BeaverSpot accounts unavailable: " + err.message); return null; });
    }
    return clientPromise;
  }
  // like ready(), but rejects with a readable error when there is no backend
  function need() {
    return ready().then((sb) => {
      if (!sb) throw new Error(configured ? "Could not reach the accounts service. Check your connection and try again."
        : "Accounts are not set up on this site yet.");
      return sb;
    });
  }
  // Supabase returns { data, error }; turn that into a resolved value or a thrown Error
  function unwrap(res) {
    if (res.error) throw new Error(friendly(res.error));
    return res.data;
  }
  function friendly(err) {
    const m = (err && (err.message || err.error_description)) || String(err);
    if (/row-level security|permission denied/i.test(m)) return "You can only change your own posts. Try signing in again.";
    if (/foreign key/i.test(m)) return "This room is not in the database yet (run supabase/seed.sql).";
    if (/amenity_reports_shape/i.test(m)) return "One of those amenity values is not allowed. Check the seats number and hours.";
    if (/relation .*amenity_reports.* does not exist|Could not find the table/i.test(m)) return "Saving amenities is not set up yet (run supabase/schema.sql again).";
    if (/Failed to fetch|NetworkError/i.test(m)) return "Could not reach the server. Check your connection and try again.";
    return m;
  }

  /* ---------------- who is signed in ---------------- */
  // state: { status: "off" | "loading" | "signed-out" | "signed-in", user, profile, recovery }
  let state = { status: configured ? "loading" : "off", user: null, profile: null, recovery: false };
  const listeners = new Set();
  function emit(patch) {
    state = Object.assign({}, state, patch);
    listeners.forEach((cb) => { try { cb(state); } catch (e) { console.error(e); } });
  }
  // cb(state) now and on every change; returns an unsubscribe function
  function onAuth(cb) {
    listeners.add(cb);
    cb(state);
    return () => listeners.delete(cb);
  }

  function fetchProfile(sb, user) {
    return sb.from("profiles").select("id, display_name, avatar_url").eq("id", user.id).maybeSingle()
      .then((res) => res.data || { id: user.id, display_name: (user.email || "Student").split("@")[0], avatar_url: null })
      .catch(() => null);
  }
  let lastUserId = null;
  function setSession(sb, session, extra) {
    const user = session ? session.user : null;
    if (!user) { lastUserId = null; emit(Object.assign({ status: "signed-out", user: null, profile: null }, extra)); return; }
    const sameUser = user.id === lastUserId && state.profile;
    lastUserId = user.id;
    if (sameUser) { emit(Object.assign({ status: "signed-in", user }, extra)); return; }
    fetchProfile(sb, user).then((profile) => {
      if (lastUserId === user.id) emit(Object.assign({ status: "signed-in", user, profile }, extra));
    });
  }

  if (configured) {
    ready().then((sb) => {
      if (!sb) { emit({ status: "off", unreachable: true }); return; }
      sb.auth.onAuthStateChange((event, session) => {
        // don't call Supabase from inside this callback (it can deadlock): defer
        setTimeout(() => setSession(sb, session, event === "PASSWORD_RECOVERY" ? { recovery: true } : {}), 0);
      });
      sb.auth.getSession().then((res) => setSession(sb, res.data && res.data.session));
    });
  }

  function refreshProfile() {
    return ready().then((sb) => {
      if (!sb || !state.user) return null;
      return fetchProfile(sb, state.user).then((profile) => { emit({ profile }); return profile; });
    });
  }

  /* ---------------- auth actions ---------------- */
  const pageUrl = (file) => new URL(file, location.href).href.split("#")[0];

  function signUp(email, password, displayName) {
    return need().then((sb) => sb.auth.signUp({
      email, password,
      options: { data: { display_name: displayName }, emailRedirectTo: pageUrl("account.html") },
    })).then(unwrap).then((data) => ({ needsConfirm: !data.session }));
  }
  function signIn(email, password) {
    return need().then((sb) => sb.auth.signInWithPassword({ email, password })).then(unwrap);
  }
  function signInWithGoogle(next) {
    const back = pageUrl("account.html") + (next ? "?next=" + encodeURIComponent(next) : "");
    return need().then((sb) => sb.auth.signInWithOAuth({ provider: "google", options: { redirectTo: back } })).then(unwrap);
  }
  function signOut() {
    return need().then((sb) => sb.auth.signOut()).then(unwrap);
  }
  function sendPasswordReset(email) {
    return need().then((sb) => sb.auth.resetPasswordForEmail(email, { redirectTo: pageUrl("account.html") })).then(unwrap);
  }
  function updatePassword(password) {
    return need().then((sb) => sb.auth.updateUser({ password })).then(unwrap).then(() => emit({ recovery: false }));
  }

  /* ---------------- profile ---------------- */
  function updateProfile(fields) {
    return need().then((sb) => {
      if (!state.user) throw new Error("Sign in first.");
      return sb.from("profiles").update(fields).eq("id", state.user.id).select("id, display_name, avatar_url").single();
    }).then(unwrap).then((profile) => { emit({ profile }); return profile; });
  }

  // Avatar: shrunk to 256 px, uploaded to avatars/<uid>/<random>.jpg; the old one is removed.
  function uploadAvatar(file) {
    return need().then((sb) => {
      if (!state.user) throw new Error("Sign in first.");
      const uid = state.user.id;
      const old = state.profile && state.profile.avatar_url;
      const path = uid + "/" + randomId() + ".jpg";
      return shrinkImage(file, 256, 0.85)
        .then((blob) => sb.storage.from(AVATAR_BUCKET).upload(path, blob, { contentType: "image/jpeg", upsert: false }))
        .then(unwrap)
        .then(() => updateProfile({ avatar_url: sb.storage.from(AVATAR_BUCKET).getPublicUrl(path).data.publicUrl }))
        .then((profile) => {
          const oldPath = storagePathFromUrl(old, AVATAR_BUCKET);
          if (oldPath && oldPath.startsWith(uid + "/")) sb.storage.from(AVATAR_BUCKET).remove([oldPath]).catch(() => {});
          return profile;
        });
    });
  }
  function storagePathFromUrl(url, bucket) {
    const marker = "/storage/v1/object/public/" + bucket + "/";
    const i = url ? url.indexOf(marker) : -1;
    return i < 0 ? null : decodeURIComponent(url.slice(i + marker.length));
  }

  /* ---------------- ratings and reviews ---------------- */
  const roomKey = (building, room) => String(building).toLowerCase() + "-" + room;

  // Map of room id ("6313", without the building) -> { avg, count } for one building
  function ratingsFor(building) {
    return ready().then((sb) => {
      if (!sb) return new Map();
      const prefix = String(building).toLowerCase() + "-";
      return sb.from("room_ratings").select("room_id, review_count, avg_rating").like("room_id", prefix + "%")
        .then(unwrap)
        .then((rows) => new Map(rows.map((r) => [r.room_id.slice(prefix.length),
          { avg: parseFloat(r.avg_rating) || 0, count: r.review_count || 0 }])));
    });
  }

  const AUTHOR = "author:profiles(display_name, avatar_url)";
  // newest first; each { id, user_id, rating, comment, created_at, updated_at, author: { display_name, avatar_url } }
  function listReviews(building, room) {
    return ready().then((sb) => {
      if (!sb) return [];
      return sb.from("reviews").select("id, user_id, rating, comment, created_at, updated_at, " + AUTHOR)
        .eq("room_id", roomKey(building, room)).order("updated_at", { ascending: false }).limit(200)
        .then(unwrap);
    });
  }
  // one review per user per room: saving again edits it
  function saveReview(building, room, rating, comment) {
    return need().then((sb) => {
      if (!state.user) throw new Error("Sign in to leave a review.");
      return sb.from("reviews")
        .upsert({ room_id: roomKey(building, room), user_id: state.user.id, rating, comment },
          { onConflict: "room_id,user_id" })
        .select("id").single();
    }).then(unwrap);
  }
  function deleteReview(id) {
    return need().then((sb) => sb.from("reviews").delete().eq("id", id)).then(unwrap);
  }
  // the signed-in user's own reviews, for the account page
  function myReviews() {
    return ready().then((sb) => {
      if (!sb || !state.user) return [];
      return sb.from("reviews").select("id, room_id, rating, comment, updated_at")
        .eq("user_id", state.user.id).order("updated_at", { ascending: false }).then(unwrap);
    });
  }

  /* ---------------- amenity reports ---------------- */
  // Students' amenity updates, one row per user per room (see amenity_reports in
  // supabase/schema.sql). data holds only the fields that student filled in.

  // Every report for one building's rooms, oldest first:
  // [{ room (id without the building), user_id, data, updated_at }]
  function amenityReportsFor(building, room) {
    return ready().then((sb) => {
      if (!sb) return [];
      const prefix = String(building).toLowerCase() + "-";
      let q = sb.from("amenity_reports").select("room_id, user_id, data, updated_at");
      q = room === undefined ? q.like("room_id", prefix + "%") : q.eq("room_id", roomKey(building, room));
      return q.order("updated_at", { ascending: true }).limit(5000).then(unwrap)
        .then((rows) => rows.map((r) => ({ room: r.room_id.slice(prefix.length), user_id: r.user_id,
          data: r.data || {}, updated_at: r.updated_at })));
    }).catch((err) => { console.warn("Could not load amenity reports: " + err.message); return []; });
  }

  // File amenities for one room + that room's reports (oldest first) -> what to show.
  // Each student's report is one vote, and the file's value (checked in person)
  // is one more. Per field:
  //   outlets, wifi, noise: the average step on the scale, rounded
  //     (e.g. "quiet" + "loud" -> "moderate")
  //   capacity: the average, rounded to a whole seat
  //   anything else (hours, true/false): the newest value
  // Returns { info, reportCount, lastReport } (info is null when there is nothing at all).
  const SCALES = {
    outlets: ["none", "few", "some", "many", "every-seat"],
    wifi: ["none", "weak", "ok", "good", "excellent"],
    noise: ["silent", "quiet", "moderate", "loud"],
  };
  function mergeAmenities(fileInfo, reports) {
    const votes = [fileInfo || {}].concat(reports.map((r) => r.data || {}));
    const info = Object.assign({}, fileInfo || {});
    reports.forEach((r) => Object.assign(info, r.data));   // newest wins, then averaged below
    Object.keys(SCALES).forEach((k) => {
      const steps = votes.map((v) => SCALES[k].indexOf(v[k])).filter((i) => i >= 0);
      if (steps.length) info[k] = SCALES[k][Math.round(steps.reduce((a, b) => a + b, 0) / steps.length)];
    });
    const seats = votes.map((v) => v.capacity).filter((n) => Number.isInteger(n) && n >= 0);
    if (seats.length) info.capacity = Math.round(seats.reduce((a, b) => a + b, 0) / seats.length);
    const last = reports.length ? reports[reports.length - 1].updated_at : null;
    return { info: Object.keys(info).length ? info : null, reportCount: reports.length, lastReport: last };
  }

  // Save the signed-in user's report for a room (replaces their earlier one).
  // An empty data object deletes their report.
  function saveAmenityReport(building, room, data) {
    return need().then((sb) => {
      if (!state.user) throw new Error("Sign in to save amenities.");
      const key = roomKey(building, room);
      if (!Object.keys(data).length) {
        return sb.from("amenity_reports").delete().eq("room_id", key).eq("user_id", state.user.id).then(unwrap)
          .then(() => null);
      }
      return sb.from("amenity_reports")
        .upsert({ room_id: key, user_id: state.user.id, data }, { onConflict: "room_id,user_id" })
        .select("room_id, user_id, data, updated_at").single().then(unwrap);
    });
  }

  /* ---------------- photos ---------------- */
  // Set of room ids (without the building) that have at least one student photo
  function photoRoomsFor(building) {
    return ready().then((sb) => {
      if (!sb) return new Set();
      const prefix = String(building).toLowerCase() + "-";
      return sb.from("room_photos").select("room_id").like("room_id", prefix + "%").limit(5000)
        .then(unwrap)
        .then((rows) => new Set(rows.map((r) => r.room_id.slice(prefix.length))));
    });
  }
  // newest first; each also has .url (public link to the file)
  function listPhotos(building, room) {
    return ready().then((sb) => {
      if (!sb) return [];
      return sb.from("room_photos").select("id, user_id, storage_path, caption, created_at, " + AUTHOR)
        .eq("room_id", roomKey(building, room)).order("created_at", { ascending: false }).limit(100)
        .then(unwrap)
        .then((rows) => rows.map((p) => Object.assign(p, {
          url: sb.storage.from(PHOTO_BUCKET).getPublicUrl(p.storage_path).data.publicUrl,
        })));
    });
  }
  // file: a File from <input type=file>. Shrunk to 1600 px JPEG, then
  // uploaded to room-photos/<uid>/<room id>/<random>.jpg and recorded in room_photos.
  function uploadPhoto(building, room, file, caption) {
    return need().then((sb) => {
      if (!state.user) throw new Error("Sign in to add photos.");
      const key = roomKey(building, room);
      const path = state.user.id + "/" + key + "/" + randomId() + ".jpg";
      return shrinkImage(file, 1600, 0.82)
        .then((blob) => sb.storage.from(PHOTO_BUCKET).upload(path, blob, { contentType: "image/jpeg", upsert: false }))
        .then(unwrap)
        .then(() => sb.from("room_photos").insert({ room_id: key, user_id: state.user.id, storage_path: path, caption }).select("id").single())
        .then((res) => {
          if (res.error) {   // don't leave an orphan file behind
            sb.storage.from(PHOTO_BUCKET).remove([path]).catch(() => {});
            throw new Error(friendly(res.error));
          }
          return res.data;
        });
    });
  }
  function deletePhoto(photo) {
    return need().then((sb) => sb.from("room_photos").delete().eq("id", photo.id).select("id")
      .then(unwrap)
      .then((rows) => {
        if (!rows.length) throw new Error("You can only delete your own photos.");
        return sb.storage.from(PHOTO_BUCKET).remove([photo.storage_path]).catch(() => {});
      }));
  }

  /* ---------------- images ---------------- */
  function randomId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }
  const MAX_INPUT = 25 * 1024 * 1024;
  // Resize so the longest side is at most maxSide, re-encode as JPEG.
  // createImageBitmap applies the photo's EXIF rotation (phone pictures).
  function shrinkImage(file, maxSide, quality) {
    if (!file || !/^image\//.test(file.type)) return Promise.reject(new Error("Pick an image file (JPEG, PNG or WebP)."));
    if (file.size > MAX_INPUT) return Promise.reject(new Error("That image is over 25 MB. Pick a smaller one."));
    const decode = window.createImageBitmap
      ? createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => decodeWithImg(file))
      : decodeWithImg(file);
    return decode.then((img) => {
      const w = img.width, h = img.height;
      const scale = Math.min(1, maxSide / Math.max(w, h));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";   // transparent PNGs get a white background, not black
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      if (img.close) img.close();
      return new Promise((resolve, reject) => canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("Could not process that image."))), "image/jpeg", quality));
    });
  }
  function decodeWithImg(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Could not read that image. Try a JPEG or PNG.")); };
      img.src = url;
    });
  }

  /* ---------------- shared bits for pages ---------------- */
  // round avatar: the picture if there is a safe https one, else the first letter
  function avatar(profile, size) {
    const name = (profile && profile.display_name) || "?";
    const box = document.createElement("span");
    box.className = "avatar";
    if (size) box.style.setProperty("--avatar-size", size + "px");
    box.setAttribute("aria-hidden", "true");
    const url = profile && profile.avatar_url;
    if (url && /^https:\/\//.test(url)) {
      const img = document.createElement("img");
      img.alt = "";
      img.src = url;
      img.referrerPolicy = "no-referrer";
      img.addEventListener("error", () => { img.remove(); box.textContent = initial(name); }, { once: true });
      box.append(img);
    } else {
      box.textContent = initial(name);
    }
    return box;
  }
  const initial = (name) => (Array.from(name.trim())[0] || "?").toUpperCase();

  function stars(n) {
    const full = Math.round(n);
    return "★".repeat(full) + "☆".repeat(5 - full);
  }
  function formatDate(iso) {
    const d = new Date(iso);
    return isNaN(d) ? "" : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }
  // account.html link that comes back to this page (or `next`) after signing in
  function signInHref(next) {
    // keep a route (#/nac/6/6313) but not other hashes such as #main
    const hash = location.hash.slice(0, 2) === "#/" ? location.hash : "";
    const back = next || (location.pathname.split("/").pop() || "index.html") + location.search + hash;
    return "account.html?next=" + encodeURIComponent(back);
  }
  // only follow same-site relative links after sign-in (no open redirects)
  function safeNext(next) {
    if (!next) return null;
    try {
      const u = new URL(next, location.href);
      if (u.origin !== location.origin || /account\.html$/.test(u.pathname)) return null;
      return u.href;
    } catch (_) { return null; }
  }

  /* ---------------- header control ---------------- */
  function mountHeader() {
    const slot = document.getElementById("site-account");
    if (!slot) return;
    const onAccountPage = document.body.getAttribute("data-page") === "account";
    onAuth((st) => {
      if (st.status === "loading") { slot.replaceChildren(); slot.setAttribute("aria-busy", "true"); return; }
      slot.removeAttribute("aria-busy");
      if (st.status === "signed-in") {
        const p = st.profile || { display_name: "Account" };
        const a = document.createElement("a");
        a.className = "site-account__me";
        a.href = "account.html";
        if (onAccountPage) a.setAttribute("aria-current", "page");
        a.setAttribute("aria-label", "Your account (" + p.display_name + ")");
        const name = document.createElement("span");
        name.className = "site-account__name";
        name.textContent = p.display_name;
        a.append(avatar(p, 30), name);
        slot.replaceChildren(a);
      } else {
        const a = document.createElement("a");
        a.className = "site-account__in";
        a.href = onAccountPage ? "account.html" : signInHref();
        if (onAccountPage) a.setAttribute("aria-current", "page");
        a.textContent = "Sign in";
        slot.replaceChildren(a);
      }
    });
  }

  window.BeaverAPI = {
    configured, ready, onAuth, current: () => state,
    signUp, signIn, signInWithGoogle, signOut, sendPasswordReset, updatePassword,
    updateProfile, uploadAvatar, refreshProfile,
    ratingsFor, listReviews, saveReview, deleteReview, myReviews,
    amenityReportsFor, mergeAmenities, saveAmenityReport,
    listPhotos, photoRoomsFor, uploadPhoto, deletePhoto, shrinkImage,
    avatar, stars, formatDate, signInHref, safeNext, googleAuth: !!cfg.googleAuth,
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mountHeader);
  else mountHeader();
})();
