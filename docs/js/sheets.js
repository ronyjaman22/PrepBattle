// What the owner's Excel files hold: questions, job circulars, written
// papers, and what there is to learn by heart. Each row comes back with what is wrong with it, if anything.
// The forms are made by scripts/build_admin_site.py, and
// autopilot_engine/tests/test_admin_site.py checks both read alike.
import { BadFile, readCsv, readWorkbook } from "./xlsx.js";

export class SheetError extends Error {}

const SKIP = ["নমুনা", "নিয়ম", "টপিক"];
const LETTERS = "কখগঘ";
const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
const westDigits = (s) => s.replace(/[০-৯]/g, (d) => BN_DIGITS.indexOf(d));
export const bn = (v) => String(v).replace(/\d/g, (d) => BN_DIGITS[d]);

/** Same text for both encodings of a Bangla letter, any case and any spacing. */
export const fold = (text) =>
  westDigits(text.normalize("NFC").replace(/[\u200c\u200d]/g, "").replace(/\s+/g, " ").trim().toLowerCase());

const oneSpace = (s) => s.replace(/\s+/g, " ");

async function hash(kind, what) {
  const bytes = new Uint8Array(await crypto.subtle.digest(kind, typeof what === "string" ? new TextEncoder().encode(what) : what));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function byCodePoint(a, b) {
  const [x, y] = [[...a], [...b]];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return x[i].codePointAt(0) - y[i].codePointAt(0);
  }
  return x.length - y.length;
}

/**
 * What makes a question the same one: its text and its options, in any order.
 * Many with a picture read alike ("Which figure comes next?"), so for those
 * the exams they were in, [drawnFor], count too.
 */
export const questionKey = (stem, options, drawnFor = null) =>
  hash("SHA-256", [fold(stem), ...options.map(fold).sort(byCodePoint), ...(drawnFor ? ["ছবি", ...drawnFor.map(fold).sort(byCodePoint)] : [])].join("\x1f"));

const PICTURES = [["image/png", "89504e47"], ["image/jpeg", "ffd8ff"], ["image/gif", "47494638"], ["image/webp", "52494646"], ["image/bmp", "424d"]];
export const pictureType = (bytes) => {
  const start = [...(bytes ?? []).slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return PICTURES.find(([, mark]) => start.startsWith(mark))?.[0] ?? "";
};

/** Money written with $ is not a formula, so those signs are escaped. */
export function plainDollars(text) {
  const isFormula = (body) => !/[\u0980-\u09FF]/.test(body) && (body.includes("\\") || !/[A-Za-z]{3,}/.test(body));
  const pairs = [...text.matchAll(/(?<!\\)\$\$?(.+?)(?<!\\)\$\$?/gs)].map((m) => m[1]);
  const signs = (text.replaceAll("$$", "$").match(/(?<!\\)\$/g) ?? []).length;
  return signs % 2 === 0 && pairs.every(isFormula) ? text : text.replace(/(?<!\\)\$/g, "\\$");
}

/** Text typed for a Bijoy font such as SutonnyMJ, which is gibberish anywhere else. */
const inOldFont = (prose) => (prose.match(/[†‡©ªvwKi]/g) ?? []).length > 3 && /[†‡ª]/.test(prose);
const OLD_FONT = "লেখাটা বিজয়ের পুরোনো ফন্টে মনে হচ্ছে, ইউনিকোড বাংলায় লিখুন";

/** A cell's text as the owner sees it in Excel, or what is wrong with it. */
function textOf(cell) {
  switch (cell?.kind) {
    case undefined:
    case "picture":
      return ["", ""];
    case "date":
      return ["", "এক্সেল লেখাটাকে তারিখ বানিয়ে ফেলেছে, ঘরটা Text করে আবার লিখুন"];
    case "error":
      return ["", "ঘরে এক্সেলের ভুল (যেমন #NAME?) আছে"];
    case "bool":
      return [cell.value ? "TRUE" : "FALSE", ""];
    case "number":
      return [String(Number(cell.value.toPrecision(12))), ""];
    case "percent":
      return [`${Number((cell.value * 100).toPrecision(12))}%`, ""];
  }
  return [cell.value.normalize("NFC").trim(), ""];
}

const isBlank = (cell) => !cell || (cell.kind === "text" && !cell.value.trim());

async function sheetsOf(name, bytes) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".pdf")) {
    throw new SheetError("PDF নেওয়া যায় না। PDF থেকে বাংলা লেখা ভেঙে আসে, তাই ভুল তথ্য ঢুকে যেত। Excel ফর্মে দিন।");
  }
  if (lower.endsWith(".csv")) {
    try {
      return [{ name: "CSV", rows: readCsv(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) }];
    } catch {
      throw new SheetError("CSV ফাইলটির বাংলা পড়া যাচ্ছে না। Excel থেকে .xlsx হিসেবে সেভ করে দিন।");
    }
  }
  try {
    const skip = SKIP.map(fold);
    return (await readWorkbook(bytes)).filter((s) => !skip.includes(fold(s.name)));
  } catch (e) {
    if (!(e instanceof BadFile)) throw e;
    throw new SheetError("ফাইলটি খোলা যায়নি। Excel থেকে .xlsx হিসেবে সেভ করে আবার দিন।");
  }
}

