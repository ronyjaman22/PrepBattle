"""Collects newspaper reports for the daily paper, and government circulars.

Copyright rule: the reports are working material for daily_paper.py. They are
never published or stored; the app shows only our own writing.
Circulars are facts from Teletalk's public government job portal.

Standard library only, so it runs anywhere Python 3.10+ does.
"""

from __future__ import annotations

import gzip
import hashlib
import html
import json
import re
import unicodedata
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit, urlunsplit

BD_TIME = timezone(timedelta(hours=6))
REPORT_HOURS = 30  # one day, plus a little overlap with yesterday evening
JOB_HOURS = 72  # recruitment news stays useful for longer
PER_FEED_LIMIT = 30
LEAD_CHARS = 900
JOBS_API = "https://alljobs.teletalk.com.bd/api/v1/published-jobs/search"

# (section link, topic). Topic None means "decide from the headline".
SOURCES: list[dict[str, Any]] = [
    {
        "id": "prothomalo", "name": "প্রথম আলো", "lang": "bn",
        "feeds": [("https://www.prothomalo.com/feed/", None)],
    },
    {
        "id": "banglatribune", "name": "বাংলা ট্রিবিউন", "lang": "bn",
        "feeds": [
            ("https://www.banglatribune.com/feed/jobs", "job"),
            ("https://www.banglatribune.com/feed/educations", "education"),
            ("https://www.banglatribune.com/feed/business", "economy"),
            ("https://www.banglatribune.com/feed/foreign", "world"),
            ("https://www.banglatribune.com/feed/national", "bangladesh"),
            ("https://www.banglatribune.com/feed/tech-and-gadget", "science"),
            ("https://www.banglatribune.com/feed/sport", "sports"),
        ],
    },
    {
        "id": "ittefaq", "name": "দৈনিক ইত্তেফাক", "lang": "bn",
        "feeds": [
            ("https://www.ittefaq.com.bd/feed/jobs", "job"),
            ("https://www.ittefaq.com.bd/feed/education", "education"),
            ("https://www.ittefaq.com.bd/feed/world-news", "world"),
            ("https://www.ittefaq.com.bd/feed/national", "bangladesh"),
            ("https://www.ittefaq.com.bd/feed/business", "economy"),
        ],
    },
    {
        "id": "bbcbangla", "name": "বিবিসি বাংলা", "lang": "bn",
        "feeds": [("https://feeds.bbci.co.uk/bengali/rss.xml", None)],
    },
    {
        "id": "dhakatribune", "name": "Dhaka Tribune", "lang": "en",
        "feeds": [
            ("https://www.dhakatribune.com/feed/business", "economy"),
            ("https://www.dhakatribune.com/feed/world", "world"),
            ("https://www.dhakatribune.com/feed/science-technology-environment", "science"),
            ("https://www.dhakatribune.com/feed/bangladesh", "bangladesh"),
            ("https://www.dhakatribune.com/feed/sport", "sports"),
        ],
    },
    {
        "id": "dailystar", "name": "The Daily Star", "lang": "en",
        "feeds": [
            ("https://www.thedailystar.net/news/bangladesh/rss.xml", "bangladesh"),
            ("https://www.thedailystar.net/news/world/rss.xml", "world"),
            ("https://www.thedailystar.net/news/rss.xml", None),
            ("https://www.thedailystar.net/business/rss.xml", "economy"),
            ("https://www.thedailystar.net/sports/rss.xml", "sports"),
            ("https://www.thedailystar.net/tech-startup/rss.xml", "science"),
            ("https://www.thedailystar.net/opinion/rss.xml", "opinion"),
        ],
    },
    {
        "id": "prothomaloen", "name": "Prothom Alo English", "lang": "en",
        "feeds": [("https://en.prothomalo.com/feed/", None)],
    },
    {
        # Asks crawlers to wait between pages, so only its feeds are read.
        "id": "tbs", "name": "The Business Standard", "lang": "en", "feeds_only": True,
        "feeds": [
            ("https://www.tbsnews.net/economy/rss.xml", "economy"),
            ("https://www.tbsnews.net/bangladesh/rss.xml", "bangladesh"),
            ("https://www.tbsnews.net/world/rss.xml", "world"),
        ],
    },
    {
        "id": "unnews", "name": "UN News", "lang": "en",
        "feeds": [("https://news.un.org/feed/subscribe/en/news/all/rss.xml", "world")],
    },
]

