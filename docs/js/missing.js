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
  return items.map((m) => ({ ...m, count: Number.isInteger(m.count) ? m.count : 0, host: /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(m.host) ? m.host : "",
    source: /^https?:\/\/[^\s"<>]+$/.test(m.source ?? "") ? m.source : "", why: typeof m.why === "string" ? m.why : "" }));
}

async function feed(name) {
  const answer = await fetch(`${FEED}/${name}?t=${Math.floor(Date.now() / 300000)}`);
  if (answer.status === 404) return null;
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  return answer.json();
}

/** What became of the files the owner gave, by their id. Nothing yet is no fault. */
export async function readings() {
  try {
    const seen = (await feed("uploads.json"))?.seen;
    return seen && typeof seen === "object" ? seen : {};
  } catch {
    return {};
  }
}

const REASONS = {
  "not an open recruitment": "এটা খোলা চাকরির বিজ্ঞপ্তি মনে হয়নি।",
  "the last date is not certain": "শেষ তারিখ পরিষ্কার পড়া যায়নি।",
  "closed already": "আবেদনের সময় শেষ।",
  "the posts are not certain": "পদ বা পদসংখ্যা পরিষ্কার পড়া যায়নি।",
  "only a change to an earlier notice": "এটা শুধু সময় বাড়ানো বা সংশোধনের নোটিশ। মূল বিজ্ঞপ্তিটাও সাথে দিন।",
  "too many pages": "পৃষ্ঠা ২০টির বেশি।",
};
/** Says in Bangla why a notice is not in the app. */
export function reason(why, dayBn) {
  const other = /^another last date: (\d{4}-\d\d-\d\d)$/.exec(why ?? "");
  if (other) return `শেষ তারিখ মেলেনি, বিজ্ঞপ্তিতে পড়া গেছে ${dayBn(other[1])}। সময় বাড়ানো হয়ে থাকলে সেই নোটিশটাও সাথে দিন।`;
  if (/^unreadable/.test(why ?? "")) return "ফাইলটা পড়া যায়নি। বড় আর পরিষ্কার ছবি বা মূল PDF দিন।";
  return REASONS[why] ?? "নিশ্চিতভাবে পড়া যায়নি।";
}

export async function missing(own, today) {
  const file = await feed("missing.json");
  if (!file) throw new Error("no list yet");
  return { updated: file.updated_at, items: clean(file, own, today, hidden()) };
}
