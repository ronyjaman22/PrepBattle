"""Finds job notices on the government offices' own websites.

Teletalk's list has most government jobs, not all. The offices' sites are built
alike: /pages/notices is a table of titles, dates and official files. Once a day
every site's first page is read, one request each. Titles that look like an open
recruitment are then read by three Gemini models.

There is no second list to compare with here, so the rule is stricter than in
notices.py: all three must give the same office, last date, posts and number of
vacancies, or nothing is shown.
"""

from __future__ import annotations

import hashlib
import html
import re
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

from . import notices as n

PORTAL = "https://bangladesh.gov.bd/views/"
LISTS = ("ministry-and-directorate-list", "directorates-n-others", "other-offices-list")
ALWAYS = {"bpsc.gov.bd", "ntrca.gov.bd", "dpe.gov.bd"}
# Bank branches and old addresses that no longer answer.
SKIP_HOSTS = re.compile(r"krishibank|\.portal\.gov\.bd$")
FRESH_DAYS = 30
A_DAY = 12  # office notices read in one quota day, three requests each
TRIES = 2
RULES = 3  # one more whenever a rule below lets something through that was turned down before
STORE = "objectstorage.ap-dcc-gazipur-1.oraclecloud15.com"

_nfc = lambda text: unicodedata.normalize("NFC", text)
_JOB = re.compile(_nfc(r"নিয়োগ.{0,25}বিজ্ঞপ্তি|বিজ্ঞপ্তি.{0,12}নিয়োগ|জনবল নিয়োগ|পদে (?:সরাসরি )?নিয়োগ|recruitment notice|job circular|vacancy (?:notice|announcement)"), re.I)
_NOT = re.compile(_nfc(
    r"ফলাফল|ফল প্রকাশ|নিয়োগ ?পত্র|নিয়োগ ?আদেশ|নিয়োগাদেশ|আদেশ|প্রজ্ঞাপন|মৌখিক|লিখিত|ব্যবহারিক|প্রবেশ ?পত্র|সময়সূচ|সিডিউল|তালিকা|দরপত্র|টেন্ডার|দরপ্রস্তাব|"
    r"পদায়ন|পদোন্নতি|বদলি|বদলী|এজেন্ট|ডিলার|আইনজীবী|কৌঁসুলি|ঠিকাদার|পরামর্শক|সরবরাহ|ইজারা|আউটসোর্সিং|স্বাস্থ্য পরীক্ষা|যোগদান|উত্তীর্ণ|সুপারিশ|প্যানেল|পরীক্ষা|"
    r"ছাড়পত্র|বিধিমালা|কমিটি|নিয়োগপ্রাপ্ত|রোল|রিপোর্টিং|প্রেস রিলিজ|স্থগিত|বাতিল|ইন্টার্ন|কোর্স|বিসিএস|বিদেশ|জর্ডান|ক্রেতা|তারিখ, সময়|কেন্দ্রের|\S+কে\s.*পদে নিয়োগ|tender|\bfirm\b|e-gp|intern"), re.I)
_SENIOR = re.compile(_nfc(r"ব্যবস্থাপনা পরিচালক|নির্বাহী পরিচালক|মহাব্যবস্থাপক|চেয়ারম্যান|managing director"), re.I)

EXTRA = """
Also give:
"is_vacancy":true only if this paper itself invites applications from the public for paid jobs and prints the posts and the last date (false for results, orders, corrections, tenders, dealers, internships and training),
"apply_way":"online" or "paper" or "email" or null, "apply_url":"the web address printed for applying" or null.
"outsourcing":true if the people are taken through outsourcing (আউটসোর্সিং, সেবা ক্রয়), else false.
"only_changes_earlier":true if this paper by itself only extends the time of, corrects, suspends or cancels an earlier notice, without the full table of posts.
The pages may be of two papers: a notice, and a later one that extends its time or corrects it. Then take the posts from the notice, with whatever the later paper changes; "end" is the extended time.
The fee here may have no service charge: then give only fee_total. sms_code is null unless the notice prints an SMS to 16222."""
PROMPT = n.PROMPT + EXTRA.replace("{", "{{").replace("}", "}}")


# ---------------------------------------------------------------------------
# The sites
# ---------------------------------------------------------------------------
def words(fragment: str) -> str:
    return re.sub(r"\s+", " ", _nfc(html.unescape(re.sub(r"<[^>]+>", " ", fragment)))).strip()


