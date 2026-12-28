// Live exams: the list of them, and the form that makes one.
import * as api from "./api.js";
import { confirmDelete, h, icon, toast } from "./dom.js";
import { rich } from "./math.js";
import * as sheets from "./sheets.js";

const { bn, dayBn } = sheets;
const HOUR = 3600000;
const MOST = 200;

/** Every time here is that of Bangladesh, wherever the owner is. */
const there = (time) => new Date(new Date(time).getTime() + 6 * HOUR);
const asField = (time) => there(time).toISOString().slice(0, 16);
const fromField = (text) => (text ? new Date(`${text}:00+06:00`).toISOString() : null);

function clock(time) {
  const at = there(time);
  const [hour, minute] = [at.getUTCHours(), at.getUTCMinutes()];
  const part = hour < 4 || hour >= 20 ? "রাত" : hour < 6 ? "ভোর" : hour < 12 ? "সকাল" : hour < 15 ? "দুপুর" : hour < 18 ? "বিকেল" : "সন্ধ্যা";
  return `${part} ${bn(hour % 12 || 12)}${minute ? `:${bn(String(minute).padStart(2, "0"))}` : "টা"}`;
}
const day = (time) => dayBn(asField(time).slice(0, 10));
const hours = (e) =>
  day(e.start_at) === day(e.end_at)
    ? `${day(e.start_at)}, ${clock(e.start_at)} থেকে ${clock(e.end_at)}`
    : `${day(e.start_at)}, ${clock(e.start_at)} থেকে ${day(e.end_at)}, ${clock(e.end_at)}`;

export const isAhead = (e) => Date.now() < Date.parse(e.start_at);
export const isOver = (e) => Date.now() >= Date.parse(e.end_at);

