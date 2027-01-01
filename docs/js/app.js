// The admin page: what there is, adding more by Excel, and what students report.
import * as api from "./api.js";
import { confirmDelete, dialog, h, icon, toast } from "./dom.js";
import * as edits from "./edits.js";
import { rich } from "./math.js";
import { pagePicture, smallPicture } from "./picture.js";
import { isOver, livePages } from "./live.js";
import { hide, missing, readings, reason, show } from "./missing.js";
import * as sheets from "./sheets.js";

const { bn, dayBn } = sheets;
const root = document.getElementById("app");
const LETTERS = ["ক", "খ", "গ", "ঘ"];
/** A subject with fewer questions than this is marked. */
const FEW = 20;
const SHOWN = 50;

const catalogue = await (await fetch("data/catalogue.json")).json();
const topicById = new Map(catalogue.topics.map((t) => [t.id, t]));
const examName = new Map(catalogue.exams.map((e) => [e.id, e.name]));

const today = () => new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 10); // in Bangladesh
const dayOf = (time) => dayBn(new Date(Date.parse(time) + 6 * 3600000).toISOString().slice(0, 10));
const n = (count, unit) => `${bn(count)}${unit}`;

// ------------------------------------------------------------- what is loaded

const SOURCES = { feed: edits.inFeed, edits: api.edits.all, uploads: api.uploads.all, questions: api.questions.all, circulars: api.circulars.all, written: api.written.all, live: api.live.all, notices: api.notices.all, reports: api.reports.open,
  card: api.items("card").all, word: api.items("word").all, affair: api.items("affair").all, note: api.notes.all, video: api.videos.all };
const FRESH = 2 * 60000;
let loaded = {};
/** What the database has, asked again when the last answer is a few minutes old. */
function get(name) {
  if (loaded[name]?.at > Date.now() - FRESH) return loaded[name].rows;
  const rows = SOURCES[name]();
  loaded[name] = { at: Date.now(), rows };
  rows.catch(() => delete loaded[name]);
  return rows;
}

const topicsOf = (q) => q.question_topic_map.map((m) => topicById.get(m.node_id)).filter(Boolean);
let filter = { text: "", exam: "", subject: "", shown: SHOWN };

// ---------------------------------------------------------------------- pages

const PAGES = {
  home: { name: "সারসংক্ষেপ", icon: "house", show: homePage },
  questions: { name: "প্রশ্ন", icon: "exam", show: questionsPage },
  live: { name: "লাইভ পরীক্ষা", icon: "live", show: (part) => livePage(part) },
  video: { name: "ভিডিও", icon: "video", show: videosPage },
  card: { name: "পড়ার জিনিস", icon: "books", show: () => itemsPage("card") },
  notices: { name: "নোটিশ", icon: "bell", show: noticesPage },
  circulars: { name: "সার্কুলার", icon: "megaphone", show: circularsPage },
  written: { name: "লিখিত প্রশ্ন", icon: "pen", show: writtenPage },
  reports: { name: "রিপোর্ট", icon: "flag", show: reportsPage },
};
/** The parts of "পড়ার জিনিস". Those after the first have no link of their own in the menu. */
const SHELF = { card: "মুখস্থ কার্ড", word: "Vocabulary", affair: "সাম্প্রতিক", note: "নোট ও PDF" };
const INNER = {
  word: { ...PAGES.card, show: () => itemsPage("word") },
  affair: { ...PAGES.card, show: () => itemsPage("affair") },
  note: { ...PAGES.card, show: notesPage },
};

const go = (page) => {
  if (location.hash === `#${page}`) showPage();
  else location.hash = page;
};

const main = h("main");
const badge = h("span.badge", { hidden: true });
let visit = 0;

function frame() {
  const links = Object.entries(PAGES).map(([id, p]) =>
    h("a", { href: `#${id}`, "data-page": id }, icon(p.icon), h("span", {}, p.name), id === "reports" && badge));
  root.replaceChildren(
    h("div.frame", {},
      h("header", {},
        h("div.brand", {}, h("img", { src: "logo.webp", alt: "", width: 44, height: 44 }),
          h("div", {}, h("b", {}, "PrepHome"), h("small", {}, "অ্যাডমিন"))),
        h("nav", { "aria-label": "পাতা" }, links),
        h("div.who", {}, h("small", { title: api.signedInAs() }, api.signedInAs()),
          h("button.plain", { type: "button", onclick: async () => (await api.signOut(), leave()) }, "লগআউট"))),
      main));
  addEventListener("hashchange", showPage);
  showPage();
  countReports();
}

const countReports = () =>
  get("reports").then((r) => {
    badge.hidden = !r.length;
    badge.textContent = bn(r.length);
  }, () => {});

/** Draws the page of the address. A page that is slow must not cover a later one. */
async function showPage() {
  const [id, part] = location.hash.slice(1).split("/");
  const page = PAGES[id] ?? INNER[id] ?? PAGES.home;
  const link = id in INNER ? PAGES.card : page;
  const mine = ++visit;
  for (const a of root.querySelectorAll("nav a")) {
    a.toggleAttribute("aria-current", (PAGES[a.dataset.page] ?? PAGES.home) === link);
  }
  document.title = `${page.name}, PrepHome অ্যাডমিন`;
  main.replaceChildren(h("h1", {}, page.name), h("p.muted", { role: "status" }, "আনা হচ্ছে..."));
  try {
    const content = part === "add" && KINDS[id] ? await uploadPage(id) : await page.show(part);
    if (mine === visit) main.replaceChildren(...content);
  } catch (e) {
    if (mine === visit) main.replaceChildren(h("h1", {}, page.name), problem(e), retry());
  }
}

const problem = (e) => {
  if (!(e instanceof api.ApiError || e instanceof sheets.SheetError)) console.error(e);
  const text = e instanceof api.ApiError || e instanceof sheets.SheetError ? e.message : `কিছু একটা ভুল হয়েছে। ${e.message}`;
  return h("div.notice.bad", { role: "alert" }, icon("warning"), h("p", {}, text));
};
const retry = () => h("button", { type: "button", onclick: showPage }, icon("refresh"), "আবার চেষ্টা করুন");

const pageHead = (title, note, ...actions) =>
  h("div.head", {}, h("div", {}, h("h1", {}, title), h("p.muted", {}, note)), h("div.actions", {}, actions));
const addButton = (id) => h("a.button.main", { href: `#${id}/add` }, icon("upload"), "এক্সেল দিয়ে যোগ করুন");
const empty = (text) => h("p.empty", {}, text);

/** Runs [job] with the button held, and says what went wrong if it did. */
async function busy(button, job) {
  button.disabled = true;
  try {
    await job();
  } catch (e) {
    toast(e.message);
    if (!(e instanceof api.ApiError)) console.error(e);
  } finally {
    button.disabled = false;
  }
}

// ----------------------------------------------------------------------- home