def hosts(get: Callable[[str], tuple[bytes, str]] = n.fetch) -> list[str]:
    found = set(ALWAYS)
    for name in LISTS:
        page = get(PORTAL + name)[0].decode("utf-8", "replace")
        for link in re.findall(r"""href=["'](https?://[^"'\s]+)""", page):
            host = (urlsplit(html.unescape(link)).hostname or "").removeprefix("www.")
            if host.endswith(".gov.bd") and host != "bangladesh.gov.bd" and not SKIP_HOSTS.search(host):
                found.add(host)
    return sorted(found)


def looks_open(title: str) -> bool:
    title = _nfc(title)
    return bool(_JOB.search(title)) and not _NOT.search(title)


def rows(host: str, page: str) -> list[dict[str, Any]]:
    """The notices of one page: title, date and official files."""
    out = []
    for row in re.findall(r"(?s)<tr.*?</tr>", page):
        text = words(row)
        when = re.findall(r"\b(\d{2})-(\d{2})-(20\d{2})\b", n.plain(text))
        files = re.findall(rf"""https://{re.escape(STORE)}/[^"'\s<>]+?\.(?:pdf|jpe?g|png)""", html.unescape(row), re.I)
        if when and files:
            d, m, y = when[-1]
            title = re.sub(r"^\s*[\d০-৯]+\s+", "", text.split("-->")[0]).strip()
            out.append({"host": host, "title": title[:300], "date": f"{y}-{m}-{d}", "files": list(dict.fromkeys(files))[:3]})
    return out


def quick(url: str) -> tuple[bytes, str]:
    return n.fetch(url, 12)


def scan(names: list[str], today: date, get: Callable[[str], tuple[bytes, str]] = quick) -> tuple[list[dict[str, Any]], int]:
    """Open recruitments by their titles, and how many sites answered."""
    def one(host: str) -> list[dict[str, Any]] | None:
        try:
            return rows(host, get(f"https://{host}/pages/notices")[0].decode("utf-8", "replace"))
        except (OSError, ValueError):
            return None

    with ThreadPoolExecutor(max_workers=12) as pool:
        pages = list(pool.map(one, names))
    oldest = (today - timedelta(days=FRESH_DAYS)).isoformat()
    found = [r for page in pages for r in page or [] if oldest <= r["date"] <= today.isoformat() and looks_open(r["title"])]
    for r in found:
        r["id"] = "off_" + hashlib.sha1(r["files"][0].encode()).hexdigest()[:12]
    return found, sum(page is not None for page in pages)


def told_already(found: dict[str, Any], portal: list[dict[str, Any]]) -> bool:
    """Whether the government list has this one, so that reading it would be a waste."""
    for c in portal:
        if abs((date.fromisoformat(c["published"] or found["date"]) - date.fromisoformat(found["date"])).days) > 12:
            continue
        site = (urlsplit(c.get("website") or "").hostname or "").removeprefix("www.")
        teletalk = (urlsplit(c["apply_url"]).hostname or "").split(".")[0]
        if found["host"] in (site, f"{teletalk}.gov.bd") or n.squash(c["org"]) in n.squash(found["title"]):
            return True
    return False


# ---------------------------------------------------------------------------
# Three readings
# ---------------------------------------------------------------------------
def _posts(reading: dict[str, Any]) -> list[dict[str, Any]]:
    return [p | {"count": n.number(p.get("count")) or 0} for p in reading.get("posts") or [] if isinstance(p, dict) and n.squash(p.get("name"))]


