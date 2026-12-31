"""Which recruitments other job sites know of and we do not.

For the owner's admin page, and to find the official notice. From the other sites come bare facts: the
office's name, its official website, the number of posts and the last date.
Never their text or arrangement. Where their page points to the official file,
that file is handed to offices.py, which reads it like any other: three models,
and the last date. Where it only has a picture of the office's notice, the
notice in it is read for its facts in the same way. Such a picture carries the
other site's mark, so it is never kept or shown; the app sends students to the
office's own site instead.

A site's robots.txt is asked each time, and a site that says no is not read.
"""

from __future__ import annotations

import hashlib
import html
import re
import urllib.error
import urllib.robotparser
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterator
from urllib.parse import urljoin, urlsplit

from . import notices as n
from .offices import STORE, words

AGENT = "PrepFeedReader"
EVERY_HOURS = 8
FRESH_DAYS = 21  # for a site that gives no last date
EZ = "https://ezjobsbangla.com/bn/job-circular/govt-job"
BD = "https://bdgovtjob.net/category/"
PAGES = [(EZ, "govt")] + [(BD + path + more, kind) for path, kind in (
    ("government-jobs-circular/", "govt"), ("bank-jobs/", "bank"), ("defence-job-circular/", "force"), ("university-job-circular/", "university"),
) for more in (("", "page/2/") if kind == "govt" else ("",))]
Get = Callable[[str], tuple[bytes, str]]


def allowed(url: str, rules: dict[str, Any], get: Get) -> bool:
    host = urlsplit(url).netloc
    if host not in rules:
        parser = urllib.robotparser.RobotFileParser()
        try:
            parser.parse(get(f"https://{host}/robots.txt")[0].decode("utf-8", "replace").splitlines())
        except urllib.error.HTTPError as exc:
            # No such file means no rule; any other answer is taken as a no.
            parser.parse([] if exc.code == 404 else ["User-agent: *", "Disallow: /"])
        rules[host] = parser
    return rules[host].can_fetch(AGENT, url)


def is_job(title: str) -> bool:
    return n.unicodedata.normalize("NFC", "নিয়োগ") in words(title)


def office(title: str) -> str:
    """The name inside a headline such as "১৩২ পদে … নিয়োগ বিজ্ঞপ্তি ২০২৭ – BIWTC Job Circular"."""
    name = re.split(n.unicodedata.normalize("NFC", r"\s+নিয়োগ(?:\s|$)"), words(title))[0]
    return re.sub(r"^(?:আজ\s+)?(?:[\d০-৯,]+\s*(?:টি\s*)?পদে\s+)?", "", name).strip(" -–")


def _number(text: str) -> int:
    return n.number(text) or 0


def ezjobs(page: str) -> Iterator[dict[str, Any]]:
    for link, body in re.findall(r"""(?s)<a href="([^"]+)" class="c-topic-item"(.*?)</a>""", page):
        title = re.search(r"""(?s)c-topic-item-title">(.*?)</div>""", body)
        day = re.search(r"(\d{2}/[A-Z][a-z]{2}/20\d{2})", body)
        if title and day and is_job(title[1]):
            text = words(title[1])
            site = re.search(r"[-–]\s*([\w-]+(?:\.[\w-]+)+)", text)
            yield {"org": office(text), "host": site[1].lower().removeprefix("www.") if site else "", "count": 0, "deadline": "",
                   "seen": datetime.strptime(day[1], "%d/%b/%Y").date().isoformat(), "link": link}


def bdgovt(page: str) -> Iterator[dict[str, Any]]:
    for card in re.split(r"""class="bdg-card-title">""", page)[1:]:
        head = re.match(r"""(?s)<a href="([^"]+)"[^>]*>(.*?)</a>""", card)
        if not head or not is_job(head[2]):
            continue
        text = words(head[2])
        end = re.search(r"""data-days="(\d{4})(\d{2})(\d{2})""", card)
        count = re.match(r"(?:আজ\s+)?([\d০-৯,]+)\s*(?:টি\s*)?পদে", text)
        yield {"org": office(text), "host": "", "count": _number(count[1]) if count else 0, "deadline": "-".join(end.groups()) if end else "",
               "seen": "", "link": head[1]}


def short_name(item: dict[str, Any]) -> str:
    """biwtc of …/biwtc-job-circular/, which is often the name on Teletalk too."""
    slug = urlsplit(item["link"]).path.strip("/").rsplit("/", 1)[-1]
    return re.sub(r"-job-circular.*", "", slug).replace("-", "")


def _hosts(ours: dict[str, Any]) -> set[str]:
    found = {(urlsplit(ours.get(k) or "").hostname or "").removeprefix("www.") for k in ("apply_url", "website")}
    return found - {""}