/** [kit]: get, pageHead, empty, busy, refreshPage, go, catalogue, checkSheet, sheetLine. */
export function livePages({ get, pageHead, empty, busy, refreshPage, go, catalogue, checkSheet, sheetLine }) {
  const trackName = new Map(catalogue.exams.map((e) => [e.id, e.name]));
  const topicById = new Map(catalogue.topics.map((t) => [t.id, t]));

  // ----------------------------------------------------------------- the list

  function card(e) {
    const state = isAhead(e) ? ["new", "সামনে আসছে"] : isOver(e) ? ["same", "শেষ হয়েছে"] : ["error", "এখন চলছে"];
    const remove = h("button.plain", {
      type: "button",
      onclick: async () => {
        const note = e.sat
          ? `${bn(e.sat)} জন ছাত্রের উত্তর ও নম্বর মুছে যাবে, আর ফেরানো যাবে না। প্রশ্নগুলো থাকবে।`
          : "অ্যাপ থেকে সরে যাবে, আর ফেরানো যাবে না। প্রশ্নগুলো থাকবে।";
        if (!(await confirmDelete("পরীক্ষাটি মুছবেন?", e.title_bn, note))) return;
        await busy(remove, async () => {
          await api.live.remove(e.id);
          toast("পরীক্ষা মোছা হয়েছে।");
          await refreshPage("live");
        });
      },
    }, icon("trash"), "মুছুন");
    return h("article.card", {},
      h("p.between", {}, h("span.muted.small", {}, trackName.get(e.track_id) ?? ""), h(`em.tag.${state[0]}`, {}, state[1])),
      h("h3", {}, e.title_bn),
      h("p", {}, hours(e)),
      h("p.muted", {}, `${bn(e.question_ids.length)} প্রশ্ন, ${bn(e.minutes)} মিনিট, ভুলে ${Number(e.negative) ? `${bn(Number(e.negative))} কাটা` : "কাটা নেই"}`,
        !isAhead(e) && `, ${bn(e.sat)} জন দিয়েছে`),
      h("footer", {}, h("span"), h("div.actions", {},
        !isOver(e) && h("a.button.plain", { href: `#live/${e.id}` }, icon("pen"), "বদলান"), remove)));
  }

  async function list() {
    const all = await get("live");
    const group = (name, some) => some.length ? [h("h2.first", {}, name), ...some.map(card)] : "";
    const ahead = all.filter(isAhead).reverse(); // the nearest first
    return [
      pageHead("লাইভ পরীক্ষা", "নির্দিষ্ট সময়ে সবার জন্য একই প্রশ্ন", h("a.button.main", { href: "#live/new" }, icon("plus"), "নতুন পরীক্ষা")),
      group("এখন চলছে", all.filter((e) => !isAhead(e) && !isOver(e))),
      group("সামনে আসছে", ahead),
      group("শেষ হয়েছে", all.filter(isOver)),
      all.length ? "" : empty("এখনো কোনো লাইভ পরীক্ষা বানানো হয়নি।"),
    ].flat();
  }

  // ----------------------------------------------------------------- the form

  async function form(id) {
    const [all, bank] = await Promise.all([get("live"), get("questions")]);
    const old = all.find((e) => e.id === id);
    if (id !== "new" && !old) return [h("h1", {}, "পরীক্ষাটা আর নেই"), h("a.button", { href: "#live" }, "তালিকায় যান")];
    const begun = old && !isAhead(old);
    const byId = new Map(bank.map((q) => [q.id, q]));
    const used = new Set(all.filter((e) => e !== old).flatMap((e) => e.question_ids));

    /** Those chosen: a question of the database, or a row of a sheet that is not there yet. */
    let chosen = (old?.question_ids ?? []).map((q) => byId.get(q)).filter(Boolean).map((q) => ({ key: q.stem_hash, q }));

    const field = (props) => h("input", { required: true, disabled: begun && !props.free, ...props, free: undefined });
    const title = field({ value: old?.title_bn ?? "", maxlength: 80, placeholder: "যেমন: BCS সাপ্তাহিক লাইভ ১", free: true });
    const track = h("select", { disabled: begun, onchange: () => drawSubjects() }, catalogue.exams.map((e) => h("option", { value: e.id }, e.name)));
    track.value = old?.track_id ?? catalogue.exams[0].id;
    const start = field({ type: "datetime-local", value: old ? asField(old.start_at) : "", onchange: () => suggestEnd() });
    const end = field({ type: "datetime-local", value: old ? asField(old.end_at) : "", free: true });
    const minutes = field({ type: "number", min: 1, max: 300, value: old?.minutes ?? 30 });
    const marks = field({ type: "number", min: 0.25, max: 10, step: 0.25, value: Number(old?.marks ?? 1) });
    const negative = field({ type: "number", min: 0, max: 10, step: 0.05, value: Number(old?.negative ?? 0.25) });
    const suggestEnd = () => {
      if (start.value && (!end.value || end.value <= start.value)) end.value = asField(Date.parse(fromField(start.value)) + HOUR);
    };

    // What is chosen so far.
    const listed = h("div");
    const subjectOf = (item) =>
      (item.q ? item.q.question_topic_map.map((m) => topicById.get(m.node_id)).filter(Boolean) : item.row.topics)
        .toSorted((a, b) => (b.track === track.value) - (a.track === track.value))[0]?.subject ?? "";
    const drawChosen = () => {
      listed.replaceChildren(
        h("p.between", {}, h("b", {}, `${bn(chosen.length)}টি প্রশ্ন বাছা হয়েছে`),
          chosen.length && !begun ? h("button.plain", { type: "button", onclick: () => ((chosen = []), drawAll()) }, icon("trash"), "সব সরান") : ""),
        h("ol.chosen", {}, chosen.map((item) => h("li", {},
          h("div.grow", {}, h("p", {}, rich(item.q?.stem_bn ?? item.row.stem)),
            h("small.muted", {}, subjectOf(item), item.row && !item.known && ", নতুন, পরীক্ষা শেষ পর্যন্ত লুকানো থাকবে")),
          !begun && h("button.plain", {
            type: "button", "aria-label": "বাদ দিন", title: "বাদ দিন",
            onclick: () => ((chosen = chosen.filter((c) => c !== item)), drawAll()),
          }, icon("close"))))));
    };

    // From the question bank, by subject.
    const subjects = h("div.picks");
    const drawSubjects = () => {
      const taken = new Set(chosen.map((c) => c.key));
      const names = [...new Set(catalogue.topics.filter((t) => t.track === track.value).map((t) => t.subject))];
      const rows = names.map((name) => {
        const free = bank.filter((q) => q.status === "published" && !used.has(q.id) && !taken.has(q.stem_hash) &&
          q.question_topic_map.some((m) => {
            const t = topicById.get(m.node_id);
            return t?.track === track.value && t.subject === name;
          }));
        const many = h("input", { type: "number", min: 0, max: free.length, value: "", placeholder: "০", disabled: !free.length, "aria-label": `${name}, কয়টি` });
        return { free, many, name };
      });
      subjects.replaceChildren(
        ...rows.map((r) => h("label.pick", {}, h("span", {}, r.name, h("small.muted", {}, `${bn(r.free.length)}টি আছে`)), r.many)),
        h("button", {
          type: "button",
          onclick: () => {
            const more = [];
            const got = new Set();
            for (const { free, many } of rows) {
              const pool = free.filter((q) => !got.has(q.id));
              for (let i = Math.min(Number(many.value) || 0, pool.length); i > 0; i--) {
                const [q] = pool.splice(Math.floor(Math.random() * pool.length), 1);
                got.add(q.id);
                more.push({ key: q.stem_hash, q });
              }
            }
            if (!more.length) return toast("কোন বিষয় থেকে কয়টি প্রশ্ন, আগে লিখুন।");
            add(more);
          },
        }, icon("plus"), "এগুলো যোগ করুন"));
    };

    // From a sheet of new questions.
    const sheetSays = h("div", { "aria-live": "polite" });
    const file = h("input", {
      type: "file", accept: ".xlsx,.csv", hidden: true,
      onchange: async () => {
        const some = file.files[0];
        if (!some) return;
        choose.disabled = true;
        sheetSays.replaceChildren(h("p.muted", {}, "ফাইল পড়া হচ্ছে..."));
        try {
          const { rows } = await checkSheet(some.name, new Uint8Array(await some.arrayBuffer()));
          const bad = rows.filter((r) => r.status === "error");
          const known = new Map(bank.map((q) => [q.stem_hash, q]));
          add(rows.filter((r) => r.status !== "error").map((row) =>
            row.status === "same" && known.has(row.key) ? { key: row.key, q: known.get(row.key) } : { key: row.key, row, known: row.status !== "new" }));
          sheetSays.replaceChildren(
            bad.length ? h("p.error", {}, `${bn(bad.length)}টি সারিতে ভুল, সেগুলো নেওয়া হয়নি। ঠিক করে একই ফাইল আবার দিন।`) : "",
            ...bad.slice(0, 50).map((r) => h("article.card", {}, h("p.muted.small", {}, `সারি ${bn(r.row)}`), sheetLine(r), r.errors.map((e) => h("p.error", {}, bn(e))))));
        } catch (e) {
          sheetSays.replaceChildren(h("p.error", {}, e.message));
        } finally {
          choose.disabled = false;
          file.value = "";
        }
      },
    });
    const choose = h("button", { type: "button", onclick: () => file.click() }, icon("upload"), "এক্সেল ফাইল বেছে নিন");

    function add(more) {
      const have = new Set(chosen.map((c) => c.key));
      const fresh = more.filter((m) => !have.has(m.key));
      const room = MOST - chosen.length;
      chosen.push(...fresh.slice(0, room));
      toast(fresh.length > room ? `একটা পরীক্ষায় সর্বোচ্চ ${bn(MOST)}টি প্রশ্ন, বাকিগুলো নেওয়া হয়নি।` : `${bn(fresh.length)}টি প্রশ্ন যোগ হয়েছে।`);
      drawAll();
    }
    const drawAll = () => {
      drawChosen();
      if (!begun) drawSubjects();
    };
    drawAll();

    // Saving.
    const wrong = h("p.error", { role: "alert" });
    const save = h("button.main", { type: "submit" }, icon("check"), old ? "বদল সেভ করুন" : "পরীক্ষা বানান");
    const check = () => {
      const [from, to] = [fromField(start.value), fromField(end.value)].map((t) => Date.parse(t));
      if (begun) return to < Date.parse(old.end_at) ? "পরীক্ষা শুরু হয়ে গেছে, শেষের সময় আর এগিয়ে আনা যায় না।" : "";
      if (from <= Date.now()) return "শুরুর সময় এখনকার পরে হতে হবে।";
      if (to < from + Number(minutes.value) * 60000) return `শুরু থেকে শেষ পর্যন্ত অন্তত ${bn(minutes.value)} মিনিট থাকতে হবে।`;
      if (Number(negative.value) > Number(marks.value)) return "ভুলের জন্য কাটা নম্বর প্রশ্নের নম্বরের চেয়ে বেশি হতে পারে না।";
      return chosen.length ? "" : "একটাও প্রশ্ন বাছা হয়নি।";
    };
    const submit = async (event) => {
      event.preventDefault();
      wrong.textContent = check();
      if (wrong.textContent) return;
      save.disabled = true;
      try {
        const rows = chosen.filter((c) => c.row).map((c) => c.row);
        const ids = new Map(chosen.filter((c) => c.q).map((c) => [c.key, c.q.id]));
        if (rows.length && !begun) for (const q of await api.questions.saveHidden(rows)) ids.set(q.stem_hash, q.id);
        const question_ids = chosen.map((c) => ids.get(c.key));
        if (question_ids.some((q) => !q)) throw new api.ApiError("কিছু প্রশ্ন জমা হয়নি। আবার সেভ চাপুন।");
        await api.live.save({
          p_id: old?.id ?? null, p_track: track.value, p_title: title.value, p_start: fromField(start.value), p_end: fromField(end.value),
          p_minutes: Number(minutes.value), p_marks: Number(marks.value), p_negative: Number(negative.value), p_questions: question_ids,
        });
        toast(old ? "বদল সেভ হয়েছে।" : "পরীক্ষা তৈরি। ছাত্ররা অ্যাপে “সামনে আসছে” তালিকায় দেখবে।");
        go("live", "live", "questions");
      } catch (e) {
        wrong.textContent = e.message;
        save.disabled = false;
      }
    };

    return [
      h("a.back", { href: "#live" }, icon("left"), "লাইভ পরীক্ষা"),
      h("h1", {}, old ? "পরীক্ষা বদলান" : "নতুন লাইভ পরীক্ষা"),
      begun ? h("div.notice.bad", {}, icon("warning"), h("p", {}, "পরীক্ষা শুরু হয়ে গেছে। সবার প্রশ্ন যেন একই থাকে, তাই এখন শুধু নাম বদলানো আর শেষের সময় বাড়ানো যায়।")) : "",
      h("form.live", { onsubmit: submit },
        h("section.card.fields", {},
          h("label.wide", {}, "পরীক্ষার নাম", title),
          h("label", {}, "কোন পরীক্ষার ছাত্রদের জন্য", track),
          h("label", {}, "সময় (মিনিট)", minutes),
          h("label", {}, "শুরু", start),
          h("label", {}, "শেষ", end),
          h("label", {}, "প্রতি প্রশ্নে নম্বর", marks),
          h("label", {}, "ভুল উত্তরে কাটা", negative),
          h("p.muted.small.wide", {}, "সময় বাংলাদেশের। শুরু আর শেষের মধ্যে ছাত্ররা যখন খুশি ঢুকতে পারে, ঢোকার পর উপরের মিনিট গোনা শুরু হয়। উত্তর ও ব্যাখ্যা সবার জন্য খোলে শেষ হওয়ার এক মিনিট পরে।")),
        !begun && h("div.sources", {},
          h("section.card", {}, h("h3", {}, "প্রশ্নব্যাংক থেকে"),
            h("p.muted.small", {}, "কোন বিষয় থেকে কয়টি লিখুন, বাছাই হবে এলোমেলো। আগের কোনো লাইভে আসা প্রশ্ন বাদ থাকে। ব্যাংকের প্রশ্ন ছাত্ররা আগেই দেখে থাকতে পারে।"),
            subjects),
          h("section.card", {}, h("h3", {}, "এক্সেল দিয়ে নতুন প্রশ্ন"),
            h("p.muted.small", {}, "প্রশ্ন যোগ করার সেই একই ফর্ম। নতুন প্রশ্ন পরীক্ষা শেষ হওয়া পর্যন্ত লুকানো থাকে, তারপর নিজেই প্রশ্নব্যাংকে যায়।"),
            h("div.actions", {}, choose, h("a.button.plain", { href: "forms/questions.xlsx", download: "PrepBattle-Questions.xlsx" }, icon("download"), "ফর্ম নামান"), file),
            sheetSays)),
        h("section.card", {}, listed),
        wrong,
        h("div.actions", {}, save, h("a.button", { href: "#live" }, "বাতিল"))),
    ];
  }

  return (part) => (part ? form(part) : list());
}