/** Rows under the headings of [columns], as { sheet, number, cells }. */
async function tableRows(name, bytes, columns, knownBy, words) {
  const keys = new Map(Object.entries(columns).map(([key, [title]]) => [fold(title), key]));
  const out = [];
  let seen = false;
  for (const { name: sheet, rows, pictures = [] } of await sheetsOf(name, bytes)) {
    let found = null;
    const at = rows.slice(0, 10).findIndex((cells) => {
      found = {};
      cells.forEach((c, i) => {
        const key = keys.get(fold(textOf(c)[0]));
        if (key) found[key] = i;
      });
      return knownBy.every((k) => k in found);
    });
    if (at < 0) continue;
    seen = true;
    const missing = Object.entries(columns).filter(([k, [, needed]]) => needed && !(k in found));
    if (missing.length) {
      throw new SheetError(`“${sheet}” শিটে এই কলাম নেই: ${missing.map(([, [title]]) => title).join(", ")}`);
    }
    const over = words.pictures ? pictures : [];
    const last = Math.max(rows.length, ...over.map((p) => p.row + 1));
    for (let i = 0; i < last; i++) {
      const line = i > at ? (rows[i] ?? []) : [];
      const cells = Object.fromEntries(Object.keys(columns).map((k) => [k, line[found[k]] ?? null]));
      const own = [...over.filter((p) => p.row === i), ...line.filter((c) => c?.kind === "picture").map((c) => c.value)];
      if (own.length || !Object.values(cells).every(isBlank)) out.push({ sheet, number: i + 1, cells, pictures: own });
    }
  }
  if (!seen) throw new SheetError(words.noHeader);
  if (!out.length) throw new SheetError(words.empty);
  if (out.length > words.most) {
    throw new SheetError(`একবারে ${words.most}টির বেশি ${words.unit} দেওয়া যায় না, ফাইলটা ভাগ করে দিন।`);
  }
  return out;
}

/** The text of every cell; problems are added to [errors]. */
function takeText(cells, columns, errors) {
  const got = {};
  for (const [key, [title]] of Object.entries(columns)) {
    const [text, problem] = textOf(cells[key]);
    got[key] = text;
    if (problem) errors.push(`${title}: ${problem}`);
  }
  return got;
}

function checkBlanks(got, columns, errors) {
  if (errors.length) return;
  const blank = Object.entries(columns).filter(([k, [, needed]]) => needed && !got[k]);
  if (blank.length) errors.push(`ফাঁকা আছে: ${blank.map(([, [title]]) => title).join(", ")}`);
}

// --------------------------------------------------------------- questions

const QUESTION = {
  topic: ["কোন পরীক্ষার কোন টপিক", true],
  stem: ["প্রশ্ন", true],
  a: ["ক", true],
  b: ["খ", true],
  c: ["গ", true],
  d: ["ঘ", true],
  answer: ["সঠিক উত্তর", true],
  explanation: ["ব্যাখ্যা", false],
  mnemonic: ["মনে রাখার কৌশল", false],
  difficulty: ["কঠিনতা", false],
  tags: ["কোন পরীক্ষায় এসেছে", false],
  picture: ["ছবি", false],
};
const LEVELS = { "সহজ": "easy", "মাঝারি": "medium", "কঠিন": "hard", easy: "easy", medium: "medium", hard: "hard" };
export const topicLabel = (t) => [t.exam, t.subject, t.title].join(" › ");

const likeness = (a, b) => {
  const pairs = (s) => new Set([...s].slice(1).map((c, i) => s[i] + c));
  const [x, y] = [pairs(a), pairs(b)];
  return (2 * [...x].filter((p) => y.has(p)).length) / (x.size + y.size || 1);
};

function findTopic(text, topics) {
  const wanted = fold(text.replace(/\s*[>›»]\s*/g, " › "));
  const exact = topics.find((t) => wanted === fold(topicLabel(t)) || wanted === fold(t.id));
  if (exact) return [exact, ""];
  const named = topics.filter((t) => wanted === fold(t.title) || wanted === fold(`${t.exam} › ${t.title}`));
  if (named.length === 1) return [named[0], ""];
  if (named.length) return [null, "এই নামের টপিক একাধিক পরীক্ষায় আছে, তালিকা থেকে পুরো নামটা বেছে নিন"];
  const near = topics
    .map((t) => [likeness(wanted, fold(topicLabel(t))), t])
    .sort((a, b) => b[0] - a[0])[0];
  const hint = near?.[0] >= 0.6 ? `। এটা কি “${topicLabel(near[1])}”?` : ", তালিকা থেকে বেছে নিন";
  return [null, `“${text}” নামে কোনো টপিক নেই${hint}`];
}