async function homePage() {
  const [questions, circulars, written, reports] = await Promise.all(["questions", "circulars", "written", "reports"].map(get));
  const live = questions.filter((q) => q.status === "published");
  const running = circulars.filter((c) => c.deadline >= today()).length;
  const tile = (page, count, name, note) =>
    h("a.tile", { href: `#${page}` }, h("b", {}, bn(count)), h("span", {}, name), h("small", {}, note));

  // A question can be in several topics of one subject, and counts once there.
  const counts = new Map();
  const sets = [...live.map((q) => q.question_topic_map.map((m) => m.node_id)), ...catalogue.builtIn];
  for (const ids of sets) {
    const places = new Set(ids.map((id) => topicById.get(id)).filter(Boolean).flatMap((t) => [t.track, `${t.track}|${t.subject}`]));
    for (const p of places) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  const most = Math.max(FEW, ...catalogue.topics.map((t) => counts.get(`${t.track}|${t.subject}`) ?? 0));

  const examCard = ({ id, name }) => {
    const subjects = [...new Set(catalogue.topics.filter((t) => t.track === id).map((t) => t.subject))];
    return h("section.card", {},
      h("h3", {}, name, h("span.muted", {}, n(counts.get(id) ?? 0, "টি"))),
      subjects.map((subject) => {
        const count = counts.get(`${id}|${subject}`) ?? 0;
        const bar = h("i");
        bar.style.width = `${(count / most) * 100}%`;
        return h("button.row", {
          type: "button",
          onclick: () => {
            filter = { text: "", exam: id, subject, shown: SHOWN };
            go("questions");
          },
        },
        h("span", {}, subject), h("span.count", {}, count < FEW && h("em", {}, "কম"), bn(count)),
        h(count < FEW ? "span.bar.few" : "span.bar", {}, bar));
      }));
  };

  return [
    pageHead("সারসংক্ষেপ", "অ্যাপে এখন যা আছে"),
    h("div.tiles", {},
      tile("questions", live.length + catalogue.builtIn.length, "প্রশ্ন", `${n(live.length, "টি")} ডাটাবেসে, ${n(catalogue.builtIn.length, "টি")} অ্যাপের সঙ্গে দেওয়া`),
      tile("written", written.reduce((sum, p) => sum + p.questions.length, 0), "লিখিত প্রশ্ন", `${n(written.length, "টি")} বিষয়ের`),
      tile("circulars", running, "চলতি সার্কুলার", "আপনার যোগ করা, পোর্টালেরগুলো বাদে"),
      tile("reports", reports.length, "খোলা রিপোর্ট", reports.length ? "ছাত্ররা ভুল ধরেছে" : "সব মিটে গেছে")),
    h("h2", {}, "কোন পরীক্ষায় কত প্রশ্ন"),
    h("p.muted", {}, `কোনো বিষয়ে ${bn(FEW)}টির কম থাকলে “কম” লেখা। একই প্রশ্ন একাধিক পরীক্ষায় থাকতে পারে।`),
    h("div.exams", {}, catalogue.exams.map(examCard)),
  ];
}

// ------------------------------------------------------------------ questions

const pictureOf = (src) => h("img.figure", { src, alt: "প্রশ্নের ছবি" });

const bubbles = (q) =>
  h("ol.options", {}, q.options_json.map((text, i) =>
    h(i === q.correct_index ? "li.right" : "li", {}, h("i", {}, LETTERS[i]), h("span", {}, rich(text)),
      i === q.correct_index && h("span.sr", {}, "(সঠিক উত্তর)"))));

async function questionsPage() {
  const all = await get("questions");
  const folded = new Map(all.map((q) => [q.id, sheets.fold([q.stem_bn, ...q.options_json].join(" "))]));
  const list = h("div");

  const draw = () => {
    const wanted = sheets.fold(filter.text);
    const found = all.filter((q) => {
      if (wanted && !folded.get(q.id).includes(wanted)) return false;
      if (filter.exam === "none") return topicsOf(q).length === 0;
      if (filter.exam === "waiting") return q.status !== "published";
      return !filter.exam || topicsOf(q).some((t) => t.track === filter.exam && (!filter.subject || t.subject === filter.subject));
    });
    list.replaceChildren(
      h("p.muted", { role: "status" }, `${n(found.length, "টি")} প্রশ্ন`),
      ...found.slice(0, filter.shown).map((q) => questionCard(q)),
      found.length > filter.shown
        ? h("button", { type: "button", onclick: () => ((filter.shown += SHOWN), draw()) }, icon("more"), "আরও দেখুন")
        : found.length ? "" : empty(all.length ? "এমন কোনো প্রশ্ন নেই।" : "ডাটাবেসে এখনো কোনো প্রশ্ন নেই।"),
    );
  };

  const subject = h("select", { "aria-label": "বিষয়", onchange: () => ((filter.subject = subject.value), (filter.shown = SHOWN), draw()) });
  const fillSubjects = () => {
    const names = [...new Set(catalogue.topics.filter((t) => t.track === filter.exam).map((t) => t.subject))];
    subject.replaceChildren(h("option", { value: "" }, "সব বিষয়"), ...names.map((s) => h("option", { value: s }, s)));
    subject.value = filter.subject;
    subject.hidden = !names.length;
  };
  const exam = h("select", {
    "aria-label": "পরীক্ষা",
    onchange: () => {
      filter = { ...filter, exam: exam.value, subject: "", shown: SHOWN };
      fillSubjects();
      draw();
    },
  },
  h("option", { value: "" }, "সব পরীক্ষা"),
  catalogue.exams.map((e) => h("option", { value: e.id }, e.name)),
  all.some((q) => q.status !== "published") && h("option", { value: "waiting" }, "প্রকাশ হয়নি এমন"),
  all.some((q) => !topicsOf(q).length) && h("option", { value: "none" }, "টপিক নেই এমন"));
  exam.value = filter.exam;
  if (exam.selectedIndex < 0) exam.value = filter.exam = "";
  fillSubjects();
  draw();

  return [
    pageHead("প্রশ্ন", "ডাটাবেসে জমা প্রশ্ন, নতুনগুলো আগে", addButton("questions")),
    h("div.filters", {},
      h("label.search", {}, icon("search"), h("input", {
        type: "search", placeholder: "প্রশ্নে খুঁজুন", "aria-label": "প্রশ্নে খুঁজুন", value: filter.text,
        oninput: (e) => ((filter.text = e.target.value), (filter.shown = SHOWN), draw()),
      })),
      exam, subject),
    list,
  ];
}

/** The live exam still ahead or running that has this question. */
const liveExamOf = async (q) => (await get("live").catch(() => [])).find((e) => !isOver(e) && e.question_ids.includes(q.id));

const refreshPage = (...names) => {
  for (const name of names) delete loaded[name];
  countReports();
  return showPage();
};

function questionCard(q) {
  const note = q.explanation_360?.core_bn;
  const edit = h("button.plain", { type: "button", onclick: () => editQuestion(q) }, icon("pen"), "ঠিক করুন");
  const remove = h("button.plain", {
    type: "button",
    onclick: async () => {
      const exam = await liveExamOf(q);
      if (exam) return toast(`প্রশ্নটি “${exam.title_bn}” লাইভ পরীক্ষায় আছে। আগে সেখান থেকে বাদ দিন।`);
      if (!(await confirmDelete("প্রশ্নটি মুছবেন?", q.stem_bn, "সব ছাত্রের অ্যাপ থেকে সরে যাবে। মুছলে আর ফেরানো যাবে না।"))) return;
      await busy(remove, async () => {
        await api.questions.remove(q.id);
        const about = (await get("reports")).filter((r) => r.question_ref === q.id).map((r) => r.id);
        if (about.length) await api.reports.settle(about, true);
        toast("প্রশ্ন মোছা হয়েছে।");
        await refreshPage("questions", "reports");
      });
    },
  }, icon("trash"), "মুছুন");
  const places = topicsOf(q).map((t) => sheets.topicLabel(t));
  return h("article.card", {},
    h("p.muted.small", {}, places.length ? places.join(" • ") : "কোনো টপিকে যুক্ত নয়, তাই অ্যাপে কোনো বিষয়ে দেখায় না"),
    h("p.stem", {}, rich(q.stem_bn)),
    q.explanation_360?.picture && pictureOf(q.explanation_360.picture),
    bubbles(q),
    note && h("p.why", {}, rich(note)),
    h("footer", {},
      h("span.muted.small", {}, dayOf(q.created_at), q.status !== "published" && h("em.tag", {}, "প্রকাশ হয়নি")),
      h("div.actions", {}, edit, remove)));
}

/** How the text of a field with a formula will look, kept up to date below it. */
function preview(field) {
  const box = h("div.preview", { hidden: true });
  const draw = () => {
    box.hidden = !field.value.includes("$");
    box.replaceChildren(...rich(sheets.plainDollars(field.value)));
  };
  field.addEventListener("input", draw);
  draw();
  return box;
}

/** Changes the words or the answer of a saved question. Its topics stay. */
async function editQuestion(q, afterwards = () => {}) {
  // One that waits for its live exam stays hidden.
  const held = q.status === "draft" && !!(await liveExamOf(q));
  const live = q.status === "published" || held;
  let { picture, picture_id } = q.explanation_360 ?? {};
  return dialog("প্রশ্ন ঠিক করুন", (close) => {
    const stem = h("textarea", { rows: 3, value: q.stem_bn });
    const options = q.options_json.map((text, i) => h("input", { value: text, "aria-label": `অপশন ${LETTERS[i]}` }));
    const marks = LETTERS.map((_, i) => h("input", { type: "radio", name: "right", checked: i === q.correct_index, "aria-label": `${LETTERS[i]} সঠিক` }));
    const why = h("textarea", { rows: 3, value: q.explanation_360?.core_bn ?? "" });
    const wrong = h("p.error", { role: "alert" });
    const shown = h("div");
    const file = h("input", {
      type: "file", accept: "image/*", hidden: true,
      onchange: async () => {
        const row = { picture: { crop: [0, 0, 0, 0] } };
        try {
          const { bytes, type } = await smallPicture(file.files[0]);
          await sheets.keepPicture(row, bytes, type);
          ({ src: picture, id: picture_id } = row.picture);
          wrong.textContent = "";
        } catch {
          wrong.textContent = "ছবিটা খোলা যায়নি, অন্য একটা দিন।";
        }
        file.value = "";
        drawPicture();
      },
    });
    const drawPicture = () => shown.replaceChildren(
      picture ? pictureOf(picture) : "",
      h("div.actions", {},
        h("button", { type: "button", onclick: () => file.click() }, icon("upload"), picture ? "ছবি বদলান" : "ছবি যোগ করুন"),
        picture && h("button.plain", { type: "button", onclick: () => ((picture = picture_id = undefined), drawPicture()) }, icon("trash"), "ছবি সরান")));
    drawPicture();
    const save = h("button.main", { type: "submit" }, live ? "সেভ করুন" : "সেভ করে প্রকাশ করুন");
    return [h("form", {
      onsubmit: async (e) => {
        e.preventDefault();
        const clean = (el) => sheets.plainDollars(el.value.normalize("NFC").trim());
        const texts = options.map(clean);
        const right = marks.findIndex((m) => m.checked);
        wrong.textContent = !clean(stem) || texts.some((t) => !t) ? "প্রশ্ন আর চারটি অপশনই লিখতে হবে।"
          : new Set(texts.map(sheets.fold)).size < 4 ? "দুটি অপশন একই।" : "";
        if (wrong.textContent) return;
        save.disabled = true;
        try {
          const same = texts.every((t, i) => t === q.options_json[i]) && right === q.correct_index;
          const plain = (option) => `সঠিক উত্তর: ${option}`;
          const note = clean(why) === plain(q.options_json[q.correct_index]) ? "" : clean(why);
          await api.questions.change(q.id, {
            stem_bn: clean(stem),
            stem_hash: await sheets.questionKey(clean(stem), texts, picture && (q.past_exam_tags ?? [])),
            options_json: texts,
            correct_index: right,
            // The note under each option spoke of the old ones.
            explanation_360: { ...q.explanation_360, core_bn: note || plain(texts[right]), ...(!same && { option_notes: [] }), picture, picture_id },
            has_latex: [clean(stem), note, ...texts].join(" ").replaceAll("\\$", "").includes("$"),
            status: held ? "draft" : "published",
            updated_at: new Date().toISOString(),
          });
          close(true);
          toast("সেভ হয়েছে। ছাত্ররা অ্যাপ খুললেই ঠিকটা পাবে।");
          await afterwards();
          await refreshPage("questions", "reports");
        } catch (error) {
          wrong.textContent = error.message;
          save.disabled = false;
        }
      },
    },
    h("label", {}, "প্রশ্ন", stem, preview(stem)),
    h("fieldset", {}, h("legend", {}, "প্রশ্নের ছবি, না থাকলে ফাঁকা রাখুন"), shown, file),
    h("fieldset", {}, h("legend", {}, "অপশন, আর যেটা সঠিক সেটার গোল ঘর ভরুন"),
      options.map((o, i) => h("div.option", {}, h("label.bubble", {}, marks[i], h("i", {}, LETTERS[i])), h("div.grow", {}, o, preview(o))))),
    h("label", {}, "ব্যাখ্যা", why, preview(why)),
    wrong,
    h("div.actions", {}, h("button", { type: "button", onclick: () => close(false) }, "বাতিল"), save))];
  });
}

// ------------------------------------------------------ circulars and written

function savedCard(name, title, lines, source, id, quote = title) {
  const remove = h("button.plain", {
    type: "button",
    onclick: async () => {
      if (!(await confirmDelete("মুছে ফেলবেন?", quote, "সব ছাত্রের অ্যাপ থেকে সরে যাবে। মুছলে আর ফেরানো যাবে না।"))) return;
      await busy(remove, async () => {
        await source.remove(id);
        toast("মোছা হয়েছে।");
        await refreshPage(name);
      });
    },
  }, icon("trash"), "মুছুন");
  return h("article.card.saved", {}, h("div", {}, h("h3", {}, title), lines), remove);
}

const FROM = { govt: "সরকারি", bank: "ব্যাংক", force: "বাহিনী", university: "বিশ্ববিদ্যালয়" };
const outside = (href, text) => h("a.button", { href, target: "_blank", rel: "noopener noreferrer" }, text);

/** The form that takes a notice as files, and a way to fill it from a row below. */
function uploadForm() {
  const files = h("input", { type: "file", multiple: true, required: true, accept: "application/pdf,image/*" });
  const org = h("input", { required: true, maxlength: 160, placeholder: "যেমন সোনালী ব্যাংক পিএলসি" });
  const deadline = h("input", { type: "date", required: true, min: today() });
  const wrong = h("p.error", { role: "alert" });
  const send = h("button.main", { type: "submit" }, icon("upload"), "জমা দিন");
  const form = h("form.card", {
    novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      const [name, chosen] = [org.value.normalize("NFC").replace(/\s+/g, " ").trim(), [...files.files]];
      const pdf = chosen.filter((f) => f.type === "application/pdf");
      wrong.textContent = !chosen.length ? "বিজ্ঞপ্তির PDF বা ছবি দিন।"
        : chosen.some((f) => f.type !== "application/pdf" && !f.type.startsWith("image/")) ? "শুধু PDF আর ছবি দেওয়া যায়।"
          : chosen.length > 10 ? "সর্বোচ্চ ১০টি ফাইল দিন।"
            : pdf.some((f) => f.size > api.uploads.MOST) ? "১৫ MB-র বেশি বড় PDF নেওয়া যায় না।"
              : name.length < 3 ? "প্রতিষ্ঠানের নাম লিখুন।"
                : !deadline.value || deadline.value < today() ? "আবেদনের শেষ তারিখ দিন, আজ বা তার পরের।" : "";
      if (wrong.textContent) return;
      send.disabled = true;
      try {
        const pages = [];
        // In the order of their names, as a phone or scanner numbers them.
        for (const f of chosen.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))) pages.push(f.type === "application/pdf" ? f : await pagePicture(f));
        await api.uploads.add({ org: name, deadline: deadline.value }, pages);
        toast("জমা হয়েছে। পড়া শেষ হলে অ্যাপে নিজে থেকেই আসবে।");
        await refreshPage("uploads", "circulars");
      } catch (error) {
        wrong.textContent = error instanceof RangeError ? "একটা ছবি খুব ছোট, লেখা পড়া যাবে না। বড় ছবি দিন।"
          : error instanceof api.ApiError ? error.message : "একটা ছবি খোলা যায়নি। JPG বা PNG ছবি দিন।";
        send.disabled = false;
      }
    },
  },
  h("h3", {}, "PDF বা ছবি দিয়ে"),
  h("p.muted", {}, "টেলিটকে নেই এমন চাকরির মূল বিজ্ঞপ্তি দিন, যেমন ব্যাংকের। তিনটা AI একই কথা বললে তবেই অ্যাপে যাবে।"),
  h("label", {}, "মূল বিজ্ঞপ্তির PDF, অথবা সব পৃষ্ঠার ছবি", files),
  h("p.muted", {}, "সময় বাড়ানোর আলাদা নোটিশ থাকলে মূল বিজ্ঞপ্তির সাথে সেটাও একবারে বেছে নিন, আর নিচে নতুন শেষ তারিখ দিন।"),
  h("div.fields", {}, h("label", {}, "প্রতিষ্ঠানের নাম", org), h("label", {}, "আবেদনের শেষ তারিখ", deadline)),
  wrong,
  h("div.actions", {}, send));
  const fill = (m) => {
    org.value = m.org;
    deadline.value = m.deadline;
    form.scrollIntoView({ block: "start", behavior: "smooth" });
    files.focus({ preventScroll: true });
  };
  return { form, fill };
}

