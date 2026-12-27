// Signing in, and every request to the database. What the account may do is
// decided there: without the owner's sign-in nothing can be changed.
import { PUBLIC_KEY, URL_BASE } from "./config.js";

const KEPT = "pb_admin_session";
const PAGE = 1000;

/** Something went wrong, in words for the owner. */
export class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

let session = null;
let renewing = null;
let whenSignedOut = () => {};

export const onSignedOut = (f) => (whenSignedOut = f);

const read = () => {
  try {
    return JSON.parse(localStorage.getItem(KEPT));
  } catch {
    return null;
  }
};

function keep(answer) {
  session = answer && {
    access: answer.access_token,
    refresh: answer.refresh_token,
    ends: Date.now() + answer.expires_in * 1000,
    email: answer.user?.email ?? "",
  };
  if (session) localStorage.setItem(KEPT, JSON.stringify(session));
  else localStorage.removeItem(KEPT);
}

async function send(method, path, { body, token, prefer } = {}) {
  let response;
  try {
    response = await fetch(URL_BASE + path, {
      method,
      headers: {
        apikey: PUBLIC_KEY,
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...(prefer && { Prefer: prefer }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60000),
    });
  } catch {
    throw new ApiError("ডাটাবেসে পৌঁছানো যাচ্ছে না। ইন্টারনেট দেখে আবার চেষ্টা করুন।");
  }
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // Only an error page is not JSON, and its status says enough.
  }
  if (response.ok) return data;
  if (["PGRST205", "PGRST204", "42P01", "42703", "42501"].includes(data?.code)) {
    throw new ApiError("ডাটাবেসে এই কাজের অনুমতি নেই। Supabase-এর SQL Editor-এ 006_admin_login.sql চালানো হয়েছে কি না দেখুন।", response.status);
  }
  throw new ApiError(`ডাটাবেস কাজটা নেয়নি (${response.status})। ${data?.message ?? data?.msg ?? ""}`, response.status);
}

export async function signIn(email, password) {
  let answer;
  try {
    answer = await send("POST", "/auth/v1/token?grant_type=password", { body: { email, password } });
  } catch (e) {
    if (e.status === 400) throw new ApiError("ইমেইল বা পাসওয়ার্ড মেলেনি।");
    if (e.status === 429) throw new ApiError("বারবার চেষ্টা হয়েছে। কিছুক্ষণ পর আবার দিন।");
    throw e;
  }
  keep(answer);
  await mustBeAdmin();
}

async function mustBeAdmin() {
  if ((await rest("POST", "rpc/is_admin", { body: {} })) === true) return;
  await signOut();
  throw new ApiError("এই অ্যাকাউন্ট অ্যাডমিন নয়। Supabase-এর SQL Editor-এ 006_admin_login.sql চালানো হয়েছে কি না দেখুন।");
}

/** Picks up the last sign-in, if it still holds. */
export async function resume() {
  session = read();
  if (!session) return false;
  await mustBeAdmin();
  return true;
}

export async function signOut() {
  const token = session?.access;
  keep(null);
  if (token) await send("POST", "/auth/v1/logout?scope=local", { token }).catch(() => {});
}

export const signedInAs = () => session?.email ?? "";

/** A refresh token works once, so all requests, in every tab, wait for the same renewal. */
function renew() {
  renewing ??= navigator.locks
    .request(KEPT, async () => {
      const latest = read();
      if (latest && latest.access !== session?.access && latest.ends > Date.now() + 60000) {
        session = latest;
        return;
      }
      keep(await send("POST", "/auth/v1/token?grant_type=refresh_token", { body: { refresh_token: session?.refresh } }));
    })
    .finally(() => (renewing = null));
  return renewing;
}

async function rest(method, path, options = {}) {
  const url = `/rest/v1/${path}`;
  const again = async () => {
    try {
      await renew();
    } catch (e) {
      if (!e.status || e.status >= 500) throw e; // the line, not the sign-in
      keep(null);
      whenSignedOut();
      throw new ApiError("লগইনের মেয়াদ শেষ। আবার লগইন করুন।", 401);
    }
  };
  if (!session) throw new ApiError("আগে লগইন করুন।", 401);
  if (session.ends < Date.now() + 60000) await again();
  try {
    return await send(method, url, { ...options, token: session.access });
  } catch (e) {
    if (e.status !== 401) throw e;
    await again();
    return send(method, url, { ...options, token: session.access });
  }
}