function findAnswer(text, options) {
  const mark = fold(text).replace(/^[(). ।]+|[(). ।]+$/g, "");
  const at = mark.length === 1 ? [LETTERS, "abcd", "1234"].map((s) => s.indexOf(mark)).find((i) => i >= 0) : undefined;
  const same = options.flatMap((o, i) => (o && fold(o) === fold(text) ? [i] : []));
  if (at !== undefined && same.length && !(same.length === 1 && same[0] === at)) {
    return [null, `উত্তর “${text}” দিয়ে কোন অপশন বোঝায় পরিষ্কার নয়, ক, খ, গ বা ঘ লিখুন`];
  }
  if (at !== undefined) return [at, ""];
  if (same.length === 1) return [same[0], ""];
  return [null, `সঠিক উত্তর “${text}” বোঝা যায়নি, ক, খ, গ বা ঘ লিখুন`];
}

function questionRow({ sheet, number, cells, pictures }, topics) {
  const errors = [];
  const got = takeText(cells, QUESTION, errors);
  const alone = pictures.length && Object.values(cells).every((c) => isBlank(c) || c.kind === "picture");
  // The options are in the picture itself.
  if (pictures.length && ![got.a, got.b, got.c, got.d].some(Boolean)) {
    [got.a, got.b, got.c, got.d] = [...LETTERS].map((l) => `চিত্র ${l}`);
  }
  if (alone) errors.push("এই সারিতে ছবি আছে, কিন্তু প্রশ্ন নেই। ছবিটা টেনে তার প্রশ্নের সারিতে বসান");
  else checkBlanks(got, QUESTION, errors);
  if (got.picture) errors.push("ছবির ঘরে লেখা আছে, লেখা মুছে ছবিটাই বসান");
  if (pictures.length > 1) errors.push("এক সারিতে একটাই ছবি দেওয়া যায়, সবগুলো মিলিয়ে একটা ছবি বানিয়ে বসান");
  else if (pictures.length && !pictures[0].bytes) errors.push("এক্সেলে আঁকা নকশা অ্যাপে আসে না, স্ক্রিনশট নিয়ে ছবি হিসেবে বসান");
  else if (pictures.length && !pictureType(pictures[0].bytes)) errors.push("এই ধরনের ছবি নেওয়া যায় না, স্ক্রিনশট নিয়ে বসান");
  const row = {
    sheet,
    row: number,
    status: "new",
    errors,
    stem: plainDollars(got.stem),
    options: [got.a, got.b, got.c, got.d].map(plainDollars),
    correct: null,
    picture: pictures[0] ?? null,
    topics: [],
    mnemonic: plainDollars(got.mnemonic),
    tags: got.tags.split(/[,;\n]/).map((t) => t.trim()).filter(Boolean),
  };
  if (got.topic) {
    const [topic, problem] = findTopic(got.topic, topics);
    if (topic) row.topics = [topic];
    if (problem) errors.push(problem);
  }
  const filled = row.options.filter(Boolean).map(fold);
  if (new Set(filled).size < filled.length) errors.push("দুটি অপশন একই");
  if (got.answer) {
    const [at, problem] = findAnswer(got.answer, [got.a, got.b, got.c, got.d]);
    row.correct = at;
    if (problem) errors.push(problem);
  }
  const level = Object.entries(LEVELS).find(([name]) => fold(name) === fold(got.difficulty))?.[1];
  if (got.difficulty && !level) errors.push("কঠিনতার ঘরে সহজ, মাঝারি বা কঠিন দিন");
  row.difficulty = level ?? "medium";
  if (inOldFont([row.stem, ...row.options, got.explanation].join(" "))) errors.push(OLD_FONT);
  if (errors.length) row.status = "error";
  row.explanation = errors.length ? "" : plainDollars(got.explanation) || `সঠিক উত্তর: ${row.options[row.correct]}`;
  return row;
}

