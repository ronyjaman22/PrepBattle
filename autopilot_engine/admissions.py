"""Collects university admission dates for the app's admission section.

Dates come only from the universities themselves. Some print them on a page a
program can read; those are read again on every run. Others publish a scanned
notice, or turn programs away; a person reads those and types the dates into
admission_notices.json, with the notice they came from. No site's block is
worked around, and nothing is guessed: a page that no longer looks as expected
raises an error, and the dates read earlier stay up.

Standard library only.
"""

from __future__ import annotations

import html
import json
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from .feeds import BD_TIME, Fetcher, _write, http_get

NOTICES = Path(__file__).with_name("admission_notices.json")

# How long an admission stays in the list after its last date.
KEEP_DAYS = 45

KINDS = ("apply", "fee", "list", "admit", "exam", "result", "enrol")

Event = dict[str, Any]

# ---------------------------------------------------------------------------
# Reading dates
# ---------------------------------------------------------------------------
_BN_DIGITS = str.maketrans("০১২৩৪৫৬৭৮৯", "0123456789")


def plain(text: str) -> str:
    """Western digits, and one spelling for the letter that Unicode has two of."""
    return text.translate(_BN_DIGITS).replace("\u09af\u09bc", "\u09df")


_MONTHS = {
    plain(name): i
    for i, names in enumerate(
        (
            ("january", "jan", "জানুয়ারি", "জানুয়ারী"), ("february", "feb", "ফেব্রুয়ারি", "ফেব্রুয়ারী"),
            ("march", "mar", "মার্চ"), ("april", "apr", "এপ্রিল"), ("may", "মে"), ("june", "jun", "জুন"),
            ("july", "jul", "জুলাই"), ("august", "aug", "আগস্ট"), ("september", "sept", "sep", "সেপ্টেম্বর"),
            ("october", "oct", "অক্টোবর"), ("november", "nov", "নভেম্বর"), ("december", "dec", "ডিসেম্বর"),
        ),
        1,
    )
    for name in names
}
_CLOCK = r"(\d{1,2})[:.](\d{2})\s*([AP])\.?M\b"
_DATE = re.compile(
    r"(?<!\d)(\d{1,2})[-/ ]+(\d{1,2}|" + "|".join(sorted(_MONTHS, key=len, reverse=True)) + r")[-/ ,]+(20\d\d)(?!\d)"
    r"(?:,?\s*(?:[a-z]+day,?\s*)?" + _CLOCK + ")?",
    re.I,
)


def _hour(h: str, half: str) -> int:
    return int(h) % 12 + (12 if half.upper() == "P" else 0)


def dates_in(text: str) -> list[str]:
    """Every date in [text], as 2027-01-28 or 2027-01-28T09:30."""
    out = []
    for m in _DATE.finditer(plain(text)):
        d, mon, y, h, minute, half = m.groups()
        month = int(mon) if mon.isdigit() else _MONTHS[mon.lower()]
        try:
            when = date(int(y), month, int(d)).isoformat()
        except ValueError:
            continue
        out.append(f"{when}T{_hour(h, half):02d}:{minute}" if h else when)
    return out


def clocks_in(text: str) -> list[str]:
    return [f"{_hour(h, half):02d}:{m}" for h, m, half in re.findall(_CLOCK, plain(text), re.I)]


def lines_of(page: str) -> list[str]:
    """The visible text of a page, one element to a line."""
    page = re.sub(r"<!--.*?-->|<(script|style|svg|noscript)\b.*?</\1>", " ", page, flags=re.S | re.I)
    page = re.sub(r"</?(?:p|br|li|ul|ol|div|h\d|tr|td|th|table|span|section)\b[^>]*>", "\n", page, flags=re.I)
    text = html.unescape(re.sub(r"<[^>]+>", " ", page))
    lines = (re.sub(r"\s+", " ", line).strip() for line in text.split("\n"))
    return [line for line in lines if line]


# ---------------------------------------------------------------------------
# Reading a list of "title, then date"
# ---------------------------------------------------------------------------
# The first match decides, so the more particular comes first.
_KIND_WORDS = (
    ("result", r"result|merit list|ফলাফল"),
    ("list", r"eligible candidates"),
    ("admit", r"admit card|প্রবেশ ?পত্র"),
    ("fee", r"fee payment"),
    ("exam", r"admission test|পরীক্ষার সময়"),
    ("apply", r"application|আবেদন"),
)


