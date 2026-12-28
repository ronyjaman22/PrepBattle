"""Makes the app's own daily newspaper in two separate editions.

The Bangla edition is written from Bangla newspapers and the English edition
from English ones such as The Daily Star. Neither is a translation of the
other: each has its own stories, facts and sources.

Newspapers own their sentences and photos, but nobody owns a fact. So every
story is written afresh from the facts the papers report, names the papers it
used, and keeps only what job and admission exams can ask.

Steps for each edition: gather the day's reports, choose the stories, read the
chosen articles in full, write them in batches, check every item against its
reports, then publish. Anything that cannot be traced to a report is dropped,
and a paper that ends up too thin is not published. What did pass is kept in
unfinished.json, so the next round adds to it instead of starting again.
"""

from __future__ import annotations

import json
import re
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

from .feeds import _NOT_EXAM, BD_TIME, Fetcher, _words_in, collect_reports, fold, full_text, http_get
from .gemini_client import DAY_SPENT

SECTIONS = {
    "bangladesh": "বাংলাদেশ",
    "economy": "অর্থনীতি",
    "job": "চাকরি",
    "education": "শিক্ষা",
    "world": "আন্তর্জাতিক",
    "science": "বিজ্ঞান ও প্রযুক্তি",
    "sports": "খেলা",
    "opinion": "মতামত",
}
LANGUAGES = {"bn": "Bangla", "en": "English"}
KEEP_EDITIONS = 366  # a year; about 130 KB each
MIN_STORIES, MIN_FACTS, MIN_WORDS = 15, 12, 8  # stories and facts per language
MAX_REPORTS = 160  # headlines per language to choose from
MAX_STORIES = 32
BATCH = 8  # stories written in one request
PRESS_HOUR = 5  # Bangladesh time; the evening before is fully reported by then
_COPY_RUN = 9  # this many words in a row from one report, sums and dates aside, count as copying
ENOUGH = 24  # with this many stories, those turned down are not written again
PAGE_GAP = 1.0  # seconds between two pages of the same newspaper
BUSY_WAIT = 300  # seconds to wait when Gemini is too crowded to answer

Ask = Callable[[str, str], dict[str, Any]]

# ---------------------------------------------------------------------------
# Writing
# ---------------------------------------------------------------------------
CHOOSER_PROMPT = f"""You are the news editor of a daily newspaper for Bangladeshi job and admission candidates (BCS, bank, primary teacher, NTRCA, university admission).
You receive the headlines and opening lines of today's reports as JSON. Choose {MAX_STORIES} stories, or fewer if the day has fewer good ones, so the paper covers the day as fully as a real newspaper.

Prefer what an exam could ask: state posts, laws, constitution, elections, treaties, summits, international bodies, wars and truces, budgets, GDP, reserves, loans, policy rates, trade, education policy, recruitment, science, environment, records, awards, major sport.
Leave out crime, accidents, party quarrels, celebrity gossip, recipes, lifestyle, and predictions. An editorial or analysis may be chosen under "opinion" when it is built on facts and figures.
Put reports about the same event together in one story. Cover every section that has suitable news. Put the most important story first.
Some stories may be written already; their titles are under "written". Never choose a report about an event that is listed there.
Return JSON: {{"stories": [{{"section": one of {list(SECTIONS)}, "reports": ["r3", "r41"]}}]}}"""