_COMMON = re.compile(n.unicodedata.normalize("NFC", r"বাংলাদেশ|গণপ্রজাতন্ত্রী|কার্যালয়|এর|পিএলসি|লিমিটেড|লিঃ|\(.*?\)"))


# Kinds of offices. A name of which only this is left says nothing about which one it is.
_KIND = {n.squash(w) for w in ("ব্যাংক", "বিশ্ববিদ্যালয়", "অধিদপ্তর", "পরিদপ্তর", "মন্ত্রণালয়", "কর্পোরেশন", "করপোরেশন", "বোর্ড", "কমিশন", "কোম্পানি", "ইনস্টিটিউট",
                               "কর্তৃপক্ষ", "কাউন্সিল", "সেনাবাহিনী", "নৌবাহিনী", "পুলিশ", "রেলওয়ে", "একাডেমি", "কলেজ", "হাসপাতাল", "জেলা")}


def core(name: str) -> str:
    """The part of a name that tells one office from another."""
    left = n.squash(_COMMON.sub(" ", n.unicodedata.normalize("NFC", name)))
    return left if left and left not in _KIND else n.squash(name)


def _parts(name: str) -> list[str]:
    text = _COMMON.sub(" ", n.unicodedata.normalize("NFC", name)).replace("-", "")
    return [p for p in (n.squash(w) for w in re.split(r"[\s,/।]+", text)) if len(p) > 1]


def same_name(a: str, b: str, more: int = 1) -> bool:
    """Every word of the shorter name is in the longer one, which has at most [more] of its own.

    Word by word, since খুলনা বিশ্ববিদ্যালয় and ঢাকা বিশ্ববিদ্যালয় are much alike as a whole."""
    short, long = sorted((_parts(a), _parts(b)), key=len)
    if not short or (len(short) == 1 and short[0] in _KIND):
        # বাংলাদেশ ব্যাংক is not every bank.
        return n.alike(a, b) >= 0.9
    left = list(long)
    for word in short:
        near = max(left, key=lambda w: n.SequenceMatcher(None, word, w, autojunk=False).ratio(), default="")
        if n.SequenceMatcher(None, word, near, autojunk=False).ratio() < 0.78:
            return False
        left.remove(near)
    return len(left) <= more


def same_office(item: dict[str, Any], ours: dict[str, Any]) -> bool:
    """In doubt it says no: one too many on the owner's list does less harm than one hidden."""
    hosts = _hosts(ours)
    if item["host"] and item["host"] in hosts:
        return True
    if short_name(item) in {h.split(".")[0] for h in hosts}:
        return True
    if same_name(item["org"], ours["org"]):
        return True
    if not item["deadline"] or item["deadline"] != ours["deadline"]:
        return False
    return same_name(item["org"], ours["org"], 3) or (item["count"] > 1 and item["count"] == ours["vacancies"] and n.alike(item["org"], ours["org"]) >= 0.5)


def kind_of(item: dict[str, Any]) -> str:
    """The name says it better than the page it stood on."""
    for kind, sign in (("university", "বিশ্ববিদ্যালয়|ইউনিভার্সিটি"), ("bank", "ব্যাংক"), ("force", "সেনাবাহিনী|নৌবাহিনী|বিমান বাহিনী")):
        if re.search(n.unicodedata.normalize("NFC", sign), item["org"]) and "মঞ্জু" not in item["org"]:
            return kind
    return item["kind"]


def find_missing(told: list[dict[str, Any]], ours: list[dict[str, Any]], waiting: list[dict[str, Any]], today: date) -> list[dict[str, Any]]:
    """What nobody of ours has, once each, those closing first at the top."""
    out: list[dict[str, Any]] = []
    for item in told:
        if len(item["org"]) < 4 or item["org"].startswith("সকল") or (item["deadline"] and item["deadline"] < today.isoformat()):
            continue
        if not item["deadline"] and item["seen"] < (today - timedelta(days=FRESH_DAYS)).isoformat():
            continue
        if any(same_office(item, c) for c in ours):
            continue
        # By name alone: two banks may well close on one day.
        twin = next((o for o in out if (item["host"] and item["host"] == o["host"]) or short_name(o) == short_name(item) or same_name(item["org"], o["org"])), None)
        if twin:
            twin["links"].append(item["link"])
            for key in ("host", "count", "deadline"):
                twin[key] = twin[key] or item[key]
            continue
        out.append(item | {"links": [item["link"]]})
    for item in out:
        item["kind"] = kind_of(item)
        item["id"] = hashlib.sha1(f"{core(item['org'])}|{item['deadline']}".encode()).hexdigest()[:10]
        item["coming"] = any(item["host"] == w["host"] or len(core(item["org"])) >= 6 and core(item["org"]) in n.squash(w["title"]) for w in waiting)
    return sorted(out, key=lambda i: (i["coming"], i["deadline"] or "9999", i["org"]))