def kind_of(title: str) -> str | None:
    text = plain(title)
    return next((k for k, words in _KIND_WORDS if re.search(plain(words), text, re.I)), None)


def unit_of(title: str) -> str:
    m = re.search(r"\bUnit\s*-?\s*([A-Z]\d?)\b|\b([A-Z]\d?)-Unit\b", title)
    return f"{m[1] or m[2]} ইউনিট" if m else ""


def event(kind: str, start: str = "", end: str = "", unit: str = "", maybe: bool = False) -> Event:
    e: Event = {"kind": kind, "unit": unit, "start": start, "end": end, "maybe": maybe}
    return e


def titled_dates(lines: list[str]) -> list[Event]:
    """Pairs each date with the title above it."""
    events: list[Event] = []
    title = ""
    for line in lines:
        found = dates_in(line)
        if found:
            kind = kind_of(title)
            if kind is None:
                continue
            last = events[-1] if events else None
            if last and last["_title"] == title:  # "18-12-2026", "to", "29-12-2026"
                last["end"] = found[-1]
                continue
            e = event(kind, unit=unit_of(title), maybe=bool(re.search(r"tentative|সম্ভাব্য", title, re.I)))
            if len(found) > 1:
                e["start"], e["end"] = found[0], found[-1]
            elif re.search(r"closing", title, re.I) or kind == "fee":
                e["end"] = found[0]
            else:
                e["start"] = found[0]
            events.append({**e, "_title": title})
        elif clocks_in(line):
            last = events[-1] if events else None
            # The hour of a one-day event stands on a line of its own.
            if last and last["_title"] == title and last["start"] and not last["end"] and "T" not in last["start"]:
                hours = clocks_in(line)
                day = last["start"]
                last["start"] = f"{day}T{hours[0]}"
                if len(hours) > 1:
                    last["end"] = f"{day}T{hours[1]}"
        elif line.lower() not in ("to", "-", "–"):
            title = line
    return [{k: v for k, v in e.items() if k != "_title"} for e in events]


def _between(lines: list[str], start: str, stop: str = r"$^") -> list[str]:
    at = next((i for i, line in enumerate(lines) if re.search(start, line, re.I)), None)
    if at is None:
        raise ValueError(f"no '{start}' on the page, which begins: {' | '.join(lines[:4])[:160]}")
    rest = lines[at + 1:]
    end = next((i for i, line in enumerate(rest) if re.search(stop, line, re.I)), len(rest))
    return rest[:end]


# ---------------------------------------------------------------------------
# One reader for each site
# ---------------------------------------------------------------------------
def read_du(raw: bytes) -> list[Event]:
    page = plain(raw.decode("utf-8", "replace"))
    kinds = {"application": "apply", "admit-card": "admit", "exam-date": "exam"}
    events, unit = [], ""
    for name, row in re.findall(r'<tr class="[a-z]+-row ([a-z-]+)">(.*?)</tr>', page, flags=re.S):
        head = re.search(r"<td rowspan=[^>]*>(.*?)</td>", row, flags=re.S)
        if head:
            unit = " ".join(lines_of(head[1]))
        when = dates_in(" ".join(lines_of(row)))
        if name in kinds and len(when) == 2:
            events.append(event(kinds[name], *when, unit=unit))
    return events


def read_ru(raw: bytes) -> list[Event]:
    return titled_dates(_between(lines_of(raw.decode("utf-8", "replace")), r"^Important Dates$", r"^Undergraduate Admission|^©"))


def read_jnu(raw: bytes) -> list[Event]:
    lines = _between(lines_of(raw.decode("utf-8", "replace")), r"^Important Dates$", r"^Contact us$")
    return titled_dates([line for line in lines if line.lower() not in ("going on", "upcoming", "closed", "completed", "ended")])