def unanimous(readings: list[dict[str, Any]], today: date, known_office: str = "") -> dict[str, Any] | str:
    """The circular all readings describe, or in words where they part. [known_office] is told by the owner."""
    if readings[0].get("only_changes_earlier") is True and readings[0].get("is_vacancy") is not True:
        return "only a change to an earlier notice"
    if any(r.get("is_vacancy") is not True for r in readings):
        return "not an open recruitment"
    ends = {n.day(r.get("end")) for r in readings}
    if len(ends) != 1 or None in ends:
        return "the last date is not certain"
    end = ends.pop()
    if not today.isoformat() <= end <= (today + timedelta(days=120)).isoformat():
        return "closed already"
    # One reading may add the ministry or the address, so the shortest name is taken if the others hold it.
    names = sorted((re.sub(r"\s+", " ", str(r.get("org") or "")).strip() for r in readings), key=len)
    office = known_office or names[0]
    if known_office:
        pass
    elif not 5 <= len(office) <= 140 or any(n.alike(office, x) < 0.85 and n.squash(office) not in n.squash(x) for x in names[1:]):
        return "the office is not certain"
    posts = [_posts(r) for r in readings]
    named = [{"name": re.sub(r"\s+", " ", str(p["name"])).strip(), "count": p["count"]} for p in posts[0]]
    spellings = [[p["name"]] for p in named]
    for other in posts[1:]:
        pairs = n.pair_posts(named, other)
        if not named or len(other) != len(named) or len(pairs) != len(named) or any(pairs[i]["count"] != p["count"] for i, p in enumerate(named)):
            return "the posts are not certain"
        for i, p in enumerate(named):
            spellings[i].append(re.sub(r"\s+", " ", str(pairs[i]["name"])).strip())
    # The spelling nearest to the others: one reading may have misread a letter.
    for post, ways in zip(named, spellings):
        post["name"] = max(ways, key=lambda w: sum(n.alike(w, x) + (w == x) for x in ways))
    # Often printed without https://.
    printed = [urlsplit(re.sub(r"^(?!https?://)", "https://", str(r.get("apply_url") or "").strip(), flags=re.I)) for r in readings]
    links, paths = {(p.hostname or "").lower() for p in printed}, {p.path.rstrip("/") for p in printed}
    host, path = links.pop() if len(links) == 1 else "", paths.pop() if len(paths) == 1 else ""
    if not re.fullmatch(r"(?:/[\w.~-]+)+", path, re.A):
        path = ""
    # The front page of a job portal is not where one applies.
    if not path and n.PORTALS.search(host):
        host = ""
    starts = {n.day(r.get("start")) for r in readings}
    start = starts.pop() if len(starts) == 1 else None
    return {
        "org": office, "apply_url": f"https://{host}{path or '/'}" if re.fullmatch(r"[a-z0-9.-]+\.[a-z]{2,}", host) else "",
        "published": start if start and start <= end else "", "deadline": end,
        "vacancies": sum(p["count"] for p in named), "vacancy_open": any(p["count"] == 0 for p in named), "posts": named,
    }


def facts(circular: dict[str, Any], readings: list[dict[str, Any]]) -> dict[str, Any]:
    """What the first reading shares with every other one."""
    clean = [r | {"posts": _posts(r)} for r in readings]
    teletalk = (urlsplit(circular["apply_url"]).hostname or "").endswith(".teletalk.com.bd")
    whole, *more = [n.agree(circular, clean[0], other, teletalk) for other in clean[1:]]
    for other in more:
        for mine, theirs in zip(whole["posts"], other["posts"]):
            for key in [k for k in mine if mine[k] != theirs.get(k)]:
                del mine[key]
        for key in list(whole):
            if key in ("posts", "documents", "documents_whole") or whole[key] == other.get(key):
                continue
            if key == "age_exceptions":
                whole[key] = True
            elif key == "one_post_only":
                whole[key] = False
            elif key in ("districts", "only", "except"):
                whole["districts"] = "look"
            else:
                del whole[key]
        if "documents" in whole:
            whole["documents"] = [d for d in whole["documents"] if d in other.get("documents", [])]
            whole["documents_whole"] = whole.get("documents_whole", False) and other.get("documents_whole", False)
    if whole["districts"] != "listed":
        whole.pop("only", None)
        whole.pop("except", None)
    ways = {r.get("apply_way") for r in readings}
    whole["apply"] = "teletalk" if teletalk else ways.pop() if len(ways) == 1 and ways <= {"online", "paper", "email"} else "look"
    return whole


def named(title: str, printed: str) -> str:
    """The Bangla name another site tells of an office whose notice is in English."""
    if re.search(r"\bplc\b", printed, re.I):
        return re.sub(_nfc(r"(?:লিমিটেড|লিঃ|লি\.)$"), _nfc("পিএলসি"), _nfc(title).strip())
    return title


def outsourced(posts: list[dict[str, Any]]) -> None:
    """These are not posts of the office itself, which an applicant has to know."""
    for post in posts:
        if not re.search(_nfc("আউটসোর্সিং|outsourc"), _nfc(post["name"]), re.I):
            post["name"] += " (আউটসোর্সিং)"


def judge(deadline: str, today: date, office: str = "", title: str = "") -> Callable[[list[dict[str, Any]]], dict[str, Any] | str]:
    """[unanimous], and the last date must be the one told by somebody else, if any.

    That date vouches for the notice, so its office may then go by the [title] told along with it."""
    bangla = re.compile("[\u0980-\u09ff]")

    def look(readings: list[dict[str, Any]]) -> dict[str, Any] | str:
        for r in readings:
            end = n.day(r.get("end"))
            if deadline and end and end != deadline and r.get("is_vacancy") is True:
                return f"another last date: {end}"
        if deadline and bangla.search(title):
            readings = [r if bangla.search(str(r.get("org") or "")) or not r.get("org") else r | {"org": named(title, str(r["org"]))} for r in readings]
        return unanimous(readings, today, office)
    return look