const WORKFLOW = "https://github.com/ronyjaman22/PrepBattle/actions/workflows/update-feed.yml";

/** The files given so far and what became of each. */
async function uploadsPart() {
  const [rows, seen] = await Promise.all([get("uploads"), readings()]);
  if (!rows.length) return [];
  const card = (r) => {
    const s = r.deadline < today() ? { state: "over" } : seen[r.id] ?? { state: "waiting" };
    const [tag, text] = {
      shown: ["span.tag.new", `অ্যাপে আছে, ${bn(s.posts)} ধরনের পদ${s.vacancies ? `, ${n(s.vacancies, " জন")}` : ""}। একবার মিলিয়ে দেখুন।`],
      known: ["span.tag", "এই সার্কুলার অ্যাপে আগে থেকেই আছে, তাই আবার যোগ হয়নি।"],
      stuck: ["span.tag.error", `অ্যাপে যায়নি। ${reason(s.why, dayBn)}`],
      over: ["span.tag", "আবেদনের সময় শেষ, অ্যাপে আর দেখায় না।"],
    }[s.state] ?? ["span.tag.update", s.why ? "একবার পড়া হয়েছে, নিশ্চিত হতে আবার পড়া হবে।" : "পড়ার অপেক্ষায়।"];
    const label = { shown: "অ্যাপে আছে", known: "আগেই আছে", stuck: "আটকেছে", over: "সময় শেষ" }[s.state] ?? "অপেক্ষায়";
    return savedCard("uploads", h("span", {}, r.org, h(tag, {}, label)), [
      h("p", {}, text),
      h("p.muted", {}, `শেষ ${dayBn(r.deadline)}, দেওয়া হয়েছে ${dayOf(r.created_at)} `, r.files.map((f, i) =>
        h("a", { href: api.uploads.fileUrl(f), target: "_blank", rel: "noopener noreferrer" }, r.files.length > 1 ? ` ফাইল ${bn(i + 1)}` : " ফাইল দেখুন"))),
    ], api.uploads, r.id, r.org);
  };
  const waiting = rows.some((r) => r.deadline >= today() && (seen[r.id]?.state ?? "waiting") === "waiting");
  return [
    h("h2", {}, "আপনার দেওয়া ফাইল"),
    waiting ? h("p.muted", {}, "GitHub দিনে কয়েকবার নিজে পড়ে, তাই কয়েক ঘণ্টা লাগতে পারে। তাড়া থাকলে ",
      h("a", { href: WORKFLOW, target: "_blank", rel: "noopener noreferrer" }, "এই পাতায়"), " গিয়ে Run workflow চাপুন।") : "",
    ...rows.map(card),
  ];
}

/** Recruitments other sites tell of and the app lacks. Without the list the page still works. */
async function missingPart(own, fill) {
  let list;
  try {
    list = await missing(own, today());
  } catch {
    return [h("p.muted", {}, "অন্য সাইটের তালিকাটা এখন আনা যায়নি। পরে আবার দেখুন।")];
  }
  const row = (m) => {
    const card = h("article.card.saved", {},
      h("div", {}, h("h3", {}, m.org, h("span.tag", {}, FROM[m.kind] ?? "")),
        h("p.muted", {}, [m.count ? n(m.count, " জন") : "পদসংখ্যা জানা নেই", m.deadline ? `শেষ ${dayBn(m.deadline)}` : "শেষ তারিখ জানা নেই"].join(", ")),
        m.why && h("p", {}, `মূল ফাইল নিজে পড়া হয়েছে, নেওয়া যায়নি। ${reason(m.why, dayBn)}`)),
      h("div.actions", {},
        h("button", { type: "button", onclick: () => fill(m) }, "ফাইল দিন"),
        m.source ? outside(m.source, "মূল ফাইল") : m.host && outside(`https://${m.host}/`, "মূল সাইট"),
        outside(m.link, "কোথায় দেখা গেছে"),
        h("button.plain", { type: "button", onclick: () => {
          hide(m.id);
          card.hidden = true;
          toast("তালিকা থেকে সরানো হয়েছে।", () => (show(m.id), (card.hidden = false)));
        } }, "দরকার নেই")));
    return card;
  };
  const [coming, lacking] = [list.items.filter((m) => m.coming), list.items.filter((m) => !m.coming)];
  return [
    h("h2", {}, `অন্য সাইটে আছে, আমাদের নেই: ${n(lacking.length, "টি")}`),
    h("p.muted", {}, `শুধু আপনি দেখছেন, ছাত্ররা দেখে না। এগুলো যাচাই করা নয়, তাই মূল বিজ্ঞপ্তি দেখে তারপর যোগ করুন। শেষ দেখা ${dayOf(list.updated)}।`),
    ...lacking.map(row),
    lacking.length ? "" : empty("এখন কিছু বাদ পড়েনি।"),
    coming.length ? h("details", {}, h("summary", {}, `${n(coming.length, "টি")} নিজে থেকেই আসার লাইনে আছে, কিছু করতে হবে না`), coming.map(row)) : "",
  ];
}