def read_ruet(raw: bytes) -> list[Event]:
    lines = _between(lines_of(raw.decode("utf-8", "replace")), r"^Date & Time$")
    events = titled_dates(lines)
    parts = [(clocks_in(a), b) for a, b in zip(lines, lines[1:]) if b in ("MCQ", "Drawing")]
    test = next((e for e in events if e["kind"] == "exam"), None)
    if test and parts and all(len(hours) == 2 for hours, _ in parts):
        events.remove(test)
        day = test["start"][:10]
        for (start, end), part in parts:
            events.append(event("exam", f"{day}T{start}", f"{day}T{end}", "MCQ" if part == "MCQ" else "অঙ্কন"))
    return events


def read_mist(raw: bytes) -> list[Event]:
    lines = lines_of(raw.decode("utf-8", "replace"))
    ends = {d for i, line in enumerate(lines[:-1]) if line == "Application Deadline" for d in dates_in(lines[i + 1])}
    if len(ends) != 1:  # units with different deadlines need a person's look
        raise ValueError(f"expected one deadline, found {len(ends)}")
    return [event("apply", end=ends.pop())]


def read_buet(raw: bytes) -> list[Event]:
    text = " ".join(lines_of(raw.decode("utf-8-sig", "replace")))
    m = re.search(r"UG Admission 20\d\d-20\d\d is now open and will continue until (\d{1,2}:\d\d [AP]M) on (\d{1,2} \w+ 20\d\d)", text)
    if not m:
        raise ValueError("no sentence about the application deadline")
    return [event("apply", end=dates_in(f"{m[2]} {m[1]}")[0])]


def read_cuet(raw: bytes) -> list[Event]:
    text = " ".join(lines_of(raw.decode("utf-8", "replace")))
    m = re.search(r"Undergraduate Admission Test for the Academic Session 20\d\d-20\d\d of CUET will be held on (\d{1,2} \w+ 20\d\d)", text)
    if not m:
        raise ValueError("no sentence about the test date")
    return [event("exam", start=dates_in(m[1])[0])]


def read_agri(raw: bytes) -> list[Event]:
    d = json.loads(raw)["data"]

    def at(key: str) -> str:
        when = datetime.fromisoformat(d[key])
        return when.strftime("%Y-%m-%dT%H:%M") if when.hour or when.minute else when.date().isoformat()

    day = at("exam_date")
    return [
        event("apply", at("reg_start_date"), at("reg_end_date")),
        event("admit", at("admit_card_download_start_date")),
        event("exam", f"{day}T{d['exam_start_time']}", f"{day}T{d['exam_end_time']}"),
        event("result", at("result_publish_date")),
        event("enrol", at("admission_payment_start_date")[:10], at("admission_payment_last_date")),
    ]


# id in admission_notices.json: (page, reader, what must be found there)
SITES: dict[str, tuple[str, Callable[[bytes], list[Event]], set[str]]] = {
    "du": ("https://admission.eis.du.ac.bd/", read_du, {"apply", "exam"}),
    "ru": ("https://admission.ru.ac.bd/", read_ru, {"apply", "exam"}),
    "jnu": ("https://jnuadmission.com/", read_jnu, {"exam"}),
    "ruet": ("https://admission.ruet.ac.bd/", read_ruet, {"apply", "exam"}),
    "mist": ("https://admission.mist.ac.bd/", read_mist, {"apply"}),
    "buet": ("https://www.buet.ac.bd/web/angular_app/modules/ugAdmission/ugAdmission.tpl.html", read_buet, {"apply"}),
    "cuet": ("https://www.cuet.ac.bd/admission", read_cuet, {"exam"}),
    "agri": ("https://acas.edu.bd/api/registration/admission-year", read_agri, {"apply", "exam"}),
}


# ---------------------------------------------------------------------------
# Putting it together
# ---------------------------------------------------------------------------
def _day(when: str) -> date:
    return datetime.fromisoformat(when).date()