Fetcher = Callable[[str], bytes]


def http_get(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "PrepFeedReader/1.0"})
    with urllib.request.urlopen(req, timeout=25) as resp:
        data = resp.read()
    return gzip.decompress(data) if data[:2] == b"\x1f\x8b" else data


def fold(text: str) -> str:
    """One spelling for letters that Unicode can encode two ways (য়, ড়, ঢ়)."""
    return unicodedata.normalize("NFC", text).lower()


# ---------------------------------------------------------------------------
# News
# ---------------------------------------------------------------------------
# Section names found in article links and RSS categories.
_SECTIONS: list[tuple[str, tuple[str, ...]]] = [
    ("job", ("chakri", "jobs", "job", "career", "চাকরি", "ক্যারিয়ার", "নিয়োগ")),
    ("education", ("education", "campus", "শিক্ষা", "ক্যাম্পাস")),
    ("economy", ("business", "economy", "bank", "stock", "অর্থনীতি", "বাণিজ্য", "ব্যবসা", "ব্যাংক")),
    ("science", ("technology", "tech", "science", "environment", "প্রযুক্তি", "বিজ্ঞান", "পরিবেশ")),
    ("sports", ("sports", "sport", "cricket", "football", "খেলা", "ক্রিকেট", "ফুটবল")),
    ("world", ("world", "international", "foreign", "south-asia", "asia", "আন্তর্জাতিক", "বিশ্ব", "বিদেশ")),
    ("bangladesh", ("bangladesh", "national", "politics", "government", "country", "জাতীয়", "বাংলাদেশ", "রাজনীতি", "রাজধানী")),
]
_SKIP_SECTIONS = (
    "entertainment", "lifestyle", "opinion", "horoscope", "showtime", "crime", "religion",
    "বিনোদন", "লাইফস্টাইল", "মতামত", "রাশিফল", "অপরাধ", "ধর্ম",
)