// ------------------------------------- circulars that came by themselves

let inApp = { text: "", shown: 8 };

/** Hides or corrects one circular; [edit] is null when nothing is changed any more. */
async function keepEdit(x, notice, edit, hidden) {
  if (edit || hidden) await api.edits.save([edits.rowOf(x.from, notice ?? x.row?.base?.notice, edit, hidden)]);
  else if (x.row) await api.edits.remove(x.from.id);
  await refreshPage("edits");
}

/** Everything the app shows that came by itself, each to be corrected or hidden. */
async function inAppPart() {
  const [feed, rows] = await Promise.all([get("feed"), get("edits")]);
  const all = edits.shown(feed, rows, today());
  const folded = new Map(all.map((x) => [x, sheets.fold([x.now.org, ...x.now.posts.map((p) => p.name)].join(" "))]));
  const list = h("div");

  const card = (x) => {
    const { now, row } = x;
    const edit = h("button", { type: "button", onclick: () => busy(edit, () => editCircular(x)) }, icon("pen"), "বদলান");
    const hide = h("button.plain", { type: "button", onclick: () => busy(hide, async () => {
      await keepEdit(x, null, row?.edit ?? null, !row?.hidden);
      toast(row?.hidden ? "ছাত্ররা আবার দেখতে পাবে।" : "লুকানো হয়েছে, ছাত্ররা আর দেখবে না।");
    }) }, row?.hidden ? "আবার দেখান" : "লুকান");
    const people = now.posts.reduce((sum, p) => sum + p.count, 0);
    return h("article.card.saved.auto", {},
      h("div", {}, h("h3", {}, now.org, row?.hidden ? h("span.tag.error", {}, "লুকানো") : "", row?.edit ? h("span.tag.update", {}, "আপনি বদলেছেন") : ""),
        h("p.short", {}, now.posts.map((p) => (p.count ? `${p.name} (${n(p.count, " জন")})` : p.name)).join(", ")),
        h("p.muted", {}, `${people ? `মোট ${n(people, " জন")}, ` : ""}শেষ ${dayBn(now.deadline)}`)),
      h("div.actions", {}, edit, hide));
  };
  const draw = () => {
    const wanted = sheets.fold(inApp.text);
    // Those the owner touched stay on top, to be found again.
    const found = all.filter((x) => folded.get(x).includes(wanted)).sort((a, b) => !!b.row - !!a.row);
    list.replaceChildren(...found.slice(0, inApp.shown).map(card),
      found.length > inApp.shown
        ? h("button", { type: "button", onclick: () => ((inApp.shown += 20), draw()) }, icon("more"), `আরও ${n(found.length - inApp.shown, "টি")} দেখুন`)
        : found.length ? "" : empty("এমন কোনো সার্কুলার নেই।"));
  };
  draw();
  const hidden = all.filter((x) => x.row?.hidden).length;
  return [
    h("h2.first", {}, `অ্যাপে নিজে থেকে আসা: ${n(all.length - hidden, "টি")}`, hidden ? h("span.tag.error", {}, `${n(hidden, "টি")} লুকানো`) : ""),
    h("p.muted", {}, "মেয়াদ বাড়লে বা কিছু ভুল পেলে এখান থেকেই বদলান। ছাত্ররা অ্যাপ খুললে নতুনটা পাবে।"),
    h("div.filters", {}, h("label.search", {}, icon("search"), h("input", {
      type: "search", placeholder: "প্রতিষ্ঠান বা পদ খুঁজুন", "aria-label": "প্রতিষ্ঠান বা পদ খুঁজুন", value: inApp.text,
      oninput: (e) => ((inApp = { text: e.target.value, shown: 8 }), draw()),
    }))),
    list,
  ];
}

/** The form for one circular. What was read from its notice can be corrected too. */
async function editCircular(x) {
  const notice = (await Promise.resolve(edits.noticeOf(x.from)).catch(() => null)) ?? x.row?.base?.notice ?? null;
  const first = edits.startOf(x.from, notice, x.row?.edit);
  return dialog("সার্কুলার বদলান", (close) => {
    const field = (label, value, props = {}) => {
      const { wide, ...rest } = props;
      const input = h("input", { value: value ?? "", ...rest });
      const before = input.value;
      // Words nobody touched stay letter for letter, or they would count as changed.
      return { input, label: h(wide ? "label.wide" : "label", {}, label, input), get text() { return input.value === before ? value ?? "" : input.value.normalize("NFC").replace(/\s+/g, " ").trim(); } };
    };
    const count = (label, value) => field(label, value === null || value === undefined ? "" : bn(value), { inputmode: "numeric" });
    const org = field("প্রতিষ্ঠানের নাম", first.org, { wide: true, maxlength: 160 });
    const deadline = field("আবেদনের শেষ তারিখ", first.deadline, { type: "date" });
    const time = field("শেষ সময়", first.end_time, { type: "time" });
    const start = field("আবেদন শুরু", first.published.slice(0, 10), { type: "date" });
    const ageOn = field("বয়স গোনা হবে যে তারিখে", first.age_on, { type: "date" });
    const apply = field("আবেদনের লিংক", first.apply_url, { type: "url", wide: true });
    const site = field("প্রতিষ্ঠানের সাইট", first.website, { type: "url", wide: true });
    const where = h("select", { onchange: () => (which.label.hidden = !["only", "except"].includes(where.value)) },
      h("option", { value: "open" }, "সব জেলার প্রার্থী"), h("option", { value: "only" }, "শুধু এই জেলাগুলোর"),
      h("option", { value: "except" }, "এই জেলাগুলো বাদে সব"), h("option", { value: "look" }, "মূল বিজ্ঞপ্তিতে দেখতে বলবে"));
    where.value = first.districts !== "listed" ? first.districts : first.only?.length ? "only" : "except";
    const which = field("জেলার নাম, কমা দিয়ে", [...(first.only ?? []), ...(first.except ?? [])].join(", "), { wide: true });
    which.label.hidden = first.districts !== "listed";

    const posts = h("div.posts");
    const rows = new Set();
    const addPost = (p, open = false) => {
      const name = field("পদের নাম", p.name, { wide: true });
      const people = count("কতজন, জানা না থাকলে ফাঁকা", p.count || null);
      const [grade, fee] = [count("গ্রেড", p.grade), count("ফি, মোট টাকা", p.fee)];
      const [low, high] = [count("বেতন শুরু", p.scale?.[0]), count("বেতন শেষ", p.scale?.[1])];
      const [young, old] = [count("বয়স কমপক্ষে", p.age?.[0]), count("বয়স সর্বোচ্চ", p.age?.[1])];
      const needs = h("textarea", { rows: 3, value: (p.needs ?? []).join("\n") });
      const title = h("summary", {}, p.name || "নতুন পদ");
      name.input.addEventListener("input", () => (title.textContent = name.text || "নতুন পদ"));
      const row = { p, name, people, grade, fee, low, high, young, old, needs, asked: needs.value };
      const box = h("details.post", { open }, title, h("div.fields", {}, name.label, people.label,
        notice && [grade.label, low.label, high.label, young.label, old.label, fee.label, h("label.wide", {}, "যোগ্যতা, এক লাইনে একটা", needs)],
        h("button.plain", { type: "button", onclick: () => (rows.delete(row), box.remove()) }, icon("trash"), "পদটা বাদ দিন")));
      row.box = box;
      rows.add(row);
      posts.append(box);
      return name.input;
    };
    first.posts.forEach((p) => addPost(p, first.posts.length === 1));

    const wrong = h("p.error", { role: "alert" });
    /** What is in the form, or in words what is wrong with it. */
    const filled = () => {
      const link = (f) => f.text === "" || /^https?:\/\/[^\s"<>]+\.[^\s"<>]+$/.test(f.text);
      if (org.text.length < 3) return "প্রতিষ্ঠানের নাম লিখুন।";
      if (!deadline.input.value || deadline.input.value < today()) return "শেষ তারিখ আজ বা তার পরের দিন। সরাতে চাইলে \"লুকান\" চাপুন।";
      if (start.input.value > deadline.input.value) return "আবেদন শুরুর তারিখ শেষ তারিখের পরে হয়ে গেছে।";
      if (!link(apply) || !link(site)) return "লিংক https:// দিয়ে শুরু করে পুরোটা দিন।";
      if (!rows.size) return "অন্তত একটা পদ রাখুন।";
      const told = [...(first.only ?? []), ...(first.except ?? [])];
      const names = which.text === told.join(", ") ? told : which.text.split(/[,،;]/).map((w) => w.trim()).filter(Boolean);
      const listed = ["only", "except"].includes(where.value);
      if (notice && listed && !names.length) return "জেলার নাম লিখুন।";
      const list = [];
      for (const r of rows) {
        const bad = (why) => ((r.box.open = true), `${r.name.text || "নতুন পদ"}: ${why}`);
        const v = Object.fromEntries(["people", "grade", "fee", "low", "high", "young", "old"].map((k) => [k, edits.number(r[k].input.value)]));
        if (!r.name.text) return bad("পদের নাম লিখুন।");
        if (Object.values(v).some(Number.isNaN)) return bad("সংখ্যার ঘরে শুধু সংখ্যা দিন।");
        if (v.grade !== null && (v.grade < 1 || v.grade > 20)) return bad("গ্রেড ১ থেকে ২০।");
        if ((v.low === null) !== (v.high === null) || (v.low !== null && v.low >= v.high)) return bad("বেতনের শুরু আর শেষ দুটোই দিন, শেষেরটা বড়।");
        if ((v.young === null) !== (v.old === null) || (v.young !== null && v.young >= v.old)) return bad("বয়সের দুটো ঘরই দিন, সর্বোচ্চটা বড়।");
        const asked = r.needs.value === r.asked ? r.p.needs ?? [] : r.needs.value.normalize("NFC").split("\n").map((t) => t.trim()).filter(Boolean);
        list.push({ ...(r.p.was && { was: r.p.was }), name: r.name.text, count: v.people ?? 0, grade: v.grade ?? undefined, fee: v.fee ?? undefined,
          scale: v.low === null ? undefined : [v.low, v.high], age: v.young === null ? undefined : [v.young, v.old], needs: asked.length || r.p.needs ? asked : undefined });
      }
      // A start with an hour in it is the same day as without.
      const published = start.input.value === first.published.slice(0, 10) ? first.published : start.input.value;
      return { org: org.text, deadline: deadline.input.value, published, apply_url: apply.text, website: site.text, end_time: time.input.value, age_on: ageOn.input.value,
        districts: listed ? "listed" : where.value, only: where.value === "only" ? names : [], except: where.value === "except" ? names : [], posts: list };
    };
    const save = h("button.main", { type: "submit" }, "সেভ করুন");
    const keep = async (button, edit, said) => {
      button.disabled = true;
      try {
        await keepEdit(x, notice, edit, x.row?.hidden ?? false);
        close(true);
        toast(said);
      } catch (error) {
        wrong.textContent = error.message;
        button.disabled = false;
      }
    };
    const back = x.row?.edit && h("button.plain", { type: "button", onclick: () => keep(back, null, "আগের মতো করা হয়েছে।") }, icon("refresh"), "আগের মতো করুন");
    return [h("form", {
      novalidate: true,
      onsubmit: (e) => {
        e.preventDefault();
        const form = filled();
        wrong.textContent = typeof form === "string" ? form : "";
        if (wrong.textContent) return;
        keep(save, edits.editOf(x.from, notice, form), x.row?.hidden ? "সেভ হয়েছে, তবে সার্কুলারটা এখনো লুকানো।" : "সেভ হয়েছে। ছাত্ররা অ্যাপ খুললে নতুনটা পাবে।");
      },
    },
    h("div.fields", {}, org.label, deadline.label, notice && time.label, start.label, notice && ageOn.label, apply.label, site.label,
      notice && [h("label.wide", {}, "কারা আবেদন করতে পারবেন", where), which.label]),
    h("fieldset", {}, h("legend", {}, `পদ, ${n(first.posts.length, "টি")}`), posts,
      h("button", { type: "button", onclick: () => addPost({ name: "" }, true).focus() }, icon("plus"), "পদ যোগ করুন")),
    notice ? "" : h("p.muted", {}, "এটার বিস্তারিত বিজ্ঞপ্তি এখনো পড়া হয়নি, তাই বেতন আর বয়সের ঘর নেই।"),
    wrong,
    h("div.actions", {}, back, h("button", { type: "button", onclick: () => close(false) }, "বাতিল"), save))];
  });
}