/** Every row there is; the database hands out a thousand at a time. */
async function all(path) {
  const rows = [];
  for (;;) {
    const page = await rest("GET", `${path}&limit=${PAGE}&offset=${rows.length}`);
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
}

const parts = function* (list, size) {
  for (let i = 0; i < list.length; i += size) yield list.slice(i, i + size);
};
/** As [parts], but also cut before the pictures in one request grow too heavy for a slow line. */
const lightParts = function* (records, size, most = 700000) {
  let [some, weight] = [[], 0];
  for (const r of records) {
    const own = r.explanation_360.picture?.length ?? 0;
    if (some.length === size || (some.length && weight + own > most)) {
      yield some;
      [some, weight] = [[], 0];
    }
    some.push(r);
    weight += own;
  }
  if (some.length) yield some;
};
const merge = (path, rows) => rest("POST", path, { body: rows, prefer: "resolution=merge-duplicates,return=minimal" });
const eq = (value) => `eq.${encodeURIComponent(value)}`;

/** A change that touched no row was refused quietly, or its row is gone. */
async function changeOne(method, path, body) {
  const rows = await rest(method, path, { body, prefer: "return=representation" });
  if (!rows?.length) throw new ApiError("কিছু বদলায়নি। তালিকাটা নতুন করে খুলে আবার চেষ্টা করুন।");
  return rows[0];
}

const FIELDS =
  "id,stem_hash,stem_bn,options_json,correct_index,explanation_360,difficulty,past_exam_tags,status,created_at,question_topic_map(node_id)";

export const questions = {
  all: () => all(`questions?select=${FIELDS}&order=created_at.desc,id`),

  async byKey(keys) {
    const found = [];
    for (const some of parts(keys, 50)) {
      found.push(...(await rest("GET", `questions?select=${FIELDS}&stem_hash=in.(${some.join(",")})`)));
    }
    return found;
  },

  /** Safe to send twice. [topics] are those the questions go to. */
  async save(records, topicsOf, topics) {
    if (topics.length) {
      await rest("POST", "syllabus_nodes?on_conflict=id", {
        body: topics.map((t) => ({ id: t.id, track_id: t.track, node_type: "topic", title_bn: t.title, common_probability: 0 })),
        prefer: "resolution=ignore-duplicates,return=minimal",
      });
    }
    for (const some of lightParts(records, 200)) {
      const saved = await rest("POST", "questions?on_conflict=stem_hash&select=id,stem_hash", {
        body: some,
        prefer: "resolution=merge-duplicates,return=representation",
      });
      const links = saved.flatMap((q) => topicsOf(q.stem_hash).map((node_id) => ({ question_id: q.id, node_id })));
      if (links.length) await merge("question_topic_map?on_conflict=question_id,node_id", links);
    }
  },

  async change(id, record) {
    try {
      await changeOne("PATCH", `questions?id=${eq(id)}&select=id`, record);
    } catch (e) {
      if (e.status === 409) throw new ApiError("হুবহু এই প্রশ্ন ডাটাবেসে আরেকটা আছে।");
      throw e;
    }
  },

  remove: (id) => changeOne("DELETE", `questions?id=${eq(id)}&select=id`),
};

export const circulars = {
  all: () => all("own_circulars?select=*&order=deadline,id"),
  save: (rows) => merge("own_circulars?on_conflict=id", rows),
  remove: (id) => changeOne("DELETE", `own_circulars?id=${eq(id)}&select=id`),
};

export const written = {
  all: () => all("written_papers?select=*&order=exam,year,subject,id"),
  save: (rows) => merge("written_papers?on_conflict=id", rows),
  remove: (id) => changeOne("DELETE", `written_papers?id=${eq(id)}&select=id`),
};

export const reports = {
  open: () => all("question_reports?select=id,question_ref,stem_bn,reason_bn,created_at&resolved=is.false&order=created_at.desc,id"),
  async settle(ids, resolved) {
    for (const some of parts(ids, 100)) {
      await rest("PATCH", `question_reports?id=in.(${some.join(",")})`, { body: { resolved }, prefer: "return=minimal" });
    }
  },
};
