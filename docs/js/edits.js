// The circulars that come by themselves, as the students see them, and what
// the owner hides or corrects in them. The app puts it on top of the list, see
// flutter_app/lib/data/models/circular_edit.dart.
import { FEED } from "./config.js";

const ID = /^(gov|off|up)_[0-9a-z]{6,40}$/;
const DAY = /^\d{4}-\d\d-\d\d$/;

async function read(path) {
  const answer = await fetch(`${FEED}/${path}?t=${Math.floor(Date.now() / 60000)}`);
  if (answer.status === 404) return null;
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  return answer.json();
}

const text = (v) => (typeof v === "string" ? v : "");
const whole = (v) => (Number.isInteger(v) ? v : 0);

/** The list on GitHub, with only what has the right shape. */
export async function inFeed() {
  const items = (await read("circulars.json"))?.items;
  return (Array.isArray(items) ? items : [])
    .filter((c) => ID.test(c?.id) && text(c.org) && DAY.test(c.deadline) && Array.isArray(c.posts))
    .map((c) => ({ ...c, apply_url: text(c.apply_url), website: text(c.website), published: text(c.published),
      posts: c.posts.filter((p) => text(p?.name)).map((p) => ({ name: p.name, count: whole(p.count) })) }));
}

/** What was read from the official notice, or null when nothing was. */
export const noticeOf = (c) => (c.notice || c.facts ? read(`notices/${c.id}/notice.json`) : null);

const plain = (name) => name.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
/** The feed has the kept circular of [row] again, under its new last day. */
const replaced = (c, feed) => {
  const names = new Set(c.posts.map((p) => plain(p.name)));
  return feed.some((f) => (plain(f.org) === plain(c.org) || (f.apply_url && f.apply_url === c.apply_url)) && f.posts.some((p) => names.has(plain(p.name))));
};

/** [c] with the corrections of [edit] in it, as the app does it. */
export function corrected(c, edit, before = c) {
  if (!edit) return c;
  const out = { ...c };
  for (const key of ["org", "apply_url", "website", "published"]) if (key in edit) out[key] = edit[key];
  if (edit.deadline && !(c.deadline > before.deadline && c.deadline > edit.deadline)) out.deadline = edit.deadline;
  if (edit.posts) out.posts = edit.posts.map(({ name, count }) => ({ name, count }));
  return out;
}

/** What the students have now: each with its row of corrections, if any. */
export function shown(feed, rows, today) {
  const first = new Map(feed.map((c) => [c.id, c]));
  // A later last day from the office itself ends the owner's own.
  const byId = new Map(rows.map((r) => {
    const c = first.get(r.id);
    if (!c || !r.edit?.deadline || corrected(c, r.edit, r.base?.circular).deadline === r.edit.deadline) return [r.id, r];
    const { deadline, ...rest } = r.edit;
    return [r.id, { ...r, edit: Object.keys(rest).length ? rest : null }];
  }));
  const list = feed.map((c) => ({ from: c, row: byId.get(c.id), now: corrected(c, byId.get(c.id)?.edit) }));
  for (const row of rows) {
    const c = row.base?.circular;
    if (first.has(row.id) || row.hidden || !row.edit?.deadline || !c) continue;
    const now = corrected(c, row.edit);
    if (now.deadline >= today && !replaced(now, feed)) list.push({ from: c, row, now });
  }
  return list.filter((x) => x.now.deadline >= today);
}

// ---------------------------------------------------------------- the form

const FACTS = ["grade", "scale", "age", "fee", "needs"];
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The values the form starts with: those of the feed with the corrections in them. */
export function startOf(c, notice, edit) {
  const now = corrected(c, edit);
  const told = { end_time: notice?.end_time ?? "", age_on: notice?.age_on ?? "", districts: notice?.districts ?? "look", only: notice?.only ?? [], except: notice?.except ?? [] };
  for (const key in told) if (edit && key in edit) told[key] = edit[key];
  const left = [...(notice?.posts ?? [])];
  const take = (name) => left.splice(left.findIndex((p) => p.name === name) >>> 0, 1)[0] ?? {};
  const posts = (edit?.posts ?? c.posts.map((p) => ({ was: p.name, ...p }))).map((p) => ({ ...(p.was ? take(p.was) : {}), ...p }));
  return { ...now, ...told, posts };
}

/** Only what differs between the form and the feed, or null when nothing does. */
export function editOf(c, notice, form) {
  const first = startOf(c, notice, null);
  const edit = {};
  for (const key of ["org", "apply_url", "website", "published", "deadline", ...(notice ? ["end_time", "age_on"] : [])]) {
    if ((form[key] ?? "") !== (first[key] ?? "")) edit[key] = form[key] ?? "";
  }
  if (notice && ["districts", "only", "except"].some((k) => !same(form[k], first[k]))) Object.assign(edit, { districts: form.districts, only: form.only, except: form.except });
  const left = [...first.posts];
  const posts = form.posts.map((p) => {
    const at = left.findIndex((x) => x.was === p.was);
    const old = p.was && at >= 0 ? left.splice(at, 1)[0] : {};
    const out = { ...(p.was && { was: p.was }), name: p.name, count: p.count };
    if (notice) for (const key of FACTS) if (!same(p[key], old[key])) out[key] = p[key] ?? null;
    return out;
  });
  const untouched = posts.length === first.posts.length && posts.every((p, i) => same(p, { was: first.posts[i].name, name: first.posts[i].name, count: first.posts[i].count }));
  if (!untouched) edit.posts = posts;
  return Object.keys(edit).length ? edit : null;
}

/** A row for the database. A hidden one is remembered long enough not to come back. */
export function rowOf(c, notice, edit, hidden) {
  const last = [c.deadline, edit?.deadline ?? ""].sort().at(-1);
  const until = hidden ? new Date(Date.parse(last) + 120 * 86400000).toISOString().slice(0, 10) : last;
  return { id: c.id, hidden, edit, base: { circular: c, notice: notice ?? null }, until };
}

/** A whole number in Bangla or English figures; null when empty, NaN when it is none. */
export function number(value) {
  const t = value.replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d)).replace(/[,\s]/g, "");
  return t === "" ? null : /^\d{1,7}$/.test(t) ? Number(t) : NaN;
}