async function circularsPage() {
  const all = await get("circulars");
  const { form, fill } = uploadForm();
  // Without its table the rest of the page still works, and the form says what is wanting.
  const given = await uploadsPart().catch((e) => [problem(e)]);
  const inside = await inAppPart().catch((e) => [h("h2.first", {}, "অ্যাপে নিজে থেকে আসা"), problem(e instanceof TypeError || /^HTTP/.test(e.message) ? new api.ApiError("তালিকাটা এখন আনা যায়নি। পরে আবার দেখুন।") : e)]);
  const card = (c) => savedCard("circulars", c.org, [
    h("p", {}, c.posts.map((p) => (p.count ? `${p.name} (${n(p.count, " জন")})` : p.name)).join(", ")),
    h("p.muted", {}, `আবেদনের শেষ তারিখ ${dayBn(c.deadline)}`),
  ], api.circulars, c.id);
  const [running, over] = [all.filter((c) => c.deadline >= today()), all.filter((c) => c.deadline < today())];
  return [
    pageHead("সার্কুলার", "টেলিটক আর সরকারি অফিসের সাইটেরগুলো নিজে থেকেই আসে।", addButton("circulars")),
    ...inside,
    h("h2", {}, "নতুন সার্কুলার দিন"),
    form,
    ...given,
    running.length ? h("h2", {}, "এক্সেল দিয়ে যোগ করা") : "",
    ...running.map(card),
    over.length ? h("details", {}, h("summary", {}, `তারিখ পার হয়েছে ${n(over.length, "টি")}, অ্যাপে আর দেখায় না`), over.map(card)) : "",
    ...(await missingPart(running, fill)),
  ];
}

async function noticesPage() {
  const all = await get("notices");
  const title = h("input", { required: true, maxlength: 100 });
  const body = h("textarea", { rows: 4, maxlength: 2000 });
  const track = h("select", {}, h("option", { value: "" }, "সবার জন্য"), catalogue.exams.map((e) => h("option", { value: e.id }, `শুধু ${e.name}`)));
  const wrong = h("p.error", { role: "alert" });
  const send = h("button.main", { type: "submit" }, "প্রকাশ করুন");
  const form = h("form.card", {
    onsubmit: async (e) => {
      e.preventDefault();
      const clean = title.value.normalize("NFC").trim();
      wrong.textContent = clean.length < 3 ? "শিরোনাম অন্তত ৩ অক্ষরের লিখুন।" : "";
      if (wrong.textContent) return;
      send.disabled = true;
      try {
        await api.notices.add({ title_bn: clean, body_bn: body.value.normalize("NFC").trim(), track_id: track.value || null });
        toast("প্রকাশ হয়েছে। ছাত্ররা অ্যাপ খুললে ঘণ্টায় লাল ফোঁটা দেখবে।");
        await refreshPage("notices");
      } catch (error) {
        wrong.textContent = error.message;
        send.disabled = false;
      }
    },
  },
  h("label", {}, "শিরোনাম", title),
  h("label", {}, "বিস্তারিত, না লিখলেও চলে", body),
  h("label", {}, "কারা দেখবে", track),
  wrong,
  h("div.actions", {}, send));
  return [
    pageHead("নোটিশ", "অ্যাপের ঘণ্টায় দেখায়। লাইভ পরীক্ষার খবর সেখানে নিজে থেকেই আসে, আলাদা করে লিখতে হয় না।"),
    form,
    all.length ? h("h2", {}, "প্রকাশ করা নোটিশ") : "",
    ...all.map((n) => savedCard("notices", n.title_bn, [
      n.body_bn && h("p.lines", {}, n.body_bn),
      h("p.muted", {}, `${n.track_id ? `শুধু ${examName.get(n.track_id) ?? n.track_id}` : "সবার জন্য"}, ${dayOf(n.created_at)}`),
    ], api.notices, n.id)),
    all.length ? "" : empty("এখনো কোনো নোটিশ প্রকাশ করা হয়নি।"),
  ];
}

async function writtenPage() {
  const all = await get("written");
  return [
    pageHead("লিখিত প্রশ্ন", "লিখিত পরীক্ষার বিগত প্রশ্ন", addButton("written")),
    ...all.map((p) => savedCard("written", `${p.exam}, ${bn(p.year)}`, [
      h("p", {}, p.subject),
      h("p.muted", {}, `${examName.get(p.track_id) ?? p.track_id}, ${n(p.questions.length, "টি")} প্রশ্ন, ${n(p.questions.filter((q) => q.answer).length, "টির")} উত্তর আছে`),
    ], api.written, p.id)),
    all.length ? "" : empty("এখনো কোনো লিখিত প্রশ্ন নেই।"),
  ];
}

// ---------------------------------------------- cards, words, current affairs

const shelfTabs = (open) => h("nav.chips", { "aria-label": "পড়ার জিনিস" }, Object.entries(SHELF).map(([id, name]) =>
  h("a.button.chip", { href: `#${id}`, "aria-current": id === open && "page" }, name)));
const forWhom = (track) => (track ? examName.get(track) ?? track : "সব পরীক্ষা");
const sectionName = new Map(Object.entries(sheets.SECTIONS).map(([name, id]) => [id, name]));

const ITEMS = {
  card: {
    note: "ছাত্র সামনের লেখা দেখে মনে করে, উল্টে মিলিয়ে নেয়। প্রশ্নব্যাংকের প্রশ্ন থেকে কার্ড নিজে থেকেই হয়।",
    under: (r) => [r.more.deck, forWhom(r.track_id ?? r.track)].filter(Boolean).join(", "),
  },
  word: {
    note: "আপনার দেওয়া শব্দ। দৈনিক পত্রিকার শব্দ অ্যাপে নিজে থেকেই আসে।",
    under: (r) => [r.more.pos, r.more.synonyms && `Synonym: ${r.more.synonyms}`, r.more.antonym && `Antonym: ${r.more.antonym}`, r.more.seen].filter(Boolean).join(", "),
  },
  affair: {
    note: "আপনার দেওয়া তথ্য। দৈনিক পত্রিকার জরুরি তথ্য অ্যাপে নিজে থেকেই আসে।",
    under: (r) => [r.day && dayBn(r.day), sectionName.get(r.more.section), r.more.source].filter(Boolean).join(", "),
  },
};
const itemLines = (kind, r) => [
  h("p", {}, rich(r.back)),
  [r.more.hint, r.more.meaning_en, r.more.example_en, r.more.example_bn, r.more.detail].filter(Boolean).map((t) => h("p.muted.small.lines", {}, rich(t))),
  h("p.muted.small", {}, ITEMS[kind].under(r)),
];