export async function readQuestions(name, bytes, topics) {
  const lines = await tableRows(name, bytes, QUESTION, ["stem", "answer"], {
    noHeader: "ফাইলে আমাদের ফর্মের শিরোনামগুলো পাওয়া যায়নি। আগে ফর্ম নামিয়ে সেটাতেই প্রশ্ন লিখুন।",
    empty: "ফাইলে কোনো প্রশ্ন নেই। “প্রশ্ন” শিটে লিখে সেভ করে আবার দিন।",
    unit: "প্রশ্ন",
    most: 2000,
    pictures: true,
  });
  // The same question under another topic belongs to both; any other repeat
  // is a mistake.
  const first = new Map();
  const out = [];
  for (const line of lines) {
    const row = questionRow(line, topics);
    out.push(row);
    if (row.status === "error") continue;
    row.key = await questionKey(row.stem, row.options, row.picture && row.tags);
    if (row.picture) await keepPicture(row, row.picture.bytes, pictureType(row.picture.bytes));
    const seen = first.get(row.key);
    if (!seen) {
      first.set(row.key, row);
    } else if (fold(seen.options[seen.correct]) !== fold(row.options[row.correct])) {
      row.errors.push(`${seen.row} নম্বর সারিতে একই প্রশ্নের উত্তর অন্যটা`);
    } else if (seen.topics.some((t) => t.id === row.topics[0].id)) {
      row.errors.push(`${seen.row} নম্বর সারিতে একই প্রশ্ন আছে`);
    } else {
      seen.topics.push(row.topics[0]);
      out.pop();
    }
    if (row.errors.length) row.status = "error";
  }
  return out;
}

/** Gives [row] the picture as it will be stored. Its id stays that of the one in the file. */
export async function keepPicture(row, bytes, type) {
  row.picture.id ??= (await hash("SHA-256", (await hash("SHA-256", bytes)) + row.picture.crop.join())).slice(0, 16);
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  row.picture.src = `data:${type};base64,${btoa(text)}`;
}

/** A question as the database keeps it. */
export const questionRecord = (q) => ({
  stem_bn: q.stem,
  stem_hash: q.key,
  options_json: q.options,
  correct_index: q.correct,
  explanation_360: {
    core_bn: q.explanation, option_notes: [], mnemonic_bn: q.mnemonic, source_ref: "",
    ...(q.picture && { picture: q.picture.src, picture_id: q.picture.id }),
  },
  difficulty: q.difficulty,
  past_exam_tags: q.tags,
  has_latex: [q.stem, q.explanation, ...q.options].join(" ").replaceAll("\\$", "").includes("$"),
  status: "published",
  ai_confidence: 1,
  verifier_log: { source: "sheet" },
});

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Marks each good row as new, changed, or already there word for word. */
export function compareQuestions(rows, saved) {
  const old = new Map(saved.map((r) => [r.stem_hash, r]));
  for (const row of rows) {
    const had = row.status === "error" ? null : old.get(row.key);
    if (!had) continue;
    const now = questionRecord(row);
    const note = had.explanation_360 ?? {};
    const links = new Set((had.question_topic_map ?? []).map((m) => m.node_id));
    const unchanged =
      ["stem_bn", "options_json", "correct_index", "difficulty", "status"].every((k) => same(now[k], had[k])) &&
      ["core_bn", "mnemonic_bn", "picture_id"].every((k) => (now.explanation_360[k] ?? "") === (note[k] || "")) &&
      same(now.past_exam_tags, had.past_exam_tags ?? []) &&
      row.topics.every((t) => links.has(t.id));
    row.status = unchanged ? "same" : "update";
    row.otherPicture = !!row.picture && row.picture.id !== note.picture_id;
  }
}

// --------------------------------------------------------------- circulars

const CIRCULAR = {
  org: ["প্রতিষ্ঠানের নাম", false],
  post: ["পদের নাম", false],
  count: ["কতজন", false],
  deadline: ["আবেদনের শেষ তারিখ", true],
  published: ["আবেদন শুরু", false],
  apply_url: ["আবেদনের লিংক", false],
  website: ["প্রতিষ্ঠান বা বিজ্ঞপ্তির লিংক", false],
};
const MONTHS = ["জানুয়ারি", "ফেব্রুয়ারি", "মার্চ", "এপ্রিল", "মে", "জুন", "জুলাই", "আগস্ট", "সেপ্টেম্বর", "অক্টোবর",
  "নভেম্বর", "ডিসেম্বর"];
const MONTH_NAMES = new Map(
  [
    ...MONTHS.map((m, i) => [m, i]),
    ["জানুয়ারী", 0],
    ["ফেব্রুয়ারী", 1],
    ...["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november",
      "december"].flatMap((m, i) => [[m, i], [m.slice(0, 3), i]]),
    ["sept", 8],
  ].map(([m, i]) => [fold(m), i]),
);
const DATE = new RegExp(
  `(?<!\\d)(\\d{1,2})[-/ ]+(\\d{1,2}|${[...MONTH_NAMES.keys()].sort((a, b) => b.length - a.length).join("|")})[-/ ,]+(20\\d\\d)(?!\\d)`,
  "g",
);

/** "2027-01-15" as "১৫ জানুয়ারি ২০২৭". */
export const dayBn = (iso) => {
  const [y, m, d] = iso.split("-").map(Number);
  return bn(`${d} ${MONTHS[m - 1]} ${y}`);
};