_WRITER = """You write the {language} edition of a daily newspaper for Bangladeshi job and admission candidates.
You receive the stories chosen for today, each with its reports, as JSON. Use ONLY facts stated in those reports. Never add background, dates, names, numbers or causes from memory.

Write every story you receive, in {style}
Length follows the report: 3 to 6 paragraphs when it is detailed, one paragraph when it only gives a line or two. The first paragraph says what happened, who, where and when. The next ones give the figures, the background and what comes next. Keep every figure, name and date a candidate should know.
Write in your own words. Never reuse a report's sentence or headline and never quote more than a few words. A program throws out every story that has {run} words in a row the same as in a report, lists of places and long titles included; only sums and dates are not counted. So never go through a report sentence by sentence: take the facts, then build new sentences with another order, another verb, and long sentences split or joined. Spell names exactly as the reports do.
If something is a claim, a plan or an opinion, say whose it is. A bill is not a law, a proposal is not a decision and "may" is not "will". A headline never says more than the report does. Say which month or year a figure is from. A story in the "opinion" section says which newspaper or writer argues what.
Return JSON:
{{
 "stories": [{{"id": "a1", "section": "as given", "sources": ["r3"], "title": "", "body": ["paragraph", "paragraph"]}}],
 "facts": [{{"story": "a1", "q": "short exam question", "a": "short answer"}}]{words}
}}
Give one or two facts for every story that has something an exam could ask, each answered by its own story. A question must make sense to someone who has not read the paper: name the event and its month and year, and never write "today", "new" or "this year". All text is in {language}."""

_WORDS_SHAPE = """,
 "words": [{"word": "", "pos": "noun|verb|adjective|adverb", "source": "r5", "bn": "Bangla meaning", "meaning_en": "short definition", "synonyms": ["", ""], "antonym": "", "example_en": "your own new sentence", "example_bn": ""}]"""

WRITER_PROMPTS = {
    "bn": _WRITER.format(
        language="Bangla",
        run=_COPY_RUN,
        style="simple, correct, standard Bangla as a good Bangla daily would print it.",
        words="",
    ),
    "en": _WRITER.format(
        language="English",
        run=_COPY_RUN,
        style="the plain, precise newspaper English of a quality daily such as The Daily Star, with British spelling.",
        words=_WORDS_SHAPE,
    )
    + """
Also give 4 to 6 words from these reports that are common in BCS, bank and admission tests; skip easy words and names. Where it reads naturally, use these words in your stories.""",
}

REWRITER_NOTE = """

These stories were written once and turned down. Each comes with its "draft" and the "problem" found in it. Write each one again under the same id, so that the problem is gone: where wording was copied, say that part, and the sentences around it, in a new way; where a number, name or claim is not in the reports, leave it out."""

REVIEWER_PROMPT = """You are a strict fact checker. You receive newspaper reports and items written from them.
An item passes only if EVERY claim in it (who, what, number, date, place, cause) is stated in the reports it cites, claims and opinions are given to the right person, and the answer to a fact is unambiguous.
Reject an item that presents a plan, bill, claim or estimate as settled, whose title goes further than the reports, or whose question cannot be understood without reading the story.
For words, an item passes only if the Bangla meaning, definition, synonyms and antonym are correct for the word as used.
Return JSON: {"rejected": [{"id": "", "reason": ""}]}. Use an empty list if all pass."""

# ---------------------------------------------------------------------------
# Checking
# ---------------------------------------------------------------------------
_BN_DIGITS = str.maketrans("০১২৩৪৫৬৭৮৯", "0123456789")
_NUMBER_WORDS = {
    "2": ("two", "second", "twice", "দুই", "দু", "দ্বিতীয়"), "3": ("three", "third", "তিন", "তৃতীয়"),
    "4": ("four", "fourth", "চার", "চতুর্থ"), "5": ("five", "fifth", "পাঁচ", "পঞ্চম"),
    "6": ("six", "sixth", "ছয়", "ষষ্ঠ"), "7": ("seven", "seventh", "সাত", "সপ্তম"),
    "8": ("eight", "eighth", "আট", "অষ্টম"), "9": ("nine", "ninth", "নয়টি", "নবম"),
    "10": ("ten", "tenth", "দশ", "দশম"), "11": ("eleven", "এগারো", "একাদশ"), "12": ("twelve", "বারো", "দ্বাদশ"),
}
_WORD_RE = re.compile(r"[A-Za-z]+(?:['’-][A-Za-z]+)*|[\u0980-\u09ff]+|\d+")


