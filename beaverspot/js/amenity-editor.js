/* ==========================================================
   Amenity controls, shared by the floor page (js/floor.js) and the room
   profile (js/room.js): one control per field, each starting at "N/A".
     outlets, wifi, noise: slider (N/A, then the scale's steps)
     capacity: number box; hours: text box
   window.BeaverAmenities = { LEVELS, FIELDS, build(rowsEl, opts), summary(data) }
     build() fills rowsEl and returns { show(info) } to load a room's values;
     opts.onChange(key, value) runs on every change (value null = N/A);
     opts.idPrefix keeps element ids unique on the page.
   Styles: css/amenity-editor.css.
   ========================================================== */
window.BeaverAmenities = (function () {
  "use strict";

  // allowed values (must match amenity_reports_shape in supabase/schema.sql)
  const LEVELS = {
    outlets: { none: "None", few: "A few", some: "Some", many: "Many", "every-seat": "At every seat" },
    wifi: { none: "None", weak: "Weak", ok: "OK", good: "Good", excellent: "Excellent" },
    noise: { silent: "Silent", quiet: "Quiet", moderate: "Moderate", loud: "Loud" },
  };
  // show(value) -> text for the amenity boxes, or null when the value is not allowed
  const FIELDS = [
    { key: "capacity", label: "Seats",   kind: "number", show: (v) => (Number.isInteger(v) && v >= 0 ? String(v) : null) },
    { key: "outlets",  label: "Outlets", kind: "level",  show: (v) => LEVELS.outlets[v] || null },
    { key: "wifi",     label: "Wi-Fi",   kind: "level",  show: (v) => LEVELS.wifi[v] || null },
    { key: "noise",    label: "Noise",   kind: "level",  show: (v) => LEVELS.noise[v] || null },
    { key: "hours",    label: "Hours",   kind: "text",   show: (v) => (typeof v === "string" && v.trim()) || null },
  ];
  const EDIT_KIND = {};
  FIELDS.forEach((f) => { EDIT_KIND[f.key] = f.kind; });
  const NA = "N/A";

  function build(rows, opts) {
    const prefix = (opts && opts.idPrefix) || "ae-";
    const onChange = (opts && opts.onChange) || function () {};
    const editors = new Map();

    function editRow(f) {
      const row = document.createElement("div");
      row.className = "fp-edit-row fp-edit-" + EDIT_KIND[f.key];
      const id = prefix + f.key;
      const label = document.createElement(EDIT_KIND[f.key] === "yesno" ? "span" : "label");
      label.className = "fp-edit-label";
      label.id = id + "-label";
      label.textContent = f.label;
      if (label.tagName === "LABEL") label.htmlFor = id;
      row.appendChild(label);
      return { row, id, label };
    }

    // slider: position 0 is N/A, then the field's allowed values, e.g. noise:
    // N/A, Silent, Quiet, Moderate, Loud. Drag it, click anywhere on the track,
    // click a step name under it, or use the arrow keys.
    function levelEditor(f) {
      const { row, id } = editRow(f);
      const keys = [null].concat(Object.keys(LEVELS[f.key]));
      const names = [NA].concat(keys.slice(1).map((k) => LEVELS[f.key][k]));
      const short = names.map((n) => (n === "At every seat" ? "Every seat" : n));   // step names under the track
      const last = keys.length - 1;
      const out = document.createElement("output");
      out.htmlFor = id;
      const input = document.createElement("input");
      Object.assign(input, { type: "range", id, min: 0, max: last, step: 1, value: 0 });
      const steps = document.createElement("div");
      steps.className = "fp-edit-steps";
      steps.style.setProperty("--n", keys.length);
      const stepBtns = short.map((name, i) => {
        const b = document.createElement("button");
        b.type = "button";
        b.tabIndex = -1;            // the slider itself is the keyboard control
        b.textContent = name;
        b.setAttribute("aria-hidden", "true");
        b.style.setProperty("--i", i);
        b.addEventListener("click", () => { input.value = i; commit(); input.focus(); });
        steps.appendChild(b);
        return b;
      });
      row.append(out, input, steps);

      function show(v) {
        const i = Math.max(0, keys.indexOf(v === undefined ? null : v));
        input.value = i;
        input.dataset.set = i > 0 ? "true" : "false";
        input.style.setProperty("--fill", (i / last) * 100 + "%");
        out.textContent = names[i];
        input.setAttribute("aria-valuetext", names[i]);
        stepBtns.forEach((b, j) => b.classList.toggle("is-on", j === i));
      }
      function commit() {
        const v = keys[Number(input.value)];
        show(v);
        onChange(f.key, v);
      }
      input.addEventListener("input", commit);
      return { row, show };
    }

    // N/A | Yes | No
    function yesNoEditor(f) {
      const { row, label } = editRow(f);
      const group = document.createElement("div");
      group.className = "fp-edit-pair";
      group.setAttribute("role", "group");
      group.setAttribute("aria-labelledby", label.id);
      const vals = [null, true, false];
      const buttons = vals.map((val) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = val === null ? NA : val ? "Yes" : "No";
        if (val === null) b.className = "is-na";
        b.addEventListener("click", () => { show(val); onChange(f.key, val); });
        group.appendChild(b);
        return b;
      });
      row.appendChild(group);
      function show(v) {
        const cur = v === true || v === false ? v : null;
        buttons.forEach((b, i) => b.setAttribute("aria-pressed", vals[i] === cur ? "true" : "false"));
      }
      return { row, show };
    }

    function inputEditor(f, type) {
      const { row, id } = editRow(f);
      const input = document.createElement("input");
      input.id = id;
      input.type = type;
      input.placeholder = NA;
      if (type === "number") Object.assign(input, { min: 0, max: 999, step: 1, inputMode: "numeric" });
      else input.maxLength = 60;
      row.appendChild(input);
      input.addEventListener("input", () => {
        if (type === "number") {
          const n = parseInt(input.value, 10);
          onChange(f.key, Number.isInteger(n) && n >= 0 && n <= 999 ? n : null);
        } else {
          onChange(f.key, input.value.trim() || null);
        }
      });
      const show = (v) => { input.value = v === undefined || v === null ? "" : v; };
      return { row, show };
    }

    rows.replaceChildren();
    // sliders first (one row on a wide panel), then the seats and hours boxes
    const order = (f) => (f.kind === "level" ? 0 : 1);
    FIELDS.slice().sort((a, b) => order(a) - order(b)).forEach((f) => {
      const ed = f.kind === "level" ? levelEditor(f)
        : f.kind === "yesno" ? yesNoEditor(f)
        : inputEditor(f, f.kind === "number" ? "number" : "text");
      rows.appendChild(ed.row);
      editors.set(f.key, ed);
    });
    return { show: (info) => editors.forEach((ed, key) => ed.show((info || {})[key])) };
  }

  // A student's report -> a small list of what they set, e.g. "Noise: Quiet",
  // for showing under their review. Returns null when they set nothing.
  function summary(data) {
    if (!data) return null;
    const items = FIELDS.map((f) => {
      const v = data[f.key];
      if (v === undefined || v === null) return null;
      const li = document.createElement("li");
      const k = document.createElement("span");
      k.className = "review-amen__k";
      k.textContent = f.label;
      li.append(k, " " + (f.show(v) || String(v)));
      return li;
    }).filter(Boolean);
    if (!items.length) return null;
    const ul = document.createElement("ul");
    ul.className = "review-amen";
    ul.setAttribute("aria-label", "Amenities this student reported");
    ul.append(...items);
    return ul;
  }

  return { LEVELS, FIELDS, build, summary };
})();
