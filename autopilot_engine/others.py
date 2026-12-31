"""Which recruitments other job sites know of and we do not.

Only for the owner's admin page. From the other sites come bare facts: the
office's name, its official website, the number of posts and the last date.
Never their text, pictures or arrangement, and nothing of it is shown to
students; the circular itself is taken from the official notice.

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
from .offices import words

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


def core(name: str) -> str:
    """The part of a name that tells one office from another."""
    return n.squash(_COMMON.sub(" ", n.unicodedata.normalize("NFC", name))) or n.squash(name)


def _parts(name: str) -> list[str]:
    text = _COMMON.sub(" ", n.unicodedata.normalize("NFC", name)).replace("-", "")
    return [p for p in (n.squash(w) for w in re.split(r"[\s,/।]+", text)) if len(p) > 1]


def same_name(a: str, b: str, more: int = 1) -> bool:
    """Every word of the shorter name is in the longer one, which has at most [more] of its own.

    Word by word, since খুলনা বিশ্ববিদ্যালয় and ঢাকা বিশ্ববিদ্যালয় are much alike as a whole."""
    short, long = sorted((_parts(a), _parts(b)), key=len)
    if not short:
        return n.squash(a) == n.squash(b)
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
        twin = next((o for o in out if same_office(item, o | {"apply_url": f"https://{o['host']}/" if o["host"] else "", "vacancies": o["count"]})
                     or short_name(o) == short_name(item)), None)
        if twin:
            for key in ("host", "count", "deadline"):
                twin[key] = twin[key] or item[key]
            continue
        out.append(dict(item))
    for item in out:
        item["kind"] = kind_of(item)
        item["id"] = hashlib.sha1(f"{core(item['org'])}|{item['deadline']}".encode()).hexdigest()[:10]
        item["coming"] = any(item["host"] == w["host"] or len(core(item["org"])) >= 6 and core(item["org"]) in n.squash(w["title"]) for w in waiting)
    return sorted(out, key=lambda i: (i["coming"], i["deadline"] or "9999", i["org"]))


def update_missing(out: Path, get: Get = n.fetch) -> dict[str, Any]:
    now = datetime.now(timezone.utc)
    path = out / "missing.json"
    last = n._load(path)
    if last.get("updated_at") and now - datetime.fromisoformat(last["updated_at"]) < timedelta(hours=EVERY_HOURS):
        return {"missing": len(last["items"])}
    rules: dict[str, Any] = {}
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
    if not told:
        return {"errors": errors}
    offices = n._load(out / "notices" / "offices.json")
    done = {i["id"] for i in offices.get("items", [])} | {k for k, v in offices.get("seen", {}).items() if v.get("times", 0) >= 2}
    waiting = [f for f in offices.get("found", []) if f["id"] not in done]
    today = now.astimezone(timezone(timedelta(hours=6))).date()
    items = find_missing(told, n._load(out / "circulars.json").get("items", []), waiting, today)
    n._save(path, {"version": 1, "updated_at": now.isoformat(timespec="seconds"), "told": len(told), "items": [
        {k: i[k] for k in ("id", "org", "host", "count", "deadline", "kind", "coming", "link")} for i in items]})
    return {"missing": len(items), "told": len(told)} | ({"errors": errors} if errors else {})
