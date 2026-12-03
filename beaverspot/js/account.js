/* ==========================================================
   Account page (account.html[?next=<page to return to>])
   Sign in, create an account, reset a password, edit your profile.
   All the Supabase calls are in js/backend.js (window.BeaverAPI).
   ========================================================== */
(function () {
  "use strict";

  const S = window.BeaverSite;
  const API = window.BeaverAPI;
  const $ = (id) => document.getElementById(id);
  const main = $("main");
  const next = API.safeNext(S.params().get("next"));
  const panels = ["acct-off", "acct-out", "acct-recovery", "acct-in"];

  S.setCrumbs([{ label: "Home", href: "index.html" }, { label: "Account" }]);

  function show(id) {
    $("acct-loading").hidden = !!id;
    panels.forEach((p) => { $(p).hidden = p !== id; });
    main.toggleAttribute("aria-busy", !id);
  }
  function say(el, text, kind) {
    el.textContent = text || "";
    el.classList.toggle("is-error", kind === "error");
    el.classList.toggle("is-ok", kind === "ok");
  }
  // disable the form's buttons while a request runs; returns a "done" function
  function busy(form) {
    const buttons = form.querySelectorAll("button");
    buttons.forEach((b) => { b.disabled = true; });
    return () => buttons.forEach((b) => { b.disabled = false; });
  }
  const emailOk = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

  /* ---------------- which panel ---------------- */
  let shownUser = null;
  API.onAuth((st) => {
    if (st.status === "loading") return show(null);
    if (st.status === "off") {
      if (st.unreachable) {
        $("acct-off-title").textContent = "Accounts are unavailable right now";
        $("acct-off-text").textContent = "We couldn’t reach the sign-in service. Check your connection and reload the page. The map and directions still work.";
      }
      return show("acct-off");
    }
    if (st.recovery) return show("acct-recovery");
    if (st.status === "signed-out") { shownUser = null; return show("acct-out"); }

    // signed in: go back where they came from, if they came here to sign in
    if (next && !shownUser) { location.replace(next); return; }
    show("acct-in");
    fillProfile(st);
    if (shownUser !== st.user.id) { shownUser = st.user.id; loadMyReviews(); }
  });

  /* ---------------- sign in / create account tabs ---------------- */
  const tabs = [$("tab-in"), $("tab-up")];
  function pickTab(tab, focus) {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute("aria-controls")).hidden = !on;
    });
    $("form-reset").hidden = true;
    if (focus) tab.focus();
  }
  tabs.forEach((t, i) => {
    t.addEventListener("click", () => pickTab(t));
    t.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      pickTab(tabs[(i + 1) % tabs.length], true);
    });
  });
  if (S.params().get("mode") === "signup") pickTab($("tab-up"));

  $("form-in").addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.currentTarget, status = $("in-status");
    const email = $("in-email").value.trim(), password = $("in-password").value;
    if (!emailOk(email) || !password) return say(status, "Enter your email and password.", "error");
    const done = busy(form);
    say(status, "Signing in…");
    API.signIn(email, password)
      .then(() => say(status, ""))
      .catch((err) => say(status, /invalid login/i.test(err.message) ? "Wrong email or password." : err.message, "error"))
      .finally(done);
  });

  $("form-up").addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.currentTarget, status = $("up-status");
    const name = $("up-name").value.trim(), email = $("up-email").value.trim(), password = $("up-password").value;
    if (!name) return say(status, "Pick a display name.", "error");
    if (!emailOk(email)) return say(status, "Enter a valid email address.", "error");
    if (password.length < 8) return say(status, "Use a password with at least 8 characters.", "error");
    const done = busy(form);
    say(status, "Creating your account…");
    API.signUp(email, password, name.slice(0, 40))
      .then((r) => {
        if (r.needsConfirm) {
          say(status, "Almost done: check " + email + " for a link to confirm your account.", "ok");
          form.reset();
        }
      })
      .catch((err) => say(status, err.message, "error"))
      .finally(done);
  });

  /* ---------------- reset password ---------------- */
  $("show-reset").addEventListener("click", () => {
    $("form-in").hidden = true;
    $("form-reset").hidden = false;
    $("reset-email").value = $("in-email").value;
    $("reset-email").focus();
  });
  $("hide-reset").addEventListener("click", () => pickTab($("tab-in"), true));
  $("form-reset").addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.currentTarget, status = $("reset-status");
    const email = $("reset-email").value.trim();
    if (!emailOk(email)) return say(status, "Enter a valid email address.", "error");
    const done = busy(form);
    API.sendPasswordReset(email)
      .then(() => say(status, "If there is an account for " + email + ", a reset link is on its way.", "ok"))
      .catch((err) => say(status, err.message, "error"))
      .finally(done);
  });
  $("form-newpass").addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.currentTarget, status = $("newpass-status");
    const pw = $("new-password").value;
    if (pw.length < 8) return say(status, "Use at least 8 characters.", "error");
    const done = busy(form);
    API.updatePassword(pw)
      .then(() => say($("profile-status"), "Password changed.", "ok"))
      .catch((err) => say(status, err.message, "error"))
      .finally(done);
  });

  /* ---------------- Google ---------------- */
  if (API.googleAuth) {
    $("acct-google").hidden = false;
    $("google-btn").addEventListener("click", () => {
      say($("in-status"), "Opening Google…");
      API.signInWithGoogle(next ? S.params().get("next") : null).catch((err) => say($("in-status"), err.message, "error"));
    });
  }

  /* ---------------- profile ---------------- */
  function fillProfile(st) {
    const p = st.profile || { display_name: "" };
    $("acct-email").textContent = "Signed in as " + (st.user.email || "");
    $("acct-avatar").replaceChildren(API.avatar(p, 72));
    $("avatar-remove").hidden = !p.avatar_url;
    const input = $("profile-name");
    if (document.activeElement !== input) input.value = p.display_name || "";
  }

  $("form-profile").addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.currentTarget, status = $("profile-status");
    const name = $("profile-name").value.trim();
    if (!name) return say(status, "Your display name can’t be empty.", "error");
    const done = busy(form);
    API.updateProfile({ display_name: name.slice(0, 40) })
      .then(() => say(status, "Saved.", "ok"))
      .catch((err) => say(status, err.message, "error"))
      .finally(done);
  });

  $("avatar-file").addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    const status = $("avatar-status");
    say(status, "Uploading…");
    API.uploadAvatar(file)
      .then(() => say(status, "Photo updated.", "ok"))
      .catch((err) => say(status, err.message, "error"));
  });
  $("avatar-remove").addEventListener("click", () => {
    const status = $("avatar-status");
    API.updateProfile({ avatar_url: null })
      .then(() => say(status, "Photo removed.", "ok"))
      .catch((err) => say(status, err.message, "error"));
  });

  $("sign-out").addEventListener("click", () => {
    const btn = $("sign-out");
    btn.disabled = true;
    API.signOut().catch((err) => say($("profile-status"), err.message, "error"))
      .finally(() => { btn.disabled = false; });
  });

  /* ---------------- your reviews ---------------- */
  function loadMyReviews() {
    const list = $("my-reviews");
    list.replaceChildren();
    Promise.all([API.myReviews(), S.loadRooms().catch(() => [])]).then(([reviews, rooms]) => {
      $("my-reviews-empty").hidden = reviews.length > 0;
      list.replaceChildren(...reviews.map((r) => {
        const dash = r.room_id.indexOf("-");
        const building = r.room_id.slice(0, dash), room = r.room_id.slice(dash + 1);
        const known = rooms.find((x) => x.building.id === building && x.id === room);
        const li = S.h("li", { class: "acct-review" }, [
          S.h("a", { href: "room.html?building=" + encodeURIComponent(building) + "&room=" + encodeURIComponent(room) }, [
            S.h("strong", { text: building.toUpperCase() + " " + room }),
            known ? S.h("span", { class: "acct-small", text: " · Floor " + known.floor.floor }) : null,
          ]),
          S.h("span", { class: "acct-stars", text: API.stars(r.rating), "aria-label": r.rating + " out of 5 stars" }),
          r.comment ? S.h("p", { text: r.comment }) : null,
        ]);
        return li;
      }));
    }).catch((err) => {
      $("my-reviews-empty").hidden = false;
      $("my-reviews-empty").textContent = "Could not load your reviews: " + err.message;
    });
  }
})();