# Why a headline matters for BCS, bank, primary or admission exams.
_REASONS: list[tuple[str, tuple[str, ...]]] = [
    ("নিয়োগ", ("নিয়োগ বিজ্ঞপ্তি", "নিয়োগ পরীক্ষা", "বিসিএস", "পিএসসি", "এনটিআরসিএ", "শিক্ষক নিয়োগ", "চাকরির", "চাকরি", "নিয়োগ", "bcs", "bpsc", "recruitment")),
    ("ভর্তি ও পরীক্ষা", ("ভর্তি পরীক্ষা", "ভর্তি বিজ্ঞপ্তি", "ভর্তির", "এসএসসি", "এইচএসসি", "গুচ্ছ", "admission", "hsc", "ssc ")),
    ("চুক্তি ও সম্মেলন", ("চুক্তি", "সমঝোতা স্মারক", "শীর্ষ সম্মেলন", "সম্মেলন", "summit", "treaty", "agreement", "mou")),
    ("পুরস্কার", ("পুরস্কার", "পদক", "নোবেল", "সম্মাননা", "award", "nobel", "prize")),
    ("অর্থনীতি", ("জিডিপি", "বাজেট", "রেমিট্যান্স", "রিজার্ভ", "মূল্যস্ফীতি", "রপ্তানি আয়", "নীতি সুদ", "মুদ্রানীতি", "গভর্নর", "মাথাপিছু", "আইএমএফ", "বিশ্বব্যাংক", "এডিবি", "gdp", "budget", "remittance", "reserves", "inflation", "imf", "world bank", "exports")),
    ("সংবিধান ও আইন", ("সংবিধান", "অধ্যাদেশ", "গেজেট", "সংসদ", "গণভোট", "আইন পাস", "constitution", "ordinance", "parliament", "referendum")),
    ("আন্তর্জাতিক সংস্থা", ("জাতিসংঘ", "ইউনেস্কো", "ইউনিসেফ", "ন্যাটো", "ব্রিকস", "সার্ক", "আসিয়ান", "বিমসটেক", "ওপেক", "united nations", "unesco", "nato", "brics", "asean", "bimstec", "opec")),
    ("সূচক ও প্রতিবেদন", ("সূচক", "শীর্ষে বাংলাদেশ", "বিশ্বে প্রথম", "বিশ্ব র‍্যাঙ্কিং", "আদমশুমারি", "জনশুমারি", "ranking", "global index", "census")),
    ("শিক্ষানীতি", ("পাঠ্যবই", "পাঠ্যপুস্তক", "বই বিতরণ", "পে স্কেল", "পে-স্কেল", "শিক্ষানীতি", "শিক্ষাক্রম", "কারিকুলাম", "curriculum")),
    ("কূটনীতি ও ভূগোল", ("প্রণালি", "প্রণালী", "সম্পর্ক ছিন্ন", "নিষেধাজ্ঞা", "যুদ্ধবিরতি", "কূটনৈতিক", "ভূমিকম্প", "ঘূর্ণিঝড়", "strait", "ceasefire", "sanctions", "earthquake")),
    ("বড় প্রকল্প", ("মেট্রোরেল", "পদ্মা সেতু", "পারমাণবিক", "এক্সপ্রেসওয়ে", "গভীর সমুদ্রবন্দর", "স্যাটেলাইট", "metro rail", "nuclear", "expressway", "satellite")),
    ("দিবস", ("জাতীয় দিবস", "আন্তর্জাতিক দিবস", "বিশ্ব দিবস", "বিজয় দিবস", "স্বাধীনতা দিবস", "শহীদ বুদ্ধিজীবী", "মাতৃভাষা দিবস", "victory day", "independence day")),
    ("বিজ্ঞান", ("নাসা", "মহাকাশ", "আবিষ্কার", "কৃত্রিম বুদ্ধিমত্তা", "ভ্যাকসিন", "nasa", "discovery", "artificial intelligence", "vaccine")),
    ("খেলার আসর", ("বিশ্বকাপ", "অলিম্পিক", "এশিয়া কাপ", "সাফ চ্যাম্পিয়ন", "world cup", "olympic", "asia cup")),
]
_NOT_EXAM = (
    "সংঘর্ষ", "গ্রেপ্তার", "গ্রেফতার", "আহত", "ধর্ষণ", "হত্যা", "খুন", "ছিনতাই", "লাশ", "মরদেহ", "মামলা", "আটক",
    "নিহত", "মৃত্যু", "মারা গেছেন", "বিস্ফোরণ", "ককটেল", "আত্মসাৎ", "দুর্নীতি", "জালিয়াতি", "ঘুষ", "প্রতারণা", "জানাজা",
    "অগ্নিকাণ্ড", "সড়ক দুর্ঘটনা", "প্রেম", "বিয়ে", "arrest", "killed", "murder", "rape", "injured", "clash", "robbery",
    "dies", "dead", "death", "explosion", "bomb", "namaz-e-janaza", "fraud", "scam",
)
# Party news is left out unless the headline also has an exam reason.
_PARTY = (
    "আওয়ামী", "আ.লীগ", "আ. লীগ", "বিএনপি", "জামায়াত", "এনসিপি", "ছাত্রদল", "ছাত্রলীগ", "শিবির", "শেখ হাসিনা", "তারেক রহমান",
    "awami league", "bnp", "jamaat", "ncp", "hasina",
)