# Sums and dates can only be written one way, so they do not count as wording.
_AMOUNTS = set(
    fold(
        "হাজার লাখ লক্ষ কোটি দশমিক শতাংশ টাকা টাকার ডলার ডলারের সাল সালে সালের জানুয়ারি ফেব্রুয়ারি মার্চ এপ্রিল মে জুন জুলাই "
        "আগস্ট সেপ্টেম্বর অক্টোবর নভেম্বর ডিসেম্বর thousand million billion trillion lakh crore percent point tk taka dollars "
        "january february march april june july august september october november december"
    ).split()
)


def _numbers(text: str) -> set[str]:
    plain = re.sub(r"(?<=\d),(?=\d)", "", text.translate(_BN_DIGITS))
    plain = re.sub(r"(?<=\d) (?:দশমিক|point) (?=\d)", ".", plain)
    return {n.rstrip("0").rstrip(".") if "." in n else n.lstrip("0") or "0" for n in re.findall(r"\d+(?:\.\d+)?", plain)}


def _word_numbers(text: str) -> set[str]:
    low = fold(text)
    found = set()
    for digit, names in _NUMBER_WORDS.items():
        for name in map(fold, names):
            pattern = rf"\b{name}\b" if name.isascii() else rf"(?<![\u0980-\u09ff]){name}(?:টি|টা|জন|বার)?(?=\s|$|[।,])"
            if re.search(pattern, low):
                found.add(digit)
    return found


def _words(text: str) -> list[str]:
    return [w.lower() for w in _WORD_RE.findall(fold(text).translate(_BN_DIGITS))]


def _copied(text: str, report: str) -> str:
    """The first run of words taken from the report, or an empty string."""
    own, theirs = _words(text), f" {' '.join(_words(report))} "
    for i in range(len(own)):
        run, counted = "", 0
        for word in own[i:]:
            run = f"{run} {word}".strip()
            if f" {run} " not in theirs:
                break
            counted += not (word.isdecimal() or word in _AMOUNTS)
            if counted == _COPY_RUN:
                return run
    return ""


def _names(text: str) -> set[str]:
    """Capitalised words that do not start a sentence."""
    return {m.lower() for m in re.findall(r"(?<=[a-z0-9,;] )([A-Z][A-Za-z]{2,})", text)}


# Names any writer may use without seeing them in a report.
_COMMON_NAMES = set(
    "monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september "
    "october november december united states american washington british european finnish dutch bangladesh bangladeshi".split()
)


def _known(name: str, source_words: set[str]) -> bool:
    """True for a name in the reports or a form of it, as Ethiopian is of Ethiopia."""
    if name in source_words or name in _COMMON_NAMES or name.rstrip("s") in source_words:
        return True
    return len(name) >= 5 and any(len(w) >= 4 and w[:4] == name[:4] for w in source_words)


def problems(texts: list[str], reports: list[dict[str, Any]], today: date) -> list[str]:
    """Reasons an item cannot be trusted. Empty when it passes."""
    out = []
    source = "\n".join(f"{r['title']}\n{r['text']}" for r in reports)
    # Reports say "3 January" without a year; near New Year that is next year's.
    years = {str((today + timedelta(days=d)).year) for d in (-60, 0, 60)}
    if re.search(r"\blast year\b|গত বছর|গেল বছর", source, re.I):
        years.add(str(today.year - 1))
    allowed = _numbers(source) | _word_numbers(source) | years
    for text in texts:
        extra = (_numbers(text) | _word_numbers(text)) - allowed
        if extra:
            out.append(f"number not in the reports: {', '.join(sorted(extra))}")
        run = next(filter(None, (_copied(text, f"{r['title']}\n{r['text']}") for r in reports)), "")
        if run:
            out.append(f"copies a report's wording: {run}")
    known = set(re.findall(r"[a-z]+", source.lower())) | {r["source"].lower() for r in reports}
    known |= {w for r in reports for w in r["source"].lower().split()}
    unknown = {n for t in texts for n in _names(t) if not _known(n, known)}
    if unknown:
        out.append(f"name not in the reports: {', '.join(sorted(unknown))}")
    return sorted(set(out))