def tidy(events: list[Event], session: str) -> list[Event]:
    """Checks the dates, and says once what is the same for every unit.

    Admission to session 2026-27 runs from July 2026 to August 2027. Anything
    else is last year's page, next year's page or a misprint.
    """
    year = int(plain(session)[:4])
    opens, closes = date(year, 7, 1), date(year + 1, 8, 31)
    merged: list[Event] = []
    for e in events:
        if e["kind"] not in KINDS or not (e["start"] or e["end"]):
            raise ValueError(f"unusable date: {e}")
        for when in filter(None, (e["start"], e["end"])):
            if not opens <= _day(when) <= closes:
                raise ValueError(f"{e['kind']} on {when} is not in session {year}")
        if e["start"] and e["end"] and _day(e["start"]) > _day(e["end"]):
            raise ValueError(f"{e['kind']} ends before it starts: {e}")
        # "Opens" and "closes" on two lines are one period.
        half = next((m for m in merged if m["kind"] == e["kind"] and m["unit"] == e["unit"]
                     and bool(m["start"]) != bool(e["start"]) and bool(m["end"]) != bool(e["end"])), None)
        if half:
            half["start"], half["end"] = half["start"] or e["start"], half["end"] or e["end"]
        else:
            merged.append(dict(e))
    out: list[Event] = []
    for kind in KINDS:
        same = [e for e in merged if e["kind"] == kind]
        if len(same) > 1 and len({(e["start"], e["end"], e["maybe"]) for e in same}) == 1:
            same = [{**same[0], "unit": ""}]
        out += same
    out.sort(key=lambda e: e["start"] or e["end"])
    return out


def last_day(events: list[Event]) -> date:
    return max(_day(e["end"] or e["start"]) for e in events)


def collect_admissions(
    now: datetime, get: Fetcher = http_get, earlier: list[dict[str, Any]] | None = None
) -> tuple[list[dict[str, Any]], list[str]]:
    """All admissions, and what went wrong. A site that cannot be read keeps
    the dates in [earlier]."""
    today = now.astimezone(BD_TIME).date()
    known = json.loads(NOTICES.read_text(encoding="utf-8"))
    before = {a["id"]: a for a in earlier or []}
    errors: list[str] = []

    def one(a: dict[str, Any]) -> dict[str, Any] | None:
        typed = [event(**e) for e in a["dates"]]
        item = {k: a[k] for k in ("id", "name", "session", "goals", "site", "source", "source_name", "read_on")}
        item["auto"] = False
        try:
            if a["id"] in SITES:
                url, reader, needed = SITES[a["id"]]
                try:
                    live = tidy(reader(get(url)), a["session"])
                    missing = needed - {e["kind"] for e in live}
                    if missing:
                        raise ValueError(f"no date for {', '.join(sorted(missing))}")
                except Exception as exc:  # one broken site must not stop the rest
                    errors.append(f"{a['id']}: {type(exc).__name__}: {exc}")
                    old = before.get(a["id"])
                    return old and {**old, "auto": False}  # not kept up to date just now
                for e in live:  # the page may leave out when applying began
                    twin = next((t for t in typed if t["kind"] == e["kind"] and t["unit"] == e["unit"]), None)
                    if twin and not e["start"] and _day(twin["start"]) <= _day(e["end"]):
                        e["start"] = twin["start"]
                found = {e["kind"] for e in live}
                rest = [e for e in typed if e["kind"] not in found]
                typed = live + rest
                if not rest:  # nothing here depends on a person's reading
                    item |= {"auto": True, "read_on": today.isoformat()}
            item["dates"] = tidy(typed, a["session"])
        except ValueError as exc:
            errors.append(f"{a['id']}: {exc}")
            return None
        return item

    with ThreadPoolExecutor(max_workers=6) as pool:
        items = [i for i in pool.map(one, known) if i]
    fresh = [i for i in items if last_day(i["dates"]) >= today - timedelta(days=KEEP_DAYS)]
    return fresh, errors


def update_admissions(out_dir: Path, now: datetime | None = None, get: Fetcher = http_get) -> dict[str, Any]:
    """Refresh admissions.json. With nothing to write, the earlier file stays."""
    now = now or datetime.now(timezone.utc)
    path = out_dir / "admissions.json"
    try:
        earlier = json.loads(path.read_text(encoding="utf-8"))["items"]
    except (OSError, ValueError, KeyError):
        earlier = []
    items, errors = collect_admissions(now, get, earlier)
    if items:
        _write(path, items, now)
    return {"admissions": len(items), "dates": sum(len(i["dates"]) for i in items), "admission_errors": errors}
