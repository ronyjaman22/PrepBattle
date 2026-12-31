// Recruitments that other job sites know of and the app lacks. The hourly job
// makes the list (autopilot_engine/others.py); here it is only shown.
import { FEED } from "./config.js";

const HIDDEN = "prephome_missing_hidden";
const hidden = () => {
  try {
    const ids = JSON.parse(localStorage.getItem(HIDDEN));
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
};
const keep = (ids) => localStorage.setItem(HIDDEN, JSON.stringify(ids));

/** The owner does not want this one. Remembered on this device. */
export const hide = (id) => keep([...new Set([...hidden(), id])]);
export const show = (id) => keep(hidden().filter((x) => x !== id));

const plain = (name) => name.normalize("NFC").replace(/বাংলাদেশ|পিএলসি|লিমিটেড/g, "").replace(/[^\p{L}\p{M}\p{N}]/gu, "").toLowerCase();
const alike = (a, b) => Math.min(a.length, b.length) >= 5 && (a.includes(b) || b.includes(a));

/** What may be shown of a file that anybody could have written: plain values and https links. */
export function clean(file, own, today, gone = []) {
  const mine = own.map((c) => plain(c.org));
  const items = (Array.isArray(file?.items) ? file.items : []).filter((m) =>
    typeof m?.id === "string" && typeof m.org === "string" && /^https:\/\//.test(m.link)
    && (!m.deadline || (/^\d{4}-\d\d-\d\d$/.test(m.deadline) && m.deadline >= today))
    && !gone.includes(m.id) && !mine.some((org) => alike(org, plain(m.org))));
  return items.map((m) => ({ ...m, count: Number.isInteger(m.count) ? m.count : 0, host: /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(m.host) ? m.host : "" }));
}

export async function missing(own, today) {
  const answer = await fetch(`${FEED}/missing.json?t=${Math.floor(Date.now() / 300000)}`);
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  const file = await answer.json();
  return { updated: file.updated_at, items: clean(file, own, today, hidden()) };
}