# ---------------------------------------------------------------------------
# From the other site's page to the official file
# ---------------------------------------------------------------------------
_OFFICIAL = re.compile(r"(?:^|\.)(?:gov|ac|edu|mil)\.bd$")
LOOK_AGAIN_DAYS = 2
VISITS = 45  # pages of other sites in one run


def official(url: str) -> bool:
    host = (urlsplit(url).hostname or "").lower()
    return host == STORE or bool(_OFFICIAL.search(host)) or (host.endswith(".teletalk.com.bd") and host != "alljobs.teletalk.com.bd")


def official_files(page: str, base: str, find: Callable[[str], list[str]]) -> list[str]:
    """Official PDFs the page points to, or those on the Teletalk page it points to."""
    links = [urljoin(base, html.unescape(x)) for x in re.findall(r"""href=["\']([^"\'\s]+)""", page)]
    links = [x for x in dict.fromkeys(links) if x.startswith("http") and official(x)]
    files = [x for x in links if urlsplit(x).path.lower().endswith(".pdf")]
    if not files:
        apply = next((x for x in links if (urlsplit(x).hostname or "").endswith(".teletalk.com.bd")), None)
        files = find(apply) if apply else []
    return files[:3]


_LATER = re.compile(r"deadline|extension|extend|time-notice|corrigendum|songshodh", re.I)
_SOCIAL = re.compile(r"facebook|youtube|google|whatsapp|twitter|linkedin|instagram|t\.me|forms\.gle|wa\.me")


def office_site(page: str, base: str) -> str:
    """The office's own website, where a student finds the notice itself."""
    own = urlsplit(base).hostname
    for link in re.findall(r"""href=["\'](https?://[^"\'\s]+)""", page):
        host = (urlsplit(html.unescape(link)).hostname or "").lower()
        if host != own and host != STORE and not _SOCIAL.search(host) and (official(link) or host.endswith(".bd")) and "alljobs" not in host:
            return f"https://{host}/"
    return ""


def notice_pictures(page: str, base: str) -> list[list[str]]:
    """Pictures of notices on the page, those of one notice together and in order."""
    groups: dict[str, list[tuple[int, str]]] = {}
    for tag in re.findall(r"(?s)<img[^>]+>", page):
        found = re.search(r"""(?:data-src|data-lazy-src|src)=["\'](https?://[^"\'\s?]+\.(?:jpe?g|png|webp))""", tag, re.I)
        if not found:
            continue
        url = html.unescape(found[1])
        name = urlsplit(url).path.rsplit("/", 1)[-1].rsplit(".", 1)[0].lower()
        if "job-circular" not in name or re.search(r"logo|icon|-\d{2,3}x\d{2,3}$", name):
            continue
        alt = n.plain(html.unescape((re.search(r"""alt=["\']([^"\']*)""", tag) or ["", ""])[1]))
        leaf = re.search(r"(.*)পাতা\s*(\d+)", alt)
        part = re.fullmatch(r"(.*)_(\d+)", name)
        key, place = (leaf[1], int(leaf[2])) if leaf else (part[1], int(part[2])) if part else (name, 0)
        if url not in [u for _, u in groups.setdefault(key, [])]:
            groups[key].append((place, url))
    return [[url for _, url in sorted(g, key=lambda x: x[0])] for g in groups.values()][:4]


def follow(items: list[dict[str, Any]], pages: dict[str, Any], now: datetime, rules: dict[str, Any], get: Get) -> None:
    """Looks up the official files, or pictures of the notice, for [items]; [pages] remembers what each page gave and when."""
    old = (now - timedelta(days=LOOK_AGAIN_DAYS)).isoformat()
    due = [link for i in items for link in i["links"] if link not in pages or (not (pages[link]["files"] or pages[link]["pictures"]) and pages[link]["at"] < old)]
    for link in due[:VISITS]:
        files, pictures, site = [], [], ""
        try:
            if not allowed(link, rules, get):
                continue
            raw, base = get(link)
            page = raw.decode("utf-8", "replace")
            files, site = official_files(page, base, lambda url: n.find_pdfs(url, get)), office_site(page, base)
            pictures = [g for g in notice_pictures(page, base) if allowed(g[0], rules, get)]
        except (OSError, ValueError):
            continue  # not remembered, so the next run looks again
        pages[link] = {"files": files, "pictures": pictures, "site": site, "at": now.isoformat(timespec="seconds")}


def file_id(url: str) -> str:
    """The same as offices.scan gives, so one file is never read under two names."""
    return "off_" + hashlib.sha1(url.encode()).hexdigest()[:12]