def _words_in(text: str, words: tuple[str, ...]) -> bool:
    for w in words:
        w = fold(w)
        if w.isascii():
            if re.search(rf"(?<![a-z]){re.escape(w.strip())}(?![a-z])", text):
                return True
        # A Bangla word may take a suffix but not a prefix: "নিয়োগ" is not in "বিনিয়োগ".
        elif re.search(rf"(?<![\u0980-\u09ff]){re.escape(w)}", text):
            return True
    return False


def classify(
    title: str, link: str, categories: list[str], section: str | None = None
) -> tuple[str | None, list[str]]:
    """Return (topic, reasons); topic is None when the item should be dropped."""
    parts = {p for p in urlsplit(link).path.lower().split("/")[1:3] if p}
    labels = parts | {fold(c).strip() for c in categories}
    text = fold(title)
    skip = section != "opinion" and labels & {fold(s) for s in _SKIP_SECTIONS}
    if skip or _words_in(text, _NOT_EXAM):
        return None, []
    reasons = [name for name, words in _REASONS if _words_in(text, words)]
    if not reasons and _words_in(text, _PARTY):
        return None, []
    if section:
        return section, reasons
    if "নিয়োগ" in reasons:
        return "job", reasons
    if "ভর্তি ও পরীক্ষা" in reasons:
        return "education", reasons
    for topic, names in _SECTIONS:
        if labels & {fold(n) for n in names}:
            return topic, reasons
    return "bangladesh", reasons


def _parse_time(raw: str) -> datetime | None:
    raw = raw.strip()
    try:
        when = parsedate_to_datetime(raw)
    except (TypeError, ValueError):
        try:
            when = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        except ValueError:
            return None
    return when if when.tzinfo else when.replace(tzinfo=BD_TIME)


def _clean_link(link: str) -> str:
    s = urlsplit(link.strip())
    if s.scheme not in ("http", "https") or not s.netloc:
        return ""
    return urlunsplit((s.scheme, s.netloc, s.path, "", ""))


def _max_age(topic: str) -> timedelta:
    return timedelta(hours=JOB_HOURS if topic == "job" else REPORT_HOURS)


def _lead(node: ET.Element) -> str:
    """The opening of a report as plain, complete sentences.

    Feeds mix in "read more" links and headlines of other stories, and cut the
    last sentence short. All three could mislead the writer, so they go.
    """
    body = node.findtext("{http://purl.org/rss/1.0/modules/content/}encoded") or ""
    short = node.findtext("description") or ""
    raw = body if len(body) > len(short) else short
    raw = re.sub(r"<a class=\"more_link\".*?</a>|<(script|style|figure)\b.*?</\1>", "\n", raw, flags=re.S)
    raw = re.sub(r"</?(?:p|br|li|div|h\d)\b[^>]*>", "\n", raw)
    text = html.unescape(re.sub(r"<[^>]+>", " ", raw)).replace("\xa0", " ")
    lines = [re.sub(r"\s+", " ", line).strip() for line in text.split("\n")]
    lines = [line for line in lines if line]
    if len(lines) == 1 and len(lines[0]) <= LEAD_CHARS and not lines[0].endswith(("...", "…")):
        return lines[0]  # a one-line summary may have no full stop
    if len(lines) > 1 and not any(re.search(r"[.।?!…][’”\"')]*$", line) for line in lines):
        return ". ".join(lines)[:LEAD_CHARS] + "."  # a list of short points
    whole = []
    for line in lines:
        end = max((m.end() for m in re.finditer(r"(?<!\.)[.।?!][’”\"')]*(?=\s|$)", line)), default=0)
        if end:
            whole.append(line[:end])
    out = ""
    for sentence in re.split(r"(?<=[।?!.])\s+", " ".join(whole)):
        if out and len(out) + len(sentence) >= LEAD_CHARS:
            break
        out = f"{out} {sentence}".strip()
    return out