async function itemsPage(kind) {
  const all = await get(kind);
  const folded = new Map(all.map((r) => [r.id, sheets.fold([r.front, r.back, r.more.deck ?? ""].join(" "))]));
  const list = h("div");
  let [text, shown] = ["", SHOWN];
  const draw = () => {
    const found = all.filter((r) => folded.get(r.id).includes(sheets.fold(text)));
    list.replaceChildren(
      all.length ? h("p.muted", { role: "status" }, n(found.length, "টি")) : "",
      ...found.slice(0, shown).map((r) => savedCard(kind, rich(r.front), itemLines(kind, r), api.items(kind), r.id, r.front)),
      found.length > shown
        ? h("button", { type: "button", onclick: () => ((shown += SHOWN), draw()) }, icon("more"), "আরও দেখুন")
        : found.length ? "" : empty(all.length ? "এমন কিছু নেই।" : "এখনো কিছু যোগ করা হয়নি।"));
  };
  draw();
  return [
    pageHead(SHELF[kind], ITEMS[kind].note, addButton(kind)),
    shelfTabs(kind),
    all.length > 10 ? h("div.filters", {}, h("label.search", {}, icon("search"), h("input", {
      type: "search", placeholder: "খুঁজুন", "aria-label": "খুঁজুন", oninput: (e) => ((text = e.target.value), (shown = SHOWN), draw()),
    }))) : "",
    list,
  ];
}

const sizeOf = (bytes) => (bytes < 1024 * 1024 ? `${bn(Math.max(1, Math.round(bytes / 1024)))} KB` : `${bn((bytes / 1024 / 1024).toFixed(1))} MB`);

/** The form for a new note, or for changing [had]. */
function noteForm(subjects, had, done) {
  const title = h("input", { required: true, maxlength: 150, value: had?.title ?? "" });
  const subject = h("input", { required: true, maxlength: 80, list: "subjects", value: had?.subject ?? "" });
  const body = h("textarea", { rows: had ? 12 : 7, maxlength: 60000, value: had?.body ?? "" });
  const track = h("select", {}, h("option", { value: "" }, "সব পরীক্ষা"), catalogue.exams.map((e) => h("option", { value: e.id }, e.name)));
  track.value = had?.track_id ?? "";
  const wrong = h("p.error", { role: "alert" });
  const send = h("button.main", { type: "submit" }, had ? "সেভ করুন" : "প্রকাশ করুন");
  let kept = had?.file_path ? { path: had.file_path, size: had.file_size } : null;
  let file = null;
  const shown = h("div");
  const input = h("input", {
    type: "file", accept: "application/pdf,.pdf", hidden: true,
    onchange: async () => {
      const chosen = input.files[0];
      input.value = "";
      if (!chosen) return;
      const start = new TextDecoder("latin1").decode(await chosen.slice(0, 1024).arrayBuffer());
      wrong.textContent = !start.includes("%PDF-") ? "ফাইলটা PDF নয়।"
        : chosen.size > api.notes.MOST ? `ফাইলটা ${sizeOf(chosen.size)}। ২০ MB-এর বেশি হলে নেওয়া যায় না।` : "";
      if (!wrong.textContent) file = chosen;
      drawFile();
    },
  });
  const drawFile = () => shown.replaceChildren(h("div.actions", {},
    (file || kept) && h("span.pdf", {}, icon("pdf"), file ? `${file.name}, ${sizeOf(file.size)}` : `আগের PDF, ${sizeOf(kept.size)}`),
    h("button", { type: "button", onclick: () => input.click() }, icon("upload"), file || kept ? "PDF বদলান" : "PDF বেছে নিন"),
    (file || kept) && h("button.plain", { type: "button", onclick: () => ((file = kept = null), drawFile()) }, icon("trash"), "PDF সরান")));
  drawFile();
  return h(had ? "form" : "form.card", {
    onsubmit: async (e) => {
      e.preventDefault();
      const clean = (el) => el.value.normalize("NFC").trim();
      wrong.textContent = clean(title).length < 3 ? "শিরোনাম অন্তত ৩ অক্ষরের লিখুন।"
        : !clean(subject) ? "বিষয় লিখুন।"
          : !clean(body) && !file && !kept ? "লেখা অথবা PDF, অন্তত একটা দিন।" : "";
      if (wrong.textContent) return;
      send.disabled = true;
      send.replaceChildren(file ? "PDF উঠছে, পাতা বন্ধ করবেন না..." : "জমা হচ্ছে...");
      try {
        await api.notes.save({
          title: clean(title), subject: clean(subject), body: sheets.plainDollars(clean(body)), track_id: track.value || null,
          file_path: kept?.path ?? null, file_size: kept?.size ?? null,
        }, file, had);
        toast(had ? "সেভ হয়েছে।" : "প্রকাশ হয়েছে। ছাত্ররা অ্যাপ খুললেই পাবে।");
        done?.();
        await refreshPage("note");
      } catch (error) {
        wrong.textContent = error.message;
        send.disabled = false;
        send.replaceChildren(had ? "সেভ করুন" : "প্রকাশ করুন");
      }
    },
  },
  h("datalist", { id: "subjects" }, subjects.map((s) => h("option", { value: s }))),
  h("label", {}, "শিরোনাম", title),
  h("div.fields", {}, h("label", {}, "বিষয়", subject), h("label", {}, "কোন পরীক্ষা", track)),
  h("label", {}, "নোটের লেখা, শুধু PDF দিলে ফাঁকা রাখুন", body),
  h("p.muted.small", {}, "লাইনের শুরুতে # দিলে সেটা শিরোনাম হয়, - দিলে তালিকা। সূত্র $ চিহ্নের ভেতরে লিখুন।"),
  h("div", {}, shown, input),
  wrong,
  h("div.actions", {}, done && h("button", { type: "button", onclick: done }, "বাতিল"), send));
}

async function notesPage() {
  const all = await get("note");
  const subjects = [...new Set([...all.map((r) => r.subject), ...catalogue.topics.map((t) => t.subject)])];
  const card = (r) => {
    const box = savedCard("note", r.title, [
      r.body && h("p.muted.small.lines.short", {}, r.body.slice(0, 220)),
      h("p.muted", {}, `${r.subject}, ${forWhom(r.track_id)}`),
      r.file_path && h("a.pdf", { href: api.notes.fileUrl(r.file_path), target: "_blank", rel: "noopener" }, icon("pdf"), `PDF, ${sizeOf(r.file_size)}`),
    ], api.notes, r.id);
    box.append(h("div.actions", {}, h("button.plain", {
      type: "button",
      onclick: () => dialog("নোট ঠিক করুন", (close) => [noteForm(subjects, r, () => close(true))]),
    }, icon("pen"), "ঠিক করুন"), box.lastChild));
    return box;
  };
  const used = all.reduce((sum, r) => sum + (r.file_size ?? 0), 0);
  return [
    pageHead(SHELF.note, "নোট এখানেই লিখতে পারেন, অথবা PDF দিতে পারেন। শুধু নিজের বানানো বা অনুমতি আছে এমন PDF দিন।"),
    shelfTabs("note"),
    noteForm(subjects),
    all.length ? h("h2", {}, "প্রকাশ করা নোট") : "",
    used ? h("p.muted", {}, `সব PDF মিলিয়ে ${sizeOf(used)}। Supabase-এর ফ্রি প্ল্যানে মোট ১ GB রাখা যায়।`) : "",
    ...all.map(card),
    all.length ? "" : empty("এখনো কোনো নোট প্রকাশ করা হয়নি।"),
  ];
}

// --------------------------------------------------------------------- videos

const thumbnail = (id) => h("img", { src: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, alt: "", width: 160, height: 90 });