function isoDay(year, month, day) {
  const at = new Date(Date.UTC(year, month, day));
  return at.getUTCMonth() === month && at.getUTCDate() === day ? at.toISOString().slice(0, 10) : null;
}

function dateOf(cell) {
  if (cell?.kind === "date") return [cell.value, ""];
  const [text, problem] = textOf(cell);
  if (problem || !text) return ["", problem];
  const iso = /^(20\d\d)-(\d{1,2})-(\d{1,2})$/.exec(fold(text));
  const plain = (iso ? `${iso[3]}-${iso[2]}-${iso[1]}` : fold(text)).replace(/(?<=\d)\.(?=\d)/g, "/");
  const found = [...plain.matchAll(DATE)]
    .map(([, d, m, y]) => isoDay(+y, /^\d+$/.test(m) ? +m - 1 : MONTH_NAMES.get(m), +d))
    .filter(Boolean);
  return found.length === 1
    ? [found[0], ""]
    : ["", `“${text}” তারিখ হিসেবে বোঝা যায়নি, এভাবে লিখুন: ১৫ জানুয়ারি ২০২৭`];
}

function linkOf(cell) {
  const [text, problem] = textOf(cell);
  if (problem || !text) return ["", problem];
  const url = text.includes("://") ? text : `https://${text}`;
  const parts = URL.canParse(url) ? new URL(url) : null;
  const good = parts && /^https?:$/.test(parts.protocol) && parts.hostname.includes(".") && !/\s/.test(url);
  return good ? [url, ""] : ["", `“${text}” ঠিক লিংক নয়`];
}

function circularRow({ number, cells }, today) {
  const errors = [];
  const take = (key, read) => {
    const [value, problem] = read(cells[key]);
    if (problem) errors.push(`${CIRCULAR[key][0]}: ${problem}`);
    return value;
  };
  const row = {
    row: number,
    status: "new",
    errors,
    org: oneSpace(take("org", textOf)),
    post: oneSpace(take("post", textOf)),
    deadline: take("deadline", dateOf),
    published: take("published", dateOf),
    count: 0,
  };
  const count = fold(take("count", textOf));
  const number_in = /^(\d{1,3}(?:,\d{2,3})*|\d{1,6})\s*(?:টি|জন)?$/.exec(count);
  if (number_in) row.count = +number_in[1].replaceAll(",", "");
  else if (count) errors.push("কতজন: শুধু সংখ্যা লিখুন, জানা না থাকলে ফাঁকা রাখুন");
  row.apply_url = take("apply_url", linkOf);
  row.website = take("website", linkOf);
  if (!errors.length) {
    const blank = ["org", "post", "deadline"].filter((k) => !row[k]).map((k) => CIRCULAR[k][0]);
    if (blank.length) errors.push(`ফাঁকা আছে: ${blank.join(", ")}`);
  }
  if (row.deadline) {
    if (row.deadline < today) errors.push(`শেষ তারিখ ${dayBn(row.deadline)} পার হয়ে গেছে`);
    else if (Date.parse(row.deadline) - Date.parse(today) > 366 * 86400000) {
      errors.push(`শেষ তারিখ ${dayBn(row.deadline)} এক বছরেরও পরে, সাল দেখে নিন`);
    }
    if (row.published > row.deadline) errors.push("আবেদন শুরুর তারিখ শেষ তারিখের পরে");
  }
  return row;
}

export async function readCirculars(name, bytes, today) {
  const lines = await tableRows(name, bytes, CIRCULAR, ["org", "post"], {
    noHeader: "ফাইলে সার্কুলারের ফর্মের শিরোনামগুলো পাওয়া যায়নি। আগে সার্কুলারের ফর্ম নামিয়ে সেটাতেই লিখুন।",
    empty: "ফাইলে কোনো সার্কুলার নেই। “সার্কুলার” শিটে লিখে সেভ করে আবার দিন।",
    unit: "সারি",
    most: 500,
  });
  const rows = lines.map((line) => circularRow(line, today));
  // Rows of one organisation must agree with each other.
  const first = new Map();
  const firstWith = (key, row) => first.get(key) ?? (first.set(key, row), row);
  for (const row of rows) {
    if (row.errors.length) continue;
    const org = fold(row.org);
    const twin = firstWith(JSON.stringify([org, fold(row.post)]), row);
    if (twin !== row) {
      row.errors.push(`${twin.row} নম্বর সারিতে একই প্রতিষ্ঠানের একই পদ আছে`);
      continue;
    }
    for (const key of ["apply_url", "website", "published"]) {
      if (!row[key]) continue;
      const seen = firstWith(JSON.stringify([org, row.deadline, key]), row);
      if (row[key] !== seen[key]) row.errors.push(`${CIRCULAR[key][0]} ${seen.row} নম্বর সারির সঙ্গে মেলে না`);
    }
  }
  for (const row of rows) if (row.errors.length) row.status = "error";
  return rows;
}