def parse_rss(
    raw: bytes, source: dict[str, Any], now: datetime, section: str | None = None
) -> list[dict[str, Any]]:
    if b"<!ENTITY" in raw[:4096]:
        raise ValueError("feed declares XML entities")
    items: list[dict[str, Any]] = []
    for node in ET.fromstring(raw).iter("item"):
        # Some papers, The Daily Star among them, put a link inside the title.
        head = node.find("title")
        title = html.unescape("" if head is None else "".join(head.itertext()))
        title = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", title)).strip()
        link = _clean_link(node.findtext("link") or "")
        when = _parse_time(node.findtext("pubDate") or "")
        if not title or not link or when is None:
            continue
        when = min(when, now)
        topic, reasons = classify(title, link, [c.text or "" for c in node.findall("category")], section)
        if topic is None or now - when > _max_age(topic):
            continue
        items.append(
            {
                "id": hashlib.sha1(link.encode()).hexdigest()[:14],
                "title": title,
                "text": _lead(node),
                "url": link,
                "source": source["name"],
                "source_id": source["id"],
                "feeds_only": source.get("feeds_only", False),
                "lang": source["lang"],
                "published_at": when.astimezone(timezone.utc).isoformat(timespec="seconds"),
                "topic": topic,
                "reasons": reasons[:2],
                "important": bool(reasons),
            }
        )
    items.sort(key=lambda i: i["published_at"], reverse=True)
    return items[:PER_FEED_LIMIT]


_BOILERPLATE = re.compile(
    r"most comments will be posted|unauthorized use|newsletter|sign up here|image courtesy|follow us|subscribe|all rights reserved|google news|আরও পড়ুন|ফলো করুন|সর্বস্বত্ব|"
    r"[{};]\s|function\s*\(|\\u09", re.I
)


def full_text(page: bytes, limit: int = 5000) -> str:
    """The paragraphs of an article page, without menus, scripts or repeats."""
    raw = page.decode("utf-8", "replace")
    raw = re.sub(r"<(script|style|noscript|aside|nav|footer|figure|form)\b.*?</\1>", " ", raw, flags=re.S | re.I)
    kept: list[str] = []
    for part in re.findall(r"<p\b[^>]*>(.*?)</p>", raw, flags=re.S | re.I):
        text = html.unescape(re.sub(r"<[^>]+>", " ", part))
        text = re.sub(r"\s+", " ", text).strip()
        if len(text) > 45 and re.search(r"[.।?!][’”\"')]*$", text) and not _BOILERPLATE.search(text) and text not in kept:
            kept.append(text)
    out = ""
    for text in kept:
        if out and len(out) + len(text) > limit:
            break
        out = f"{out}\n{text}".strip()
    return out[:limit]


def collect_reports(now: datetime, get: Fetcher = http_get) -> tuple[list[dict[str, Any]], list[str]]:
    errors: list[str] = []
    jobs = [(src, url, section) for src in SOURCES for url, section in src["feeds"]]

    def one(job: tuple[dict[str, Any], str, str | None]) -> list[dict[str, Any]]:
        source, url, section = job
        try:
            return parse_rss(get(url), source, now, section)
        except Exception as exc:  # one broken newspaper must not stop the rest
            errors.append(f"{url}: {type(exc).__name__}: {exc}")
            return []

    with ThreadPoolExecutor(max_workers=6) as pool:
        batches = list(pool.map(one, jobs))
    unique = {item["id"]: item for batch in batches for item in batch if item["text"]}
    return list(unique.values()), errors


# ---------------------------------------------------------------------------
# Government job circulars
# ---------------------------------------------------------------------------
def _count(raw: Any) -> int:
    digits = re.sub(r"\D", "", str(raw or ""))
    return int(digits) if digits else 0