/** The form for a new video, or for changing [had]. The link alone is enough: YouTube tells the title. */
function videoForm(all, had, done) {
  const link = h("input", { required: true, inputmode: "url", autocomplete: "off", placeholder: "https://youtu.be/...", value: had ? `https://youtu.be/${had.youtube_id}` : "" });
  const title = h("input", { required: true, maxlength: 150, value: had?.title ?? "" });
  const subject = h("input", { maxlength: 80, list: "video-subjects", value: had?.subject ?? "" });
  const track = h("select", {}, h("option", { value: "" }, "সব পরীক্ষা"), catalogue.exams.map((e) => h("option", { value: e.id }, e.name)));
  track.value = had?.track_id ?? "";
  const wrong = h("p.error", { role: "alert" });
  const send = h("button.main", { type: "submit" }, had ? "সেভ করুন" : "যোগ করুন");
  const picture = h("div.thumb", { hidden: !had }, had && thumbnail(had.youtube_id));
  let [id, filled, checked] = [had?.youtube_id ?? null, "", had ? Promise.resolve(true) : null];

  /** Looks at the link; true when that video can be added. */
  const look = async () => {
    const mine = (id = api.youtubeId(link.value));
    picture.hidden = !id;
    picture.replaceChildren(id ? thumbnail(id) : "");
    wrong.textContent = !link.value.trim() ? "" : !id ? "এটা YouTube ভিডিওর লিংক নয়।"
      : all.some((v) => v.youtube_id === id && v.id !== had?.id) ? "এই ভিডিও আগেই যোগ করা আছে।" : "";
    if (!id || wrong.textContent) return false;
    try {
      const name = await api.youtubeTitle(id);
      if (mine !== id) return false;
      if (name && (!title.value.trim() || title.value === filled)) title.value = filled = name.normalize("NFC").trim().slice(0, 150);
      return true;
    } catch (e) {
      if (mine === id) wrong.textContent = e.message;
      return false;
    }
  };
  link.addEventListener("input", () => (checked = look()));

  return h(had ? "form" : "form.card", {
    // The browser's own check would stop a press made before the title came.
    novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      if (!link.value.trim()) return void (wrong.textContent = "ভিডিওর লিংক দিন।");
      send.disabled = true;
      try {
        if (!(await (checked ??= look()))) {
          wrong.textContent ||= "লিংকটা আবার দেখুন।";
          checked = null;
          return;
        }
        const name = title.value.normalize("NFC").trim();
        if (!name) return void (wrong.textContent = "শিরোনাম লিখুন।");
        wrong.textContent = "";
        await api.videos.save({ youtube_id: id, title: name, subject: subject.value.normalize("NFC").trim(), track_id: track.value || null }, had);
        toast(had ? "সেভ হয়েছে।" : "যোগ হয়েছে। ছাত্ররা অ্যাপ খুললেই পাবে।");
        done?.();
        await refreshPage("video");
      } catch (error) {
        wrong.textContent = error.message;
      } finally {
        send.disabled = false;
      }
    },
  },
  h("datalist", { id: "video-subjects" }, [...new Set([...all.map((v) => v.subject).filter(Boolean), ...catalogue.topics.map((t) => t.subject)])].map((s) => h("option", { value: s }))),
  h("label", {}, "YouTube লিংক", link),
  picture,
  h("label", {}, "শিরোনাম, লিংক দিলে নিজে থেকেই আসে", title),
  h("div.fields", {}, h("label", {}, "বিষয়, না লিখলেও চলে", subject), h("label", {}, "কোন পরীক্ষা", track)),
  wrong,
  h("div.actions", {}, done && h("button", { type: "button", onclick: done }, "বাতিল"), send));
}

async function videosPage() {
  const all = await get("video");
  const card = (v) => {
    const box = savedCard("video", v.title, [
      h("p.muted", {}, [v.subject, forWhom(v.track_id), dayOf(v.created_at)].filter(Boolean).join(", ")),
      h("a.pdf", { href: `https://www.youtube.com/watch?v=${v.youtube_id}`, target: "_blank", rel: "noopener" }, icon("video"), "YouTube-এ দেখুন"),
    ], api.videos, v.id);
    box.classList.add("video");
    box.prepend(h("div.thumb", {}, thumbnail(v.youtube_id)));
    box.append(h("div.actions", {}, h("button.plain", {
      type: "button",
      onclick: () => dialog("ভিডিও ঠিক করুন", (close) => [videoForm(all, v, () => close(true))]),
    }, icon("pen"), "ঠিক করুন"), box.lastChild));
    return box;
  };
  return [
    pageHead("ভিডিও", "YouTube-এ ভিডিও তুলে লিংকটা এখানে দিন। Public বা Unlisted হতে হবে, Private হলে চলবে না। এখান থেকে মুছলে YouTube-এ ভিডিও থেকেই যায়।"),
    videoForm(all),
    all.length ? h("h2", {}, `অ্যাপে আছে ${n(all.length, "টি")}`) : "",
    ...all.map(card),
    all.length ? "" : empty("এখনো কোনো ভিডিও যোগ করা হয়নি।"),
  ];
}

// -------------------------------------------------------------------- reports