def trail(items: list[dict[str, Any]], pages: dict[str, Any], seen: dict[str, Any], today: date) -> list[dict[str, Any]]:
    """For offices.py: of each item the first official file, or else picture of the notice, that has not been turned down."""
    found = []
    for item in items:
        tried = []
        told = [pages[link] for link in item["links"] if link in pages]
        site = next((p["site"] for p in told if p["site"]), f"https://{item['host']}/" if item["host"] else "")
        item["host"] = item["host"] or urlsplit(site).hostname or ""
        groups = [g for p in told for g in p["pictures"]]
        ways = [([url], False) for p in told for url in p["files"]] + [(g, True) for g in groups]
        # Papers that only extend the time are read along with the notice they belong to.
        later: list[str] = []
        for urls, picture in ways:
            if _LATER.search(urls[0].rsplit("/", 1)[-1]) or seen.get(file_id(urls[0]), {}).get("why") == "only a change to an earlier notice":
                later += urls
        for urls, picture in ways:
            if urls[0] in later:
                if urls[0] in [w[0][0] for w in ways if seen.get(file_id(w[0][0]))]:
                    tried.append("only a change to an earlier notice")
                continue
            key = file_id(urls[0])
            if not picture:
                item["source"] = item.get("source") or urls[0]
            if seen.get(key, {}).get("times", 0) >= 2:
                tried.append(seen[key].get("why", ""))
                continue
            item["coming"] = True
            if not picture:
                item["source"] = urls[0]
            alone = len([g for g in groups if g[0] not in later]) < 2
            # Pictures of others make the whole one that is not shown.
            picture = picture or any(not official(u) for u in later)
            entry = {"id": key, "host": urlsplit(site or urls[0]).hostname or "", "title": item["org"], "date": today.isoformat(), "files": urls + later,
                     # A page with several notices of one office tells only one of their dates.
                     "deadline": item["deadline"] if alone or later or not picture else "", "trail": True}
            found.append(entry | ({"together": True} if later else {}) | ({"picture": True, "site": site} if picture else {}))
            break
        if tried and not item["coming"]:
            item["why"] = tried[0]
    return found


def update_missing(out: Path, get: Get = n.fetch) -> dict[str, Any]:
    """Reads the lists a few times a day; what is still missing is worked out anew each time."""
    now = datetime.now(timezone.utc)
    today = now.astimezone(timezone(timedelta(hours=6))).date()
    path, memory = out / "missing.json", out / "notices" / "trail.json"
    kept = {"told": [], "pages": {}, "read_at": ""} | n._load(memory)
    rules: dict[str, Any] = {}
    report: dict[str, Any] = {}
    if not kept["read_at"] or now - datetime.fromisoformat(kept["read_at"]) >= timedelta(hours=EVERY_HOURS):
        told, errors = read_lists(rules, get)
        if errors:
            report["errors"] = errors
        if told:
            kept |= {"told": told, "read_at": now.isoformat(timespec="seconds")}
            report["told"] = len(told)
    if not kept["told"]:
        return report
    offices = n._load(out / "notices" / "offices.json")
    seen = offices.get("seen", {})
    done = {i["id"] for i in offices.get("items", [])} | {k for k, v in seen.items() if v.get("times", 0) >= 2}
    waiting = [f for f in offices.get("found", []) if f["id"] not in done]
    items = find_missing(kept["told"], n._load(out / "circulars.json").get("items", []), waiting, today)
    follow(items, kept["pages"], now, rules, get)
    links = {link for i in items for link in i["links"]}
    kept["pages"] = {k: v for k, v in kept["pages"].items() if k in links}
    kept["found"] = trail(items, kept["pages"], seen, today)
    # What was turned down has to be remembered as long as a page still points to it.
    kept["ids"] = [file_id(url) for page in kept["pages"].values() for url in page["files"] + [g[0] for g in page["pictures"]]]
    n._save(memory, kept)
    items.sort(key=lambda i: (i["coming"], i["deadline"] or "9999", i["org"]))
    n._save(path, {"version": 1, "updated_at": kept["read_at"], "items": [
        {k: i[k] for k in ("id", "org", "host", "count", "deadline", "kind", "coming", "link", "source", "why") if k in i} for i in items]})
    return report | {"missing": len(items), "with_file": len(kept["found"])}


def read_lists(rules: dict[str, Any], get: Get) -> tuple[list[dict[str, Any]], list[str]]:
    told, errors = [], []
    for url, kind in PAGES:
        try:
            if not allowed(url, rules, get):
                errors.append(f"{urlsplit(url).netloc}: its robots.txt says no")
                continue
            page = get(url)[0].decode("utf-8", "replace")
            rows = list((ezjobs if url == EZ else bdgovt)(page))
            if not rows:
                errors.append(f"{url}: no list found on the page")
            told += [r | {"kind": kind, "link": urljoin(url, html.unescape(r["link"]))} for r in rows]
        except (OSError, ValueError) as exc:
            errors.append(f"{url}: {exc}"[:160])
    return told, errors