def ask_three(pages: list[Any], ask: n.Ask, spent: set[str], judge: Callable[[list[dict[str, Any]]], dict[str, Any] | str]) -> tuple[dict[str, Any], dict[str, Any]] | str:
    """The circular and its facts when three models agree, or why there is none."""
    pictures, readings, problem = n.halves(pages), [], ""
    for model in n.MODELS:
        if model in spent:
            continue
        try:
            answer = ask(model, pictures)
        except n.QuotaSpent:
            continue
        except RuntimeError as exc:
            problem = str(exc)
            continue
        if not isinstance(answer, dict):
            continue
        readings.append(answer)
        # The first reading alone can show that the others are not worth their quota.
        seen = judge(readings)
        if isinstance(seen, str):
            return seen
        if len(readings) == 3:
            told = facts(seen, readings)
            if any(r.get("outsourcing") is True for r in readings):
                outsourced(seen["posts"])
                outsourced(told["posts"])
            return seen, told
    if len(n.MODELS) - len(spent) < 3:
        raise n.QuotaSpent("fewer than three models left today")
    raise RuntimeError(problem or "too few answers")


def read(found: dict[str, Any], ask: n.Ask, spent: set[str], today: date, get: Callable[[str], tuple[bytes, str]] = n.fetch,
         paint: Callable[[bytes], list[Any]] = n.draw) -> tuple[dict[str, Any], dict[str, Any], list[Any]] | str:
    """What the official file, or a picture of the notice, tells. Of a picture nothing is kept, see others.py."""
    from .others import same_name

    pages: list[Any] = []
    for url in found["files"] if found.get("picture") or found.get("together") else found["files"][:1]:
        data, _ = get(url)
        if len(data) > n.MAX_BYTES:
            return "the file is too large"
        pages += paint(data)
    if len(pages) > n.MAX_PAGES:
        return "too many pages"
    result = ask_three(pages, ask, spent, judge(found.get("deadline") or "", today, title=found["title"] if found.get("picture") else ""))
    if isinstance(result, str):
        return result
    circular, told = result
    if not found.get("picture"):
        return circular, told | {"pdf": found["files"][0]}, pages
    bangla = re.compile("[\u0980-\u09ff]")
    # The told last date vouches for the notice; without one the name has to.
    if not found.get("deadline") and not (same_name(found["title"], circular["org"], 4) or n.alike(found["title"], circular["org"]) >= 0.6):
        return "another office"
    if bangla.search(found["title"]) and not bangla.search(circular["org"]):
        circular["org"] = named(found["title"], circular["org"])
    return circular, told | {"pdf": ""}, []


# Compared with the printed notices on 2027-01-01. All three are over on 2027-01-10; then this can go.
MEND = {
    "off_82a7d37e7fdd": {"org": "ন্যাশনাল ব্যাংক পিএলসি"},
    "off_b50e7aae3d1d": {"apply_url": "https://www.bdjobs.com/sjibl"},
    "off_d7e2a4cb2383": {},
}


def mend(item: dict[str, Any], path: Path) -> None:
    if item["id"] not in MEND:
        return
    item |= MEND[item["id"]]
    told = n._load(path)
    for post in told.get("posts", []):
        if "grade" not in post:
            post.pop("scale", None)
    if item["id"] == "off_d7e2a4cb2383":
        outsourced(item["posts"])
        outsourced(told.get("posts", []))
    if told:
        n._save(path, told)