async function reportsPage() {
  const [reports, questions] = await Promise.all([get("reports"), get("questions")]);
  const byId = new Map(questions.map((q) => [q.id, q]));
  const groups = new Map();
  for (const r of reports) {
    const key = r.question_ref || r.stem_bn || r.id;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const card = ([ref, items]) => {
    const q = byId.get(ref);
    const ids = items.map((r) => r.id);
    const settle = h("button", {
      type: "button",
      onclick: () => busy(settle, async () => {
        await api.reports.settle(ids, true);
        toast("মিটে গেছে হিসেবে রাখা হলো।", async () => {
          await api.reports.settle(ids, false).catch((e) => toast(e.message));
          await refreshPage("reports");
        });
        await refreshPage("reports");
      }),
    }, icon("check"), "মিটে গেছে");
    return h("article.card", {},
      h("p.stem", {}, rich(q?.stem_bn ?? (items[0].stem_bn || "প্রশ্নের লেখা আসেনি"))),
      q?.explanation_360?.picture && pictureOf(q.explanation_360.picture),
      q && bubbles(q),
      h("ul.reasons", {}, items.slice(0, 20).map((r) => h("li", {}, r.reason_bn, h("small.muted", {}, dayOf(r.created_at))))),
      items.length > 20 && h("p.muted", {}, `আরও ${n(items.length - 20, "টি")} রিপোর্ট আছে।`),
      h("footer", {},
        h("span.muted.small", {}, q ? "" : /^q_\w+$/.test(ref)
          ? `অ্যাপের সঙ্গে দেওয়া প্রশ্ন (${ref}), এখান থেকে বদলানো যায় না`
          : "প্রশ্নটি ডাটাবেসে আর নেই"),
        h("div.actions", {},
          q && h("button.main", { type: "button", onclick: () => editQuestion(q, () => api.reports.settle(ids, true)) }, icon("pen"), "প্রশ্ন ঠিক করুন"),
          settle)));
  };
  return [
    pageHead("রিপোর্ট", "ছাত্ররা যেসব প্রশ্নে ভুল ধরেছে। ঠিক করে সেভ করলে রিপোর্ট নিজেই মিটে যায়।"),
    ...[...groups].map(card),
    groups.size ? "" : empty("কোনো রিপোর্ট বাকি নেই।"),
  ];
}

// --------------------------------------------------------------- Excel upload

const STATUS = { error: "ঠিক করতে হবে", new: "নতুন", update: "বদলাবে", same: "আগে থেকেই আছে" };
const tally = (rows, status) => rows.filter((r) => r.status === status).length;

const KINDS = {
  questions: {
    title: "এক্সেল দিয়ে প্রশ্ন যোগ", unit: "প্রশ্ন", form: "PrepHome-Questions.xlsx",
    formNote: "সব ঘর সাজানো আছে। পরীক্ষা ও টপিক তালিকা থেকে বেছে নেওয়া যায়।",
    fill: "প্রশ্ন লিখুন",
    fillNote: "প্রতি সারিতে একটি প্রশ্ন, চারটি অপশন আর সঠিক উত্তর। যে টপিক বেছে নেবেন, প্রশ্ন সেখানেই যাবে। প্রশ্নে ছবি থাকলে একই সারির “ছবি” ঘরে বসান।",
    async check(name, bytes) {
      const rows = await sheets.readQuestions(name, bytes, catalogue.topics);
      for (const r of rows.filter((r) => r.picture && r.status !== "error")) {
        try {
          const small = await smallPicture(new Blob([r.picture.bytes]), r.picture.crop);
          await sheets.keepPicture(r, small.bytes, small.type);
        } catch {
          r.status = "error";
          r.errors.push("ছবিটা খোলা যায়নি, স্ক্রিনশট নিয়ে আবার বসান");
        }
      }
      const good = rows.filter((r) => r.status !== "error");
      sheets.compareQuestions(rows, await api.questions.byKey(good.map((r) => r.key)));
      return {
        rows,
        async save() {
          const changed = good.filter((r) => r.status !== "same");
          const nodes = new Map(changed.map((r) => [r.key, r.topics.map((t) => t.id)]));
          const topics = [...new Map(changed.flatMap((r) => r.topics).map((t) => [t.id, t])).values()];
          await api.questions.save(changed.map(sheets.questionRecord), (key) => nodes.get(key) ?? [], topics);
        },
      };
    },
    line: (r) => [
      h("p.stem", {}, rich(r.stem || "(প্রশ্ন ফাঁকা)")),
      r.status !== "error" && [
        r.picture && pictureOf(r.picture.src),
        r.otherPicture && h("p.muted.small", {}, "আগের ছবিটা বদলে এই ছবি বসবে।"),
        bubbles({ options_json: r.options, correct_index: r.correct }),
        r.explanation && h("p.why", {}, rich(r.explanation)),
        h("p.muted.small.place", {}, r.topics.map((t) => sheets.topicLabel(t)).join(" • ")),
      ],
    ],
  },
  circulars: {
    title: "এক্সেল দিয়ে সার্কুলার যোগ", unit: "পদ", form: "PrepHome-Circulars.xlsx",
    formNote: "সব ঘর সাজানো আছে, পাশে একটা নমুনাও আছে।",
    fill: "সার্কুলার লিখুন",
    fillNote: "প্রতি সারিতে একটি পদ। একই প্রতিষ্ঠানের সব পদ অ্যাপে একটি সার্কুলারে দেখাবে।",
    async check(name, bytes) {
      const rows = await sheets.readCirculars(name, bytes, today());
      const changed = await sheets.groupCirculars(rows, await api.circulars.all());
      return { rows, save: () => api.circulars.save(changed) };
    },
    line: (r) => [
      h("p.stem", {}, r.org || "(নাম ফাঁকা)"),
      r.status !== "error" && [
        h("p", {}, `${r.post}: ${r.count ? n(r.count, " জন") : "সংখ্যা উল্লেখ নেই"}`),
        h("p.muted", {}, `আবেদনের শেষ তারিখ ${dayBn(r.deadline)}`, r.published && `, শুরু ${dayBn(r.published)}`),
        [r.apply_url, r.website].filter(Boolean).map((u) => h("p.muted.small", {}, u)),
      ],
    ],
  },
  written: {
    title: "এক্সেল দিয়ে লিখিত প্রশ্ন যোগ", unit: "প্রশ্ন", form: "PrepHome-Written.xlsx",
    formNote: "সব ঘর সাজানো আছে, পাশে একটা নমুনাও আছে।",
    fill: "প্রশ্ন লিখুন",
    fillNote: "প্রতি সারিতে একটি প্রশ্ন। পরীক্ষার নাম, সাল ও বিষয় আগের সারির মতো হলে ফাঁকা রাখা যায়।",
    async check(name, bytes) {
      const rows = await sheets.readWritten(name, bytes, today());
      const changed = sheets.mergeWritten(rows, await api.written.all(), new Date().toISOString());
      return { rows, save: () => api.written.save(changed) };
    },
    line: (r) => [
      h("p.stem", {}, r.text || "(প্রশ্ন ফাঁকা)"),
      r.status !== "error" && [
        h("p", {}, `${r.exam}, ${r.year}, ${r.subject}`),
        h("p.muted", {}, `প্রশ্ন ${r.no}`, r.marks && `, মান ${r.marks}`, r.answer ? ", উত্তর আছে" : ", উত্তর দেওয়া নেই"),
      ],
    ],
  },
};

const studyKind = (kind, unit, fillNote) => ({
  title: `এক্সেল দিয়ে ${SHELF[kind]} যোগ`, unit, form: `PrepHome-${kind}.xlsx`,
  formNote: "সব ঘর সাজানো আছে, পাশে একটা নমুনাও আছে।",
  fill: "ফর্মে লিখুন", fillNote,
  async check(name, bytes) {
    const rows = await sheets.readStudy(kind, name, bytes, today());
    const changed = sheets.mergeStudy(rows, await api.items(kind).all());
    return { rows, save: () => api.items(kind).save(changed) };
  },
  line: (r) => [h("p.stem", {}, rich(r.front || "(ফাঁকা)")), r.status !== "error" && itemLines(kind, r)],
});
KINDS.card = studyKind("card", "কার্ড", "প্রতি সারিতে একটি কার্ড: সামনে যা দেখে মনে করবে, পেছনে উত্তর। একই সেটের নাম বারবার লিখতে হয় না।");
KINDS.word = studyKind("word", "শব্দ", "প্রতি সারিতে একটি শব্দ বা idiom আর তার বাংলা অর্থ। বাকি ঘর যতটা জানা আছে।");
KINDS.affair = studyKind("affair", "তথ্য", "প্রতি সারিতে একটি তথ্য, প্রশ্ন আর উত্তর হিসেবে, সঙ্গে ঘটনার তারিখ।");

const livePage = livePages({
  get, pageHead, empty, busy, refreshPage, catalogue,
  go: (page, ...stale) => {
    for (const name of stale) delete loaded[name];
    go(page);
  },
  checkSheet: KINDS.questions.check,
  sheetLine: KINDS.questions.line,
});

async function uploadPage(id) {
  const kind = KINDS[id];
  const result = h("div", { "aria-live": "polite" });
  const input = h("input", { type: "file", accept: ".xlsx,.csv", hidden: true });
  const choose = h("button.main", { type: "button", onclick: () => input.click() }, icon("upload"), "ফাইল বেছে নিন");
  let turn = 0;

  const read = async (file) => {
    if (!file) return;
    const mine = ++turn;
    choose.disabled = true;
    result.replaceChildren(h("p.muted", {}, "ফাইল পড়া হচ্ছে..."));
    try {
      const checked = await kind.check(file.name, new Uint8Array(await file.arrayBuffer()));
      if (mine === turn) result.replaceChildren(...report(file.name, checked));
    } catch (e) {
      result.replaceChildren(problem(e));
    } finally {
      choose.disabled = false;
    }
  };
  input.addEventListener("change", () => {
    read(input.files[0]);
    input.value = ""; // so that the corrected file can be chosen again
  });

  const report = (name, { rows, save }) => {
    const ready = tally(rows, "new") + tally(rows, "update");
    const bad = tally(rows, "error");
    let only = bad ? "error" : "";
    const list = h("div");
    const chips = h("div.chips");
    const draw = () => {
      const chip = (status, label, count) =>
        h("button.chip", { type: "button", "aria-pressed": String(only === status), onclick: () => ((only = status), draw()) }, `${label} ${bn(count)}`);
      chips.replaceChildren(chip("", "সব", rows.length),
        ...Object.entries(STATUS).filter(([s]) => tally(rows, s)).map(([s, label]) => chip(s, label, tally(rows, s))));
      const some = rows.filter((r) => !only || r.status === only);
      list.replaceChildren(
        ...some.slice(0, 200).map((r) => h("article.card", {},
          h("p.between", {}, h("span.muted.small", {}, `সারি ${bn(r.row)}`), h(`em.tag.${r.status}`, {}, STATUS[r.status])),
          kind.line(r),
          r.errors.map((e) => h("p.error", {}, bn(e))))),
        some.length > 200 ? h("p.muted", {}, `প্রথম ২০০টি দেখানো হলো, মোট ${n(some.length, "টি")}।`) : "");
    };
    draw();
    const store = h("button.main", {
      type: "button",
      disabled: !ready,
      onclick: async () => {
        store.disabled = choose.disabled = true;
        store.replaceChildren("জমা হচ্ছে...");
        try {
          await save();
          delete loaded[id];
          result.replaceChildren(h("div.notice.good", {}, icon("done"), h("p", {},
            `${n(tally(rows, "new"), "টি")} নতুন ${kind.unit} যোগ হয়েছে, ${n(tally(rows, "update"), "টি")} বদলেছে। ছাত্ররা অ্যাপ খুললেই পাবে।`,
            bad ? ` ${n(bad, "টি")} সারি বাদ পড়েছে, ঠিক করে একই ফাইল আবার দিন।` : "")),
          h("a.button", { href: `#${id}` }, "তালিকায় দেখুন"));
        } catch (e) {
          result.replaceChildren(problem(e), h("p.muted", {}, "একই ফাইল আবার দিলেই হবে, কিছুই দুবার জমা হবে না।"));
        } finally {
          choose.disabled = false;
        }
      },
    }, icon("check"), ready ? `${n(ready, "টি")} ${kind.unit} জমা করুন` : "জমা করার মতো কিছু নেই");
    return [
      h("h2", {}, name),
      h("div.bar-actions", {}, store, bad ? h("span.error", {}, `ভুল থাকা ${n(bad, "টি")} সারি জমা হবে না।`) : ""),
      chips, list,
    ];
  };

  const step = (number, title, note, action) =>
    h("section.card.step", {}, h("h3", {}, h("i", {}, bn(number)), title), h("p.muted", {}, note), action);
  const steps = h("div.steps", {
    ondragover: (e) => e.preventDefault(),
    ondrop: (e) => {
      e.preventDefault();
      if (!choose.disabled) read(e.dataTransfer.files[0]);
    },
  },
  step(1, "ফর্ম নামান", kind.formNote,
    h("a.button", { href: `forms/${id}.xlsx`, download: kind.form }, icon("download"), "এক্সেল ফর্ম নামান")),
  step(2, kind.fill, kind.fillNote),
  step(3, "আপলোড করুন", "আগে মিলিয়ে দেখাবে কোন সারিতে কী ভুল। আপনি বললে তবেই জমা হবে।", [choose, input]));

  return [h("a.back", { href: `#${id}` }, icon("left"), SHELF[id] ?? PAGES[id].name), h("h1", {}, kind.title), steps, result];
}

// -------------------------------------------------------------------- sign-in

function leave(message = "") {
  loaded = {};
  removeEventListener("hashchange", showPage);
  visit++;
  for (const box of document.querySelectorAll("dialog")) box.close();
  signInPage(message);
}
api.onSignedOut(() => leave("লগইনের মেয়াদ শেষ। আবার লগইন করুন।"));

function signInPage(message = "") {
  const email = h("input", { type: "email", autocomplete: "username", required: true, autofocus: true });
  const password = h("input", { type: "password", autocomplete: "current-password", required: true });
  const wrong = h("p.error", { role: "alert" }, message);
  const enter = h("button.main", { type: "submit" }, "লগইন করুন");
  document.title = "PrepHome অ্যাডমিন";
  root.replaceChildren(h("form.sign-in", {
    onsubmit: async (e) => {
      e.preventDefault();
      enter.disabled = true;
      wrong.textContent = "";
      try {
        await api.signIn(email.value.trim(), password.value);
        frame();
      } catch (error) {
        wrong.textContent = error.message;
        password.value = "";
        enter.disabled = false;
      }
    },
  },
  h("img", { src: "logo.webp", alt: "", width: 80, height: 80 }),
  h("h1", {}, "PrepHome অ্যাডমিন"),
  h("label", {}, "ইমেইল", email),
  h("label", {}, "পাসওয়ার্ড", password),
  wrong, enter));
}

if (window.top !== window.self) {
  root.textContent = "এই পাতা অন্য সাইটের ভেতরে খোলা যায় না।";
} else {
  try {
    (await api.resume()) ? frame() : signInPage();
  } catch (e) {
    if (api.signedInAs()) root.replaceChildren(h("div.sign-in", {}, problem(e), h("button", { type: "button", onclick: () => location.reload() }, icon("refresh"), "আবার চেষ্টা করুন")));
    else signInPage(e.message);
  }
}
