// Small pieces of the page. All text goes in as text, never as HTML, since
// some of it is written by strangers.

/** h("button.main", { onclick }, "text", child, ...). */
export function h(what, props = {}, ...children) {
  const [tag, ...classes] = what.split(".");
  const el = document.createElement(tag || "div");
  if (classes.length) el.className = classes.join(" ");
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "value" || key === "checked") el[key] = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  el.append(...children.flat(3).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

// Phosphor Icons, MIT licence; the same font as in the app.
const ICONS = {
  house: 0xe2c2, exam: 0xe742, megaphone: 0xe324, pen: 0xe3ac, flag: 0xe244, upload: 0xe4c0, download: 0xe20c,
  trash: 0xe4a6, search: 0xe30c, check: 0xe182, done: 0xe184, warning: 0xe4e0, close: 0xe4f6, left: 0xe058,
  more: 0xe136, refresh: 0xe094, person: 0xe4c2, live: 0xe0f2, plus: 0xe3d4, bell: 0xe0ce, books: 0xe758, pdf: 0xe702, video: 0xe3d2,
};
export const icon = (name) => h("span.icon", { "aria-hidden": "true" }, String.fromCodePoint(ICONS[name]));

let hide;
/** A short message at the bottom, with a way back if there is one. */
export function toast(text, undo) {
  const box = document.getElementById("toast");
  const close = () => box.classList.remove("on");
  box.replaceChildren(
    text,
    undo ? h("button", { type: "button", onclick: () => (close(), undo()) }, "ফেরান") : "",
  );
  box.classList.add("on");
  clearTimeout(hide);
  hide = setTimeout(close, undo ? 8000 : 4000);
}

/** A box over the page. [build] gets the function that closes it. */
export function dialog(title, build) {
  return new Promise((resolve) => {
    const box = h("dialog", { onclose: () => (box.remove(), resolve(box.answer)) });
    const close = (answer) => {
      box.answer = answer;
      box.close();
    };
    box.append(h("h2", {}, title), ...build(close));
    document.body.append(box);
    box.showModal();
  });
}

export const confirmDelete = (title, what, note) =>
  dialog(title, (close) => [
    h("p.quote", {}, what),
    h("p.muted", {}, note),
    h("div.actions", {},
      h("button", { type: "button", autofocus: true, onclick: () => close(false) }, "না, থাক"),
      h("button.danger", { type: "button", onclick: () => close(true) }, "মুছুন")),
  ]);