# ---------------------------------------------------------------------------
# The job
# ---------------------------------------------------------------------------
def update_offices(out: Path, key: str, minutes: float = 25, ask: n.Ask | None = None, a_day: int = A_DAY,
                   get: Callable[[str], tuple[bytes, str]] = n.fetch, paint: Callable[[bytes], list[Any]] = n.draw) -> dict[str, Any]:
    started, now = time.monotonic(), datetime.now(timezone.utc)
    today, quota_day = now.astimezone(timezone(timedelta(hours=6))).date(), now.astimezone(n.PACIFIC).date().isoformat()
    path = out / "notices" / "offices.json"
    state = {"items": [], "found": [], "seen": {}, "hosts": [], "scanned": "", "sites": 0} | n._load(path)
    report: dict[str, Any] = {"new": [], "why": {}}
    if state["scanned"] != today.isoformat():
        try:
            state["hosts"] = hosts(get)
        except OSError as exc:
            report["hosts"] = str(exc)[:120]
        if state["hosts"]:
            found, sites = scan(state["hosts"], today, quick if get is n.fetch else get)
            report["sites"] = sites
            # A day on which hardly any site answers says something about the network, not about jobs.
            if sites * 2 >= len(state["hosts"]):
                state |= {"found": found, "scanned": today.isoformat(), "sites": sites}
    state["items"] = [i for i in state["items"] if i["deadline"] >= today.isoformat()]
    # What older rules turned down gets another look under these.
    if state.get("rules") != RULES:
        # These two stay true. By the first, others.py reads a paper that extends the time with its notice.
        true = ("only a change to an earlier notice", "another last date")
        state |= {"rules": RULES, "seen": {k: v for k, v in state["seen"].items() if v.get("why", "").startswith(true)}}
    for item in state["items"]:
        mend(item, out / "notices" / item["id"] / "notice.json")
    if state.get("day") != quota_day:
        state |= {"day": quota_day, "read": 0, "failed": {}}
    portal = [i for i in n._load(out / "circulars.json").get("items", []) if i["id"].startswith("gov_")]
    done = {i["id"] for i in state["items"]}
    waiting, titles = [], set()
    # Official files the other job sites point to (others.py) go first: somebody has seen that these are open.
    told = n._load(out / "notices" / "trail.json")
    state["trail"] = [f for f in told.get("found", []) if f["deadline"] >= today.isoformat() or not f["deadline"]]
    # One notice often stands on the sites of several offices.
    for f in state["trail"] + state["found"]:
        f.setdefault("deadline", "")
    for f in sorted(state["trail"] + state["found"], key=lambda f: (state["failed"].get(f["id"], 0), "trail" not in f, f["deadline"] or "9999", bool(_SENIOR.search(f["title"])), f["date"] < (today - timedelta(days=15)).isoformat(), f["host"])):
        name = n.squash(re.sub(_nfc("সংশোধ\\S*"), "", f["title"]))
        last = state["seen"].get(f["id"], {})
        if f["id"] in done or last.get("times", 0) >= TRIES or last.get("day") == quota_day or ("trail" not in f and told_already(f, portal)):
            continue
        if any(n.SequenceMatcher(None, name, t, autojunk=False).ratio() > 0.85 for t in titles):
            continue
        titles.add(name)
        waiting.append(f)
    spent: set[str] = set()
    question, asked = ask or n.gemini(key, spent, PROMPT), 0

    def counted(model: str, pictures: list[bytes]) -> dict[str, Any]:
        nonlocal asked
        asked += 1
        return question(model, pictures)

    report["waiting"] = [f"{f['host']}: {f['title'][:90]}" for f in waiting]
    for f in waiting:
        if state["read"] >= a_day or time.monotonic() - started > minutes * 60:
            break
        asked = 0
        try:
            result = read(f, counted, spent, today, get, paint)
        except n.QuotaSpent:
            report["quota"] = "spent"
            state["read"] = a_day
            break
        except (OSError, RuntimeError, ValueError, KeyError, TypeError, AttributeError, n.subprocess.SubprocessError) as exc:
            report["why"][f["id"]] = f"{type(exc).__name__}: {exc}"[:160].replace(key or "\0", "***")
            state["failed"][f["id"]] = state["failed"].get(f["id"], 0) + 1
            state["read"] += 1 if asked else 0
            n._save(path, state)
            continue
        # A first reading that ends it costs a third of a notice.
        state["read"] += asked / 3
        if isinstance(result, str):
            again = result.endswith("not certain")
            state["seen"][f["id"]] = {"day": quota_day, "times": state["seen"].get(f["id"], {}).get("times", 0) + 1 if again else TRIES, "why": result}
            report["why"][f["id"]] = result
        else:
            circular, told, pages = result
            circular |= {"id": f["id"], "website": f["site"] if f.get("picture") else f"https://{f['host']}/", "listed": f["date"]}
            if any(n.same_circular(circular, i) for i in portal + state["items"]):
                state["seen"][f["id"]] = {"day": quota_day, "times": TRIES, "why": "known already"}
            else:
                n.save_pages(out / "notices" / f["id"], told, pages)
                state["items"].append(circular)
                report["new"].append(f["id"])
        n._save(path, state)
    known = {f["id"] for f in state["found"] + state.pop("trail")} | set(told.get("ids", []))
    state["seen"] = {k: v for k, v in state["seen"].items() if k in known}
    n._save(path, state)
    n.mark(out)
    report["shown"] = len(state["items"])
    return report