def group_jobs(jobs: list[dict[str, Any]], now: datetime) -> list[dict[str, Any]]:
    """One circular per organisation and deadline, with its posts listed inside."""
    groups: dict[tuple[Any, str], dict[str, Any]] = {}
    for job in jobs:
        deadline = _parse_time(str(job.get("deadline_date") or ""))
        published = _parse_time(str(job.get("published_date") or job.get("created_at") or ""))
        org = str(job.get("org_name_bn") or job.get("org_name") or "").strip()
        name = str(job.get("job_title_bn") or job.get("job_title") or "").strip()
        if deadline is None or deadline < now or not org or not name:
            continue
        day = deadline.astimezone(BD_TIME).date().isoformat()
        key = (job.get("organization_id") or org, day)
        g = groups.setdefault(
            key,
            {
                "id": "gov_" + hashlib.sha1(f"{key[0]}|{day}".encode()).hexdigest()[:12],
                "org": org,
                "apply_url": "",
                "website": "",
                "published": "",
                "deadline": day,
                "vacancies": 0,
                "vacancy_open": False,
                "posts": [],
                "_seen": set(),
            },
        )
        if job.get("job_primary_id") in g["_seen"]:
            continue
        g["_seen"].add(job.get("job_primary_id"))
        n = 0 if job.get("vacancy_not_specific") else _count(job.get("vacancy"))
        g["posts"].append({"name": name, "count": n})
        g["vacancies"] += n
        g["vacancy_open"] |= n == 0
        g["apply_url"] = g["apply_url"] or _clean_link(str(job.get("application_site_url") or ""))
        g["website"] = g["website"] or _clean_link(str(job.get("website") or ""))
        if published:
            pub = published.astimezone(BD_TIME).date().isoformat()
            g["published"] = min(g["published"] or pub, pub)
    out = []
    for g in groups.values():
        g.pop("_seen")
        g["posts"].sort(key=lambda p: -p["count"])
        out.append(g)
    today = now.astimezone(BD_TIME).date().isoformat()
    out.sort(key=lambda g: (min(g["published"], today), g["vacancies"]), reverse=True)
    return out


def collect_circulars(now: datetime, get: Fetcher = http_get) -> list[dict[str, Any]]:
    def page(n: int) -> dict[str, Any]:
        data = json.loads(get(f"{JOBS_API}?page={n}&limit=20"))
        if data.get("status") != "success" or not isinstance(data.get("govtJobs"), list):
            raise ValueError("job portal answered in an unknown format")
        return data

    first = page(1)
    size = len(first["govtJobs"]) or 20
    pages = min(60, -(-int(first.get("count") or 0) // size))
    jobs = list(first["govtJobs"])
    with ThreadPoolExecutor(max_workers=3) as pool:
        for data in pool.map(page, range(2, pages + 1)):
            jobs += data["govtJobs"]
    return group_jobs(jobs, now)


# ---------------------------------------------------------------------------
# Files
# ---------------------------------------------------------------------------
def _write(path: Path, items: list[dict[str, Any]], now: datetime) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {"version": 1, "updated_at": now.astimezone(timezone.utc).isoformat(timespec="seconds"), "items": items}
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def update_circulars(out_dir: Path, now: datetime | None = None, get: Fetcher = http_get) -> dict[str, Any]:
    """Refresh the circular list. On failure the earlier file stays in place."""
    now = now or datetime.now(timezone.utc)
    report: dict[str, Any] = {"errors": []}
    try:
        circulars = collect_circulars(now, get)
        if not circulars:
            raise ValueError("no open circulars returned")
        _write(out_dir / "circulars.json", circulars, now)
        report["circulars"] = len(circulars)
        report["posts"] = sum(len(c["posts"]) for c in circulars)
    except Exception as exc:
        report["errors"].append(f"circulars: {type(exc).__name__}: {exc}")
    return report