def _text(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def _texts(value: Any) -> list[str]:
    items = value if isinstance(value, list) else [value]
    return [t for t in map(_text, items) if t]


def _in_reports(word: str, text: str) -> bool:
    """True when [word] or a regular form of it is used in the text."""
    w = word.lower()
    stem = w[:-1] if w.endswith(("e", "y")) else w
    return re.search(rf"\b{re.escape(stem)}(?:e|y|s|es|ed|d|ing|ies|ied|ly|al|ion|ions|ment|ments)?\b", text.lower()) is not None


def check(draft: dict[str, Any], reports: dict[str, dict[str, Any]], today: date, lang: str, used_words: set[str]) -> tuple[dict[str, Any], list[str]]:
    """Keep only items that hold up. Returns the clean edition and what was cut."""
    cut: list[str] = []
    stories: list[dict[str, Any]] = []
    for raw in draft.get("stories", []):
        refs = [r for r in raw.get("sources", []) if r in reports]
        story = {
            "id": _text(raw.get("id")),
            "section": raw.get("section"),
            "title": _text(raw.get("title")),
            "body": _texts(raw.get("body")),
            "sources": refs,
        }
        why = problems([story["title"], *story["body"]], [reports[r] for r in refs], today)
        if not refs or len(refs) != len(raw.get("sources", [])):
            why.append("cites an unknown report")
        if any(reports[r]["lang"] != lang for r in refs):
            why.append("comes from a paper in the other language")
        if story["section"] not in SECTIONS or not all(story[k] for k in ("id", "title", "body")):
            why.append("incomplete")
        if any(bool(re.search(r"[\u0980-\u09ff]", t)) != (lang == "bn") for t in (story["title"], *story["body"])):
            why.append("written in the wrong language")
        if _words_in(fold(story["title"]), _NOT_EXAM):
            why.append("not exam material")
        if why:
            cut.append(f"story {story['id']}: {'; '.join(why)}")
        else:
            stories.append(story)

    kept = {s["id"]: s for s in stories}
    facts = []
    for n, raw in enumerate(draft.get("facts", []), 1):
        story = kept.get(_text(raw.get("story")))
        fact = {k: _text(raw.get(k)) for k in ("q", "a")}
        if story is None or not all(fact.values()):
            cut.append(f"fact {n}: story missing or incomplete")
            continue
        why = problems([fact["q"], fact["a"]], [reports[r] for r in story["sources"]], today)
        if why:
            cut.append(f"fact {n}: {'; '.join(why)}")
        else:
            facts.append({"id": f"{story['id']}-f{n}", "story": story["id"], "section": story["section"], **fact})

    words = []
    seen = set(used_words)
    english = {k: f"{r['title']} {r['text']}" for k, r in reports.items() if r["lang"] == "en"}
    for raw in draft.get("words", []):
        w = {k: _text(raw.get(k)) for k in ("word", "pos", "source", "bn", "meaning_en", "antonym", "example_en", "example_bn")}
        w["synonyms"] = _texts(raw.get("synonyms"))[:4]
        key = w["word"].lower()
        if not all(w[k] for k in ("word", "pos", "bn", "meaning_en", "example_en", "example_bn")) or not w["synonyms"]:
            cut.append(f"word {key}: incomplete")
        elif key in seen:
            cut.append(f"word {key}: already taught recently")
        elif not _in_reports(key, english.get(w["source"], "")):
            cut.append(f"word {key}: not in the report it cites")
        elif not _in_reports(key, w["example_en"]) or not re.search(r"[\u0980-\u09ff]", w["bn"]):
            cut.append(f"word {key}: example or Bangla meaning is wrong")
        else:
            seen.add(key)
            words.append({"id": f"w-{key}", **w})
    return {"stories": stories, "facts": facts, "words": words}, cut


def review(edition: dict[str, Any], reports: dict[str, dict[str, Any]], ask: Ask) -> tuple[dict[str, Any], list[str]]:
    """A second, separate reading that looks only for unsupported claims."""
    cited = {r for s in edition["stories"] for r in s["sources"]} | {w["source"] for w in edition["words"]}
    payload = {"reports": {r: reports[r] for r in sorted(cited)}, **edition}
    rejected = {_text(i.get("id")): _text(i.get("reason")) for i in ask(REVIEWER_PROMPT, json.dumps(payload, ensure_ascii=False)).get("rejected", [])}
    gone = {s["id"] for s in edition["stories"] if s["id"] in rejected}
    clean = {
        "stories": [s for s in edition["stories"] if s["id"] not in gone],
        "facts": [f for f in edition["facts"] if f["id"] not in rejected and f["story"] not in gone],
        "words": [w for w in edition["words"] if w["id"] not in rejected],
    }
    return clean, [f"reviewer cut {k}: {v}" for k, v in rejected.items()]


# ---------------------------------------------------------------------------
# Files
# ---------------------------------------------------------------------------
def _load(path: Path) -> dict[str, Any]:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _save(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def gather(now: datetime, get: Fetcher = http_get) -> tuple[dict[str, dict[str, Any]], list[str]]:
    """Today's usable reports, keyed r1, r2, ... Exam-related ones come first."""
    found, errors = collect_reports(now, get)
    found.sort(key=lambda r: (r["important"], r["published_at"]), reverse=True)
    kept = [r for lang in LANGUAGES for r in [x for x in found if x["lang"] == lang][:MAX_REPORTS]]
    return {f"r{i}": r for i, r in enumerate(kept, 1)}, errors


def read_in_full(reports: list[dict[str, Any]], get: Fetcher = http_get, gap: float = PAGE_GAP) -> None:
    """Replace feed summaries with the whole article, one page at a time per paper."""
    papers: dict[str, list[dict[str, Any]]] = {}
    for r in reports:
        if not r.get("feeds_only"):
            papers.setdefault(urlsplit(r["url"]).netloc, []).append(r)

    def read(queue: list[dict[str, Any]]) -> None:
        for n, r in enumerate(queue):
            if n:
                time.sleep(gap)
            try:
                text = full_text(get(r["url"]))
            except Exception:  # The summary from the feed still stands.
                continue
            if len(text) > len(r["text"]):
                r["text"] = text

    with ThreadPoolExecutor(max_workers=6) as pool:
        list(pool.map(read, papers.values()))


def write(lang: str, reports: dict[str, dict[str, Any]], ask: Ask, today: date, used_words: set[str], get: Fetcher = http_get,
          edition: dict[str, Any] | None = None, keep: Callable[[], None] = lambda: None) -> tuple[dict[str, Any], list[str]]:
    """Choose, read, write and check one language's edition.

    Adds to [edition] when one was begun earlier. [keep] is called whenever it has grown.
    """
    edition = {"stories": [], "facts": [], "words": []} if edition is None else edition
    taken = {s["url"] for story in edition["stories"] for s in story["sources"]}
    own = {k: r for k, r in reports.items() if r["lang"] == lang and r["url"] not in taken}
    # A number of its own for every round, so that no two stories share an id.
    begun = len(edition["stories"])
    tag = f"{lang}{begun}r" if begun else lang
    pack = {k: {"source": r["source"], "topic": r["topic"], "title": r["title"], "text": r["text"][:220]} for k, r in own.items()}
    picks = []
    for p in ask(CHOOSER_PROMPT, json.dumps({"date": today.isoformat(), "written": [s["title"] for s in edition["stories"]], "reports": pack}, ensure_ascii=False)).get("stories", []):
        refs = [r for r in p.get("reports", []) if r in own][:4]
        if refs and p.get("section") in SECTIONS:
            picks.append({"section": p["section"], "refs": refs})
    picks = picks[: max(BATCH, MAX_STORIES - begun)]
    read_in_full([own[r] for r in dict.fromkeys(r for p in picks for r in p["refs"])], get)

    cut: list[str] = []
    used = used_words | {w["word"].lower() for w in edition["words"]}
    refused: list[dict[str, Any]] = []

    def given(section: str, refs: list[str]) -> dict[str, Any]:
        return {"section": section, "reports": {r: {f: own[r][f] for f in ("source", "title", "text")} for r in refs}}

    def press(name: str, prompt: str, stories: list[dict[str, Any]]) -> None:
        """Have some stories written, and add those that hold up to the edition."""
        try:
            draft = ask(prompt, json.dumps({"date": today.isoformat(), "stories": stories}, ensure_ascii=False))
            for item in draft.get("stories", []):
                item["id"] = f"{name}-{item.get('id')}"
            for item in draft.get("facts", []):
                item["story"] = f"{name}-{item.get('story')}"
            clean, gone = check(draft, own, today, lang, used)
            clean, more = review(clean, own, ask) if any(clean.values()) else (clean, [])
        except (RuntimeError, ValueError, OSError) as exc:  # One bad batch must not stop the press.
            cut.append(f"{name}: {exc}")
            return
        cut.extend(gone + more)
        used.update(w["word"].lower() for w in clean["words"])
        name_sources(clean, own)
        for key, items in clean.items():
            edition[key] += items
        keep()
        for story in draft.get("stories", []):
            why = [c for c in gone + more if c.startswith((f"story {story['id']}: ", f"reviewer cut {story['id']}: "))]
            refs = [r for r in story.get("sources", []) if r in own]
            if why and refs and story.get("section") in SECTIONS:
                old = {"title": story.get("title"), "body": story.get("body")}
                refused.append({"id": story["id"], **given(story["section"], refs), "draft": old, "problem": why[0]})

    for n in range(0, len(picks), BATCH):
        press(f"{tag}{n}", WRITER_PROMPTS[lang], [given(**p) for p in picks[n : n + BATCH]])
    if len(edition["stories"]) < ENOUGH:
        again, refused = refused, []
        for n in range(0, len(again), BATCH):
            press(f"{tag}-again{n}", WRITER_PROMPTS[lang] + REWRITER_NOTE, again[n : n + BATCH])
    return edition, cut


def name_sources(edition: dict[str, Any], reports: dict[str, dict[str, Any]]) -> None:
    """Put the newspaper and its address where the number of a report stood."""
    for story in edition["stories"]:
        seen: dict[str, dict[str, str]] = {}
        for ref in story["sources"]:
            r = reports[ref]
            seen.setdefault(r["source"], {"paper": r["source"], "url": r["url"]})
        story["sources"] = list(seen.values())
    for word in edition["words"]:
        word["source"] = reports[word["source"]]["source"]


def thin(lang: str, edition: dict[str, Any]) -> str:
    """What is wrong with an edition too small to print, or an empty string."""
    n = {k: len(edition[k]) for k in ("stories", "facts", "words")}
    if n["stories"] < MIN_STORIES or n["facts"] < MIN_FACTS or (lang == "en" and n["words"] < MIN_WORDS):
        return f"{LANGUAGES[lang]} edition too thin to publish: {n}"
    return ""


def publish(paper: dict[str, dict[str, Any]], out_dir: Path, day: date, now: datetime) -> Path:
    folder = out_dir / "papers"
    path = folder / f"{day.isoformat()}.json"
    stamp = now.astimezone(timezone.utc).isoformat(timespec="seconds")
    _save(path, {"version": 2, "date": day.isoformat(), "updated_at": stamp, **paper})
    dates = sorted((p.stem for p in folder.glob("20??-??-??.json")), reverse=True)
    for old in dates[KEEP_EDITIONS:]:
        (folder / f"{old}.json").unlink()
    _save(folder / "index.json", {"version": 2, "updated_at": stamp, "dates": dates[:KEEP_EDITIONS]})
    return path


def make_edition(
    out_dir: Path,
    ask: Ask | None,
    now: datetime | None = None,
    get: Fetcher = http_get,
    drafts: dict[str, dict[str, Any]] | None = None,
    reports: dict[str, dict[str, Any]] | None = None,
    force: bool = False,
    patience: float = 0,
) -> dict[str, Any]:
    """Write, check and publish today's paper unless it already exists.

    [drafts] holds editions already written, by language; they are checked the
    same way. For [patience] seconds a paper that is still too thin is worked on
    further, with a pause whenever Gemini is too crowded to answer.
    """
    until = time.monotonic() + patience
    now = now or datetime.now(timezone.utc)
    day = now.astimezone(BD_TIME).date()
    folder = out_dir / "papers"
    if (folder / f"{day.isoformat()}.json").exists() and not force:
        return {"ok": True, "date": day.isoformat(), "skipped": "today's edition is already out"}
    if now.astimezone(BD_TIME).hour < PRESS_HOUR and not force:
        return {"ok": True, "date": day.isoformat(), "skipped": f"the paper is written after {PRESS_HOUR}:00"}
    if drafts is None and ask is None:
        raise RuntimeError("GEMINI_API_KEY is missing, so nobody can write today's edition")
    errors: list[str] = []
    if reports is None:
        reports, errors = gather(now, get)
    recent = [_load(folder / f"{(day - timedelta(days=d)).isoformat()}.json") for d in range(1, 31)]
    used = {w["word"].lower() for e in recent for w in e.get("en", {}).get("words", [])}
    # Holds only our own stories, never a newspaper's text: it is published with the rest.
    begun = folder.parent / "unfinished.json"
    old = _load(begun)
    paper: dict[str, dict[str, Any]] = old["paper"] if old.get("date") == day.isoformat() and not force else {}
    cut: list[str] = []

    def keep() -> None:
        _save(begun, {"date": day.isoformat(), "paper": paper})

    for lang in LANGUAGES:
        if drafts is not None:
            paper[lang], gone = check(drafts[lang], reports, day, lang, used)
            name_sources(paper[lang], reports)
            cut += gone
        edition = paper.setdefault(lang, {"stories": [], "facts": [], "words": []})
        # Finished before the other language is begun: requests to Gemini are few.
        while problem := thin(lang, edition):
            if drafts is not None:
                raise ValueError(f"{problem}. Cut: {cut}")
            size = len(edition["stories"])
            try:
                gone = write(lang, reports, ask, day, used, get, edition, keep)[1]
            except RuntimeError as exc:  # not even the stories could be chosen
                gone = [str(exc)]
            cut += gone
            problem = thin(lang, edition)
            if not problem:
                break
            busy = any("Gemini API failed" in c for c in gone)
            wait = BUSY_WAIT if busy else 0
            stuck = any(DAY_SPENT in c for c in gone) or (not busy and len(edition["stories"]) == size)
            if stuck or time.monotonic() + wait >= until:
                raise ValueError(f"{problem}. Cut: {cut}")
            time.sleep(wait)
    counts = {lang: {k: len(v) for k, v in e.items()} for lang, e in paper.items()}
    path = publish(paper, out_dir, day, now)
    begun.unlink(missing_ok=True)
    return {"ok": True, "date": day.isoformat(), "file": str(path), **counts, "papers": dict(Counter(r["source_id"] for r in reports.values() if "source_id" in r)), "cut": cut, "errors": errors}