/**
 * One circular per organisation and deadline, as saved. One that shares a post
 * with a saved one of the same organisation is that one with something
 * changed, such as a longer deadline. Sets each row's status and returns what
 * has to be saved.
 */
export async function groupCirculars(rows, saved) {
  const groups = new Map();
  for (const row of rows) {
    if (row.status === "error") continue;
    const key = `${fold(row.org)}|${row.deadline}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const left = [...saved];
  const changed = [];
  for (const [key, members] of groups) {
    const { org, deadline } = members[0];
    const posts = new Set(members.map((r) => fold(r.post)));
    const shared = (c) => c.posts.filter((p) => posts.has(fold(p.name))).length;
    const rank = (c) => shared(c) + (c.deadline.slice(0, 10) === deadline ? 1000 : 0);
    const old = left.filter((c) => fold(c.org) === fold(org) && shared(c)).sort((a, b) => rank(b) - rank(a))[0];
    if (old) left.splice(left.indexOf(old), 1);
    const item = {
      id: old?.id ?? `own_${(await hash("SHA-1", key)).slice(0, 12)}`,
      org,
      apply_url: members.find((r) => r.apply_url)?.apply_url ?? "",
      website: members.find((r) => r.website)?.website ?? "",
      published: members.find((r) => r.published)?.published ?? null,
      deadline,
      vacancies: members.reduce((n, r) => n + r.count, 0),
      vacancy_open: members.some((r) => r.count === 0),
      posts: members.map((r) => ({ name: r.post, count: r.count })),
    };
    const kept = old && Object.entries(item).every(([k, v]) =>
      k === "posts" ? same(v, old.posts.map((p) => ({ name: p.name, count: p.count }))) : same(v, old[k]));
    const status = !old ? "new" : kept ? "same" : "update";
    for (const r of members) r.status = status;
    if (status !== "same") changed.push(item);
  }
  return changed;
}

// ---------------------------------------------------------- written papers

const WRITTEN = {
  track: ["কোন ধরনের পরীক্ষা", true],
  exam: ["পরীক্ষার নাম", true],
  year: ["সাল", true],
  subject: ["বিষয়", true],
  no: ["প্রশ্ন নম্বর", true],
  text: ["প্রশ্ন", true],
  marks: ["মান", false],
  answer: ["উত্তর বা উত্তরের সংকেত", false],
};
export const TRACKS = {
  BCS: "bcs", "ব্যাংক": "bank", "প্রাইমারি ও NTRCA": "primary_ntrca", "১১–২০ গ্রেড": "govt_grade",
  "ভর্তি": "admission", HSC: "hsc", SSC: "ssc",
};
const squeeze = (s) => fold(s).replace(/[-–—\s]/g, "");
const TRACK_KEYS = new Map(Object.entries(TRACKS).flatMap(([name, id]) => [[squeeze(name), id], [squeeze(id), id]]));
const PAPER = ["track", "exam", "year", "subject"];

function writtenRow({ number, cells }, above, today) {
  const errors = [];
  const got = takeText(cells, WRITTEN, errors);
  // Blank cells before the first filled one repeat the row above; a new exam
  // must not quietly keep the old year or subject.
  for (const key of PAPER) {
    if (got[key]) break;
    got[key] = above[key] ?? "";
  }
  for (const key of PAPER) above[key] = got[key];

  const row = { row: number, status: "new", errors, track: "" };
  for (const key of ["exam", "year", "subject", "no", "marks"]) row[key] = oneSpace(got[key]);
  row.text = plainDollars(got.text);
  row.answer = plainDollars(got.answer);
  checkBlanks(got, WRITTEN, errors);
  if (got.track) {
    row.track = TRACK_KEYS.get(squeeze(got.track)) ?? "";
    if (!row.track) {
      errors.push(`“${got.track}” নামে কোনো ধরন নেই, এর একটা লিখুন: ${Object.keys(TRACKS).join(", ")}`);
    }
  }
  if (row.year) {
    const year = /^((?:19|20)\d\d)(?:\s*[-–/]\s*\d{2,4})?$/.exec(fold(row.year));
    if (!year || +year[1] > +today.slice(0, 4) + 1) {
      errors.push(`সাল “${row.year}” ঠিক নয়, এভাবে লিখুন: ২০২৪ বা ২০২৪-২৫`);
    }
  }
  if ([...row.no].length > 14) errors.push("প্রশ্ন নম্বরের ঘরে শুধু নম্বর লিখুন, যেমন ৩(খ)");
  if (row.marks && ([...row.marks].length > 14 || !/\p{Nd}/u.test(row.marks))) {
    errors.push("মানের ঘরে সংখ্যা লিখুন, যেমন ১০ বা ২×৫=১০");
  }
  if (inOldFont(`${row.text} ${row.answer}`)) errors.push(OLD_FONT);
  return row;
}

export async function readWritten(name, bytes, today) {
  const lines = await tableRows(name, bytes, WRITTEN, ["exam", "no", "text"], {
    noHeader: "ফাইলে লিখিত প্রশ্নের ফর্মের শিরোনামগুলো পাওয়া যায়নি। আগে এই ফর্ম নামিয়ে সেটাতেই লিখুন।",
    empty: "ফাইলে কোনো প্রশ্ন নেই। “লিখিত প্রশ্ন” শিটে লিখে সেভ করে আবার দিন।",
    unit: "প্রশ্ন",
    most: 1000,
  });
  const above = {};
  const first = new Map();
  const rows = lines.map((line) => writtenRow(line, above, today));
  for (const row of rows) {
    if (!row.errors.length) {
      const parts = [row.track, ...[row.exam, row.year, row.subject].map(fold)].join("|");
      row.paper = `wp_${(await hash("SHA-1", parts)).slice(0, 12)}`;
      const key = `${row.paper} ${fold(row.no)}`;
      const twin = first.get(key);
      if (twin) row.errors.push(`${twin.row} নম্বর সারিতে এই পরীক্ষার একই নম্বরের প্রশ্ন আছে`);
      else first.set(key, row);
    }
    if (row.errors.length) row.status = "error";
  }
  return rows;
}

/** Puts ২ before ১০, and ১(ক) between ১ and ২. */
function byNumber(a, b) {
  const parts = (no) => fold(no).match(/\d+|[^\d\s().।,\-]+/g) ?? [];
  const [x, y] = [parts(a.no), parts(b.no)];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const [p, q] = [/^\d/.test(x[i]), /^\d/.test(y[i])];
    const order = p !== q ? (p ? -1 : 1) : p ? +x[i] - +y[i] : byCodePoint(x[i], y[i]);
    if (order) return order;
  }
  return x.length - y.length;
}

/** The papers that change, with the questions they had before. Sets each row's status. */
export function mergeWritten(rows, saved, now) {
  const old = new Map(saved.map((p) => [p.id, p]));
  const groups = new Map();
  for (const row of rows) {
    if (row.status !== "error") groups.set(row.paper, [...(groups.get(row.paper) ?? []), row]);
  }
  const changed = [];
  for (const [id, members] of groups) {
    const had = old.get(id);
    const questions = new Map((had?.questions ?? []).map((q) => [fold(q.no), q]));
    for (const row of members) {
      const { no, text, marks, answer } = row;
      const before = questions.get(fold(no));
      const kept = before && ["no", "text", "marks", "answer"].every((k) => before[k] === row[k]);
      row.status = !before ? "new" : kept ? "same" : "update";
      questions.set(fold(no), { no, text, marks, answer });
    }
    if (members.every((r) => r.status === "same")) continue;
    const { track, exam, year, subject } = members[0];
    changed.push({
      id,
      track_id: track,
      exam: had?.exam || exam,
      year: had?.year || year,
      subject: had?.subject || subject,
      questions: [...questions.values()].sort(byNumber),
      updated_at: now,
    });
  }
  return changed;
}

// ------------------------------------- memory cards, words, current affairs

export const SECTIONS = {
  "বাংলাদেশ": "bangladesh", "আন্তর্জাতিক": "world", "অর্থনীতি": "economy", "শিক্ষা": "education",
  "বিজ্ঞান ও প্রযুক্তি": "science", "খেলা": "sports", "চাকরি": "job",
};
const SECTION_KEYS = new Map(Object.entries(SECTIONS).flatMap(([name, id]) => [[fold(name), id], [id, id]]));
const EVERY_EXAM = "সব পরীক্ষা";

/** [known]: the columns a file of this kind is told by. [repeats]: left blank, they are as in the row above. */
const STUDY = {
  card: {
    columns: {
      track: ["কোন পরীক্ষা", false],
      deck: ["সেটের নাম", true],
      front: ["সামনের লেখা", true],
      back: ["পেছনের লেখা", true],
      hint: ["মনে রাখার কৌশল", false],
    },
    known: ["front", "back"], repeats: ["track", "deck"], more: ["deck", "hint"],
    sheet: "কার্ড", unit: "কার্ড",
  },
  word: {
    columns: {
      front: ["শব্দ", true],
      back: ["বাংলা অর্থ", true],
      pos: ["Part of speech", false],
      meaning_en: ["English meaning", false],
      synonyms: ["Synonym", false],
      antonym: ["Antonym", false],
      example_en: ["উদাহরণ বাক্য", false],
      example_bn: ["বাক্যের অর্থ", false],
      seen: ["কোন পরীক্ষায় এসেছে", false],
    },
    known: ["front", "back"], repeats: [], more: ["pos", "meaning_en", "synonyms", "antonym", "example_en", "example_bn", "seen"],
    sheet: "শব্দ", unit: "শব্দ",
  },
  affair: {
    columns: {
      day: ["তারিখ", true],
      section: ["বিভাগ", true],
      front: ["প্রশ্ন", true],
      back: ["উত্তর", true],
      detail: ["বিস্তারিত", false],
      source: ["সূত্র", false],
    },
    known: ["section", "front", "back"], repeats: ["day", "section"], more: ["section", "detail", "source"],
    sheet: "সাম্প্রতিক", unit: "তথ্য",
  },
};
const ROOM = { front: 2000, back: 4000 };

function studyRow(kind, { number, cells }, above, today) {
  const { columns, repeats, more } = STUDY[kind];
  const errors = [];
  const { day: dayCell, ...others } = cells;
  const got = takeText(others, Object.fromEntries(Object.entries(columns).filter(([k]) => k !== "day")), errors);
  if ("day" in columns) {
    const [day, problem] = dateOf(dayCell);
    got.day = day;
    if (problem) errors.push(`${columns.day[0]}: ${problem}`);
  }
  // A date that could not be read must not turn into that of the row above.
  if (!errors.length) {
    for (const key of repeats) got[key] ||= above[key] ?? "";
  }
  for (const key of repeats) above[key] = got[key];
  checkBlanks(got, columns, errors);

  const row = { row: number, status: "new", errors, kind, track: "", day: got.day || null, front: plainDollars(got.front), back: plainDollars(got.back), more: {} };
  for (const key of more) if (got[key]) row.more[key] = plainDollars(got[key]);
  if (got.track && fold(got.track) !== fold(EVERY_EXAM)) {
    row.track = TRACK_KEYS.get(squeeze(got.track)) ?? "";
    if (!row.track) errors.push(`“${got.track}” নামে কোনো পরীক্ষা নেই, এর একটা লিখুন: ${[EVERY_EXAM, ...Object.keys(TRACKS)].join(", ")}`);
  }
  if (got.section) {
    row.more.section = SECTION_KEYS.get(fold(got.section)) ?? "";
    if (!row.more.section) errors.push(`“${got.section}” নামে কোনো বিভাগ নেই, এর একটা লিখুন: ${Object.keys(SECTIONS).join(", ")}`);
  }
  if (row.day > today) errors.push(`তারিখ ${dayBn(row.day)} এখনো আসেনি, সাল দেখে নিন`);
  for (const [key, most] of Object.entries(ROOM)) {
    if (row[key].length > most) errors.push(`${columns[key][0]}: ${most} অক্ষরের বেশি লেখা যায় না`);
  }
  if (inOldFont([row.front, row.back, ...Object.values(row.more)].join(" "))) errors.push(OLD_FONT);
  return row;
}

/** Rows of cards, words or facts, by [kind]. */
export async function readStudy(kind, name, bytes, today) {
  const { columns, known, sheet, unit } = STUDY[kind];
  const lines = await tableRows(name, bytes, columns, known, {
    noHeader: "ফাইলে এই ফর্মের শিরোনামগুলো পাওয়া যায়নি। আগে এই পাতার ফর্ম নামিয়ে সেটাতেই লিখুন।",
    empty: `ফাইলে কিছু লেখা নেই। “${sheet}” শিটে লিখে সেভ করে আবার দিন।`,
    unit,
    most: 2000,
  });
  const above = {};
  const first = new Map();
  const rows = lines.map((line) => studyRow(kind, line, above, today));
  for (const row of rows) {
    if (!row.errors.length) {
      const same = kind === "card" ? [row.track, fold(row.more.deck), fold(row.front)] : [fold(row.front)];
      row.id = `${kind}_${(await hash("SHA-1", same.join("|"))).slice(0, 16)}`;
      const twin = first.get(row.id);
      if (twin) row.errors.push(`${twin.row} নম্বর সারিতে একই ${unit} আছে`);
      else first.set(row.id, row);
    }
    if (row.errors.length) row.status = "error";
  }
  return rows;
}

/** Sets each row's status, and returns what has to be saved. */
export function mergeStudy(rows, saved) {
  const old = new Map(saved.map((s) => [s.id, s]));
  const changed = [];
  for (const row of rows) {
    if (row.status === "error") continue;
    const had = old.get(row.id);
    const item = { id: row.id, kind: row.kind, track_id: row.track || null, front: row.front, back: row.back, more: row.more, day: row.day, place: row.row };
    const keys = had && new Set([...Object.keys(item.more), ...Object.keys(had.more)]);
    const kept = had && ["track_id", "front", "back", "day"].every((k) => (item[k] ?? null) === (had[k] ?? null)) &&
      [...keys].every((k) => item.more[k] === had.more[k]);
    row.status = !had ? "new" : kept ? "same" : "update";
    if (!kept) changed.push(item);
  }
  return changed;
}
