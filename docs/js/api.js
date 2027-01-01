// Signing in, and every request to the database. What the account may do is
// decided there: without the owner's sign-in nothing can be changed.
import { PUBLIC_KEY, URL_BASE } from "./config.js";
import { questionRecord } from "./sheets.js";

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

async function send(method, path, { body, file, token, prefer } = {}) {
  let response;
  try {
    response = await fetch(URL_BASE + path, {
      method,
      headers: {
        apikey: PUBLIC_KEY,
        ...(token && { Authorization: `Bearer ${token}` }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...(file && { "Content-Type": file.type }),
        ...(prefer && { Prefer: prefer }),
      },
      body: file ?? (body === undefined ? undefined : JSON.stringify(body)),
      signal: AbortSignal.timeout(file ? 600000 : 60000),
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
  if (data?.code === "P0001") throw new ApiError(data.message, response.status); // said by our own functions
  if (data?.code === "PGRST202" && path.includes("live")) {
    throw new ApiError("ডাটাবেসে লাইভ পরীক্ষার ব্যবস্থা এখনো বসেনি। Supabase-এর SQL Editor-এ 008_live_exams.sql একবার চালান।", response.status);
  }
  if (path.includes("notices") && ["PGRST205", "42P01"].includes(data?.code)) {
    throw new ApiError("ডাটাবেসে নোটিশের ব্যবস্থা এখনো বসেনি। Supabase-এর SQL Editor-এ 009_merit_list.sql একবার চালান।", response.status);
  }
  if (/study_(items|notes)/.test(path) && ["PGRST205", "42P01"].includes(data?.code)) {
    throw new ApiError("ডাটাবেসে পড়ার জিনিস রাখার ব্যবস্থা এখনো বসেনি। Supabase-এর SQL Editor-এ 010_study_shelf.sql একবার চালান।", response.status);
  }
  if (path.includes("study_videos") && ["PGRST205", "42P01"].includes(data?.code)) {
    throw new ApiError("ডাটাবেসে ভিডিওর ব্যবস্থা এখনো বসেনি। Supabase-এর SQL Editor-এ 012_videos.sql একবার চালান।", response.status);
  }
  if (path.includes("circular_edits") && ["PGRST205", "42P01"].includes(data?.code)) {
    throw new ApiError("লুকানো আর বদলানোর ব্যবস্থা এখনো বসেনি। Supabase-এর SQL Editor-এ 016_circular_edits.sql একবার চালান।", response.status);
  }
  if (path.includes("circular") && (["PGRST205", "42P01"].includes(data?.code) || data?.message === "Bucket not found") && !path.includes("own_circulars")) {
    throw new ApiError("ফাইল দেওয়ার ব্যবস্থা এখনো বসেনি। Supabase-এর SQL Editor-এ 015_circular_uploads.sql একবার চালান।", response.status);
  }
  if (path.startsWith("/storage/") && data?.message === "Bucket not found") {
    throw new ApiError("PDF রাখার জায়গা এখনো বসেনি। Supabase-এর SQL Editor-এ 010_study_shelf.sql একবার চালান।", response.status);
  }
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

const rest = (method, path, options) => signed(method, `/rest/v1/${path}`, options);

async function signed(method, url, options = {}) {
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

  /** Questions of a sheet for a live exam: the new ones stay hidden until it is over. */
  async saveHidden(rows) {
    const keys = rows.map((r) => r.key);
    const had = new Map((await questions.byKey(keys)).map((q) => [q.stem_hash, q.status]));
    const nodes = new Map(rows.map((r) => [r.key, r.topics.map((t) => t.id)]));
    const topics = [...new Map(rows.flatMap((r) => r.topics).map((t) => [t.id, t])).values()];
    const records = rows.map((r) => ({ ...questionRecord(r), status: had.get(r.key) ?? "draft" }));
    await questions.save(records, (key) => nodes.get(key) ?? [], topics);
    return questions.byKey(keys);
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

export const live = {
  all: () => rest("POST", "rpc/admin_live_exams", { body: {} }),
  save: (exam) => rest("POST", "rpc/save_live_exam", { body: exam }),
  async remove(id) {
    if ((await rest("POST", "rpc/delete_live_exam", { body: { p_id: id } })) !== true) throw new ApiError("পরীক্ষাটা আগেই মোছা হয়েছে।");
  },
};

export const notices = {
  all: () => all("notices?select=id,track_id,title_bn,body_bn,created_at&order=created_at.desc,id"),
  add: (notice) => rest("POST", "notices", { body: notice, prefer: "return=minimal" }),
  remove: (id) => changeOne("DELETE", `notices?id=${eq(id)}&select=id`),
};

/** Memory cards, words and current affairs: [kind] is card, word or affair. */
export const items = (kind) => ({
  all: () => all(`study_items?select=id,kind,track_id,front,back,more,day,place,updated_at&kind=${eq(kind)}&order=updated_at.desc,place,id`),
  async save(rows) {
    for (const some of parts(rows, 300)) await merge("study_items?on_conflict=id", some);
  },
  remove: (id) => changeOne("DELETE", `study_items?id=${eq(id)}&select=id`),
});

const FILES = "/storage/v1/object";
const dropFile = (path) => signed("DELETE", `${FILES}/study-notes/${path}`);

export const notes = {
  MOST: 20 * 1024 * 1024,
  all: () => all("study_notes?select=*&order=updated_at.desc,id"),
  fileUrl: (path) => `${URL_BASE}${FILES}/public/study-notes/${path}`,

  /** Keeps [note]; [file] takes the place of the PDF of [had], and with [note.file_path] null that one goes. */
  async save(note, file, had) {
    let path = null;
    if (file) {
      path = `${crypto.randomUUID()}.pdf`;
      await signed("POST", `${FILES}/study-notes/${path}`, { file: new Blob([file], { type: "application/pdf" }) });
      note = { ...note, file_path: path, file_size: file.size };
    }
    try {
      if (had) await changeOne("PATCH", `study_notes?id=${eq(had.id)}&select=id`, note);
      else await rest("POST", "study_notes", { body: note, prefer: "return=minimal" });
    } catch (e) {
      if (path) await dropFile(path).catch(() => {});
      throw e;
    }
    // One left over takes room, but no student sees it.
    if (had?.file_path && had.file_path !== note.file_path) await dropFile(had.file_path).catch(() => {});
  },

  async remove(id) {
    const { file_path } = await changeOne("DELETE", `study_notes?id=${eq(id)}&select=id,file_path`);
    if (file_path) await dropFile(file_path).catch(() => {});
  },
};

/** What is hidden or corrected in the circulars that come by themselves. */
export const edits = {
  all: () => all("circular_edits?select=id,hidden,edit,base,until&order=id"),
  save: (rows) => merge("circular_edits?on_conflict=id", rows),
  remove: (id) => changeOne("DELETE", `circular_edits?id=${eq(id)}&select=id`),
};

const dropNotice = (name) => signed("DELETE", `${FILES}/circular-uploads/${name}`);

/** Notices given as files. The job on GitHub reads them, see autopilot_engine/uploads.py. */
export const uploads = {
  MOST: 15 * 1024 * 1024,
  all: () => all("circular_uploads?select=*&order=created_at.desc,id"),
  fileUrl: (name) => `${URL_BASE}${FILES}/public/circular-uploads/${name}`,

  /** Keeps [files], PDF or JPEG in the order of the pages, as one notice. */
  async add({ org, deadline }, files) {
    const kept = [];
    try {
      for (const file of files) {
        const name = `${crypto.randomUUID()}.${file.type === "application/pdf" ? "pdf" : "jpg"}`;
        await signed("POST", `${FILES}/circular-uploads/${name}`, { file });
        kept.push(name);
      }
      await rest("POST", "circular_uploads", { body: { org, deadline, files: kept }, prefer: "return=minimal" });
    } catch (e) {
      for (const name of kept) await dropNotice(name).catch(() => {});
      throw e;
    }
  },

  async remove(id) {
    const { files } = await changeOne("DELETE", `circular_uploads?id=${eq(id)}&select=id,files`);
    for (const name of files) await dropNotice(name).catch(() => {});
    // A correction of it would keep it in the app.
    await rest("DELETE", `circular_edits?id=${eq(`up_${id.replaceAll("-", "").slice(0, 12)}`)}`).catch(() => {});
  },
};

export const videos = {
  all: () => all("study_videos?select=*&order=created_at.desc,id"),

  /** Keeps [video], in the place of [had] if there is one. */
  async save(video, had) {
    try {
      if (had) await changeOne("PATCH", `study_videos?id=${eq(had.id)}&select=id`, video);
      else await rest("POST", "study_videos", { body: video, prefer: "return=minimal" });
    } catch (e) {
      if (e.status === 409) throw new ApiError("এই ভিডিও আগেই যোগ করা আছে।", 409);
      throw e;
    }
  },

  remove: (id) => changeOne("DELETE", `study_videos?id=${eq(id)}&select=id`),
};

/** The 11 letters of a video in any of YouTube's addresses, or null. */
export function youtubeId(text) {
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(text.trim()) ? text.trim() : `https://${text.trim()}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  const parts = url.pathname.split("/").filter(Boolean);
  const id = host === "youtu.be" ? parts[0]
    : !["youtube.com", "youtube-nocookie.com"].includes(host) ? null
      : ["shorts", "live", "embed", "v"].includes(parts[0]) ? parts[1] : url.searchParams.get("v");
  return /^[\w-]{11}$/.test(id ?? "") ? id : null;
}

/** What YouTube calls the video. Null when YouTube cannot be asked; an error when the app could not play it. */
export async function youtubeTitle(id) {
  let answer;
  try {
    answer = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`, { signal: AbortSignal.timeout(15000) });
  } catch {
    return null;
  }
  if (answer.ok) return (await answer.json()).title ?? "";
  if ([400, 404].includes(answer.status)) throw new ApiError("YouTube-এ এই ভিডিও পাওয়া যায়নি। লিংকটা ঠিক আছে কি না দেখুন।");
  if ([401, 403].includes(answer.status)) throw new ApiError("এই ভিডিও অ্যাপে চলবে না। YouTube-এ ভিডিওটা Private কি না, আর “Allow embedding” চালু আছে কি না দেখুন।");
  return null;
}

export const reports = {
  open: () => all("question_reports?select=id,question_ref,stem_bn,reason_bn,created_at&resolved=is.false&order=created_at.desc,id"),
  async settle(ids, resolved) {
    for (const some of parts(ids, 100)) {
      await rest("PATCH", `question_reports?id=in.(${some.join(",")})`, { body: { resolved }, prefer: "return=minimal" });
    }
  },
};
