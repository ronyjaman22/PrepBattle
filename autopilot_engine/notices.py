"""Reads the official notice behind each circular: page pictures and checked facts.

Two different Gemini models read the same pages without seeing each other's
answer. A fact is published only when both say the same and it passes the checks
here. Posts, vacancies and the last date always come from the government list,
never from a reading. A notice whose last date or posts do not fit the list is
not shown at all, since an office's page often still carries last year's notice.

Needs Pillow, and poppler's pdftoppm (on Windows the system's own reader).
"""

from __future__ import annotations

import base64
import functools
import io
import json
import re
import shutil
import ssl
import subprocess
import tempfile
import time
import unicodedata
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta, timezone
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote, urljoin, urlsplit

# The free quota is 20 requests a day for each model by itself. The newspaper asks
# others first (see gemini_client.py), so the two hardly eat each other's share.
# Tried 2026-12-31 on three notices read by eye: every pair of these published no
# wrong fact. gemini-3.1-flash-lite misread a date and is not used.
MODELS = ("gemini-3.7-flash", "gemini-helium", "gemini-3-flash-preview", "gemini-3.8-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite")
A_DAY = 10  # notices read in one quota day
TRIES = 3  # days on which a notice may fail before it is left alone
MAX_PAGES = 20
MAX_BYTES = 20_000_000
PACIFIC = timezone(timedelta(hours=-8))  # Gemini's free quota starts again at midnight there

# National Pay Scale 2026 as printed in the notices. A grade not listed here is accepted on two equal readings.
SCALES = {13: (24000, 58000), 14: (23500, 56800), 15: (22800, 55200), 16: (21900, 52900),
          17: (21400, 51900), 20: (20000, 48400)}
LOWEST_PAY = 20000  # below this a reading comes from an older scale, printed or remembered

PROMPT = """You are given the pages of one official Bangladeshi recruitment notice, each as an upper and a lower half that overlap a little. Copy facts from it.
Rules:
- Today is {today}. Read every digit from the picture itself. The pay scales you remember (2009, 2015) are out of date; a new National Pay Scale 2026 is in force.
- Bangla digits: ০=0 ১=1 ২=2 ৩=3 ৪=4 ৫=5 ৬=6 ৭=7 ৮=8 ৯=9. Do not take ৪ for 8 or ৭ for 9. Counts are often repeated in words: use both.
- The pages may be of two notices of one office, each with its own table: then give the posts of both, with the conditions of its own notice for each post.
- What is not printed, or cannot be read with certainty, is null. Never guess and never fill in what such notices usually say.
- Bangla text is copied exactly as printed, without the leading (ক), (খ).
Answer with one JSON object:
{{"org":"the office's Bangla name as printed at the top, one line",
"end":"YYYY-MM-DD HH:MM last time to submit online","start":"YYYY-MM-DD HH:MM","notice_date":"YYYY-MM-DD",
"posts":[{{"name":"","count":0,"grade":0,"scale_min":0,"scale_max":0,"qualification":["one entry per condition"],"age_min":0,"age_max":0,"fee_base":0,"fee_charge":0,"fee_total":0}}],
"age_on":"YYYY-MM-DD the date on which age is counted","age_exceptions":true or false (true if any group or post has another upper age limit),
"special_fee":{{"base":0,"charge":0,"total":0}} (for the backward groups: small ethnic groups, disabled, third gender),
"fee_hours":72,"sms_code":"first word of the SMS sent to 16222",
"districts_allowed":["only these districts may apply"] or null,"districts_not_allowed":["people of these may not apply"] or null,"districts_vary_by_post":true or false,
"one_post_only":true or false (true only if it says one person may apply for one post only),
"exams":["written","practical","viva","mcq"],
"photo_px":"300x300","photo_kb":100,"sign_px":"300x80","sign_kb":60,
"documents":["papers to bring to the viva"]}}
Give fee and age for every post, also when the notice states them once for several posts (the fee is that of an ordinary applicant; charge is Teletalk's service charge)."""

Ask = Callable[[str, list[bytes]], dict[str, Any]]


class QuotaSpent(RuntimeError):
    pass


# ---------------------------------------------------------------------------
# Finding and drawing the notice
# ---------------------------------------------------------------------------
@functools.cache
def _trust() -> ssl.SSLContext:
    # Many of these government sites only speak older ciphers. Certificates are still checked.
    context = ssl.create_default_context()
    context.set_ciphers("DEFAULT:@SECLEVEL=1")
    # Some also leave out the middle certificates of their chain. These two, sent by the
    # others, lead to a root the system trusts by itself.
    context.load_verify_locations(Path(__file__).with_name("teletalk_chain.pem"))
    return context


def fetch(url: str, seconds: float = 30) -> tuple[bytes, str]:
    parts = urlsplit(url)
    url = parts._replace(path=quote(parts.path, safe="/%")).geturl()
    agent, data, size = {"User-Agent": "Mozilla/5.0 (compatible; PrepFeedReader/1.0)"}, b"", 0
    for _ in range(6):
        req = urllib.request.Request(url, headers=agent | ({"Range": f"bytes={len(data)}-"} if data else {}))
        with urllib.request.urlopen(req, timeout=seconds, context=_trust()) as resp:
            rest = re.fullmatch(r"bytes (\d+)-\d+/(\d+)", resp.headers.get("Content-Range") or "") if resp.status == 206 else None
            if data and not (rest and int(rest[1]) == len(data) and int(rest[2]) == size):
                data = b""  # it sends the whole file again
            told = resp.headers.get("Content-Length") or ""
            if not data:
                size = int(told) if told.isdigit() else 0
            # When the line breaks, read() gives what came so far and says nothing.
            data += resp.read(MAX_BYTES + 1 - len(data))
            if len(data) >= min(size, MAX_BYTES + 1):
                return data, resp.geturl()
    raise OSError(f"only {len(data)} of {size} bytes came")


def find_pdfs(apply_url: str, get: Callable[[str], tuple[bytes, str]] = fetch) -> list[str]:
    """Notice links on the application page or one folder below it, likeliest first."""
    host = urlsplit(apply_url).hostname
    if not host or not host.endswith(".teletalk.com.bd"):
        return []
    todo, seen, found = [apply_url], set(), []
    while todo and len(seen) < 4:
        page = todo.pop(0)
        if page in seen:
            continue
        seen.add(page)
        try:
            data, base = get(page)
        except OSError:
            if len(seen) == 1:
                raise
            continue
        for link in re.findall(r"""href\s*=\s*["']([^"']+)["']""", data.decode("utf-8", "replace"), re.I):
            full = urljoin(base, link.strip()).split("#")[0]
            if urlsplit(full).hostname != host:
                continue
            if urlsplit(full).path.lower().endswith(".pdf"):
                if full not in found:
                    found.append(full)
            elif len(seen) == 1 and re.fullmatch(r"[\w-]*\d[\w-]*/?", link.strip()):
                todo.append(full)

    def rank(url: str) -> tuple[int, str]:
        name = urlsplit(url).path.rsplit("/", 1)[-1].lower()
        dull = any(w in name for w in ("admit", "result", "seat", "manual", "guide", "syllabus", "interview", "selected", "list"))
        dates = re.findall(r"20[12]\d(?:[01]\d[0-3]\d)?", name)
        return (0 if dull else 1), max(dates, default="2025")

    # A stable sort keeps the page's own order among equals.
    return sorted(found, key=rank, reverse=True)[:3]


def draw(pdf: bytes) -> list[Any]:
    """The pages as grey pictures, 1500 pixels wide. A photo of a notice is one page."""
    from PIL import Image

    if pdf[:3] == b"\xff\xd8\xff" or pdf[:4] == b"\x89PNG":
        with Image.open(io.BytesIO(pdf)) as image:
            grey = image.convert("L")
        if grey.width < 700:
            raise ValueError("the picture is too small to read")
        return [grey.resize((1500, round(grey.height * 1500 / grey.width)))]

    with tempfile.TemporaryDirectory() as folder:
        source = Path(folder, "in.pdf")
        source.write_bytes(pdf)
        if shutil.which("pdftoppm"):
            command = ["pdftoppm", "-l", str(MAX_PAGES + 1), "-gray", "-png", "-scale-to-x", "1500", "-scale-to-y", "-1", str(source), str(Path(folder, "p"))]
        else:
            script = Path(__file__).with_name("draw_pdf.ps1")
            command = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script), str(source), folder, str(MAX_PAGES + 1)]
        # pdftoppm also ends with an error over a flaw that did not keep it from drawing the pages.
        done = subprocess.run(command, capture_output=True, timeout=180)
        pages = []
        for path in sorted(Path(folder).glob("p*.png")):
            with Image.open(path) as image:
                grey = image.convert("L")
                if grey.width != 1500:
                    grey = grey.resize((1500, round(grey.height * 1500 / grey.width)))
                pages.append(grey)
    if not pages:
        raise ValueError("no pages: " + done.stderr.decode("utf-8", "replace").strip()[:80])
    if len(pages) > MAX_PAGES:
        raise ValueError(f"{len(pages)} pages")
    return pages


def halves(pages: list[Any]) -> list[bytes]:
    out = []
    for page in pages:
        for top, bottom in ((0, 0.54), (0.46, 1)):
            buffer = io.BytesIO()
            page.crop((0, int(page.height * top), page.width, int(page.height * bottom))).save(buffer, "JPEG", quality=85)
            out.append(buffer.getvalue())
    return out


# ---------------------------------------------------------------------------
# Asking
# ---------------------------------------------------------------------------
def gemini(key: str, spent: set[str], prompt: str = PROMPT) -> Ask:
    def ask(model: str, pictures: list[bytes]) -> dict[str, Any]:
        parts: list[dict[str, Any]] = [{"text": prompt.format(today=date.today().isoformat())}]
        parts += [{"inline_data": {"mime_type": "image/jpeg", "data": base64.b64encode(p).decode()}} for p in pictures]
        body = json.dumps({"contents": [{"parts": parts}], "generationConfig": {
            "responseMimeType": "application/json", "mediaResolution": "MEDIA_RESOLUTION_HIGH"}}).encode()
        req = urllib.request.Request(
            f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
            data=body, headers={"Content-Type": "application/json", "x-goog-api-key": key})
        problem = ""
        for wait in (0, 20, 45):
            time.sleep(wait)
            try:
                with urllib.request.urlopen(req, timeout=200) as resp:
                    raw = json.loads(resp.read())
                text = "".join(p.get("text", "") for p in raw["candidates"][0]["content"]["parts"] if not p.get("thought"))
                answer = json.loads(text)
                return answer[0] if isinstance(answer, list) else answer
            except urllib.error.HTTPError as exc:
                said = exc.read().decode("utf-8", "replace")
                problem = f"HTTP {exc.code}"
                if exc.code == 429 and "PerDay" in said:
                    spent.add(model)
                    raise QuotaSpent(model) from exc
                if exc.code not in (429, 500, 503, 504):
                    break
            except (OSError, KeyError, IndexError, ValueError) as exc:
                problem = type(exc).__name__
        raise RuntimeError(f"{model}: {problem}")
    return ask


# ---------------------------------------------------------------------------
# Checking
# ---------------------------------------------------------------------------
_DIGITS = str.maketrans("০১২৩৪৫৬৭৮৯", "0123456789")
_ALIKE = str.maketrans({"ণ": "ন", "ী": "ি", "ূ": "ু", "শ": "স", "ষ": "স", "ঁ": "", "ং": "ঙ", "\u200c": "", "\u200d": ""})
# Words that change what a condition means; both readings must have the same ones in the same order.
_WEIGHTY = re.compile(r"\d+|প্রথম|দ্বিতীয়|তৃতীয়|স্নাতকোত্তর|স্নাতক|উচ্চ|মাধ্যমিক|নিম্ন|ডিপ্লোমা|জুনিয়র|অষ্টম|পঞ্চম|অথবা|অন্যূন|সর্বনিম্ন|বিজ্ঞান|বাণিজ্য|মানবিক|না\b|নয়")


def plain(text: Any) -> str:
    return unicodedata.normalize("NFC", str(text or "")).translate(_DIGITS)


def squash(text: Any) -> str:
    return re.sub(r"[^\w\u0980-\u09ff]", "", plain(text).lower().translate(_ALIKE))


def alike(a: Any, b: Any) -> float:
    return SequenceMatcher(None, squash(a), squash(b), autojunk=False).ratio()


def same_text(a: Any, b: Any) -> bool:
    if not squash(a) or not squash(b):
        return False
    weigh = lambda t: _WEIGHTY.findall(unicodedata.normalize("NFC", plain(t)))
    return weigh(a) == weigh(b) and alike(a, b) >= 0.93


def number(value: Any) -> int | None:
    if isinstance(value, bool) or value is None:
        return None
    digits = re.sub(r"[,\s]|/-", "", plain(value))
    return int(digits) if re.fullmatch(r"\d{1,7}", digits) else None


def moment(value: Any) -> datetime | None:
    try:
        return datetime.strptime(str(value).strip()[:16].replace("T", " "), "%Y-%m-%d %H:%M")
    except ValueError:
        return None


def day(value: Any) -> str | None:
    try:
        return date.fromisoformat(str(value).strip()[:10]).isoformat()
    except ValueError:
        return None


def pair_posts(official: list[dict[str, Any]], read: list[dict[str, Any]]) -> dict[int, dict[str, Any]]:
    """Which read post is which official post, only where there is no doubt."""
    counts = [p["count"] for p in official]
    read_counts = [number(p.get("count")) for p in read]
    scores = []
    for i, post in enumerate(official):
        for j, other in enumerate(read):
            name = alike(post["name"], other.get("name"))
            equal = post["count"] > 0 and post["count"] == read_counts[j]
            alone = equal and counts.count(post["count"]) == 1 and read_counts.count(post["count"]) == 1
            # A name in English on the list can only be known by a number nobody else has.
            if name >= 0.75 or (alone and (name >= 0.5 or not re.search("[\u0980-\u09ff]", post["name"]))):
                scores.append((name + (0.3 if equal else 0), i, j))
    pairs: dict[int, dict[str, Any]] = {}
    for score, i, j in sorted(scores, reverse=True):
        rivals = [s for s, a, b in scores if (a == i) != (b == j) and s > score - 0.04]
        if rivals:
            continue
        if i not in pairs and not any(read[j] is p for p in pairs.values()):
            pairs[i] = read[j]
    return pairs


def fits(circular: dict[str, Any], reading: dict[str, Any]) -> bool:
    """Whether this reading is of the circular's own notice, not an older one."""
    end = moment(reading.get("end"))
    posts = [p for p in reading.get("posts") or [] if isinstance(p, dict)]
    if end is None or end.date().isoformat() != circular["deadline"] or len(posts) != len(circular["posts"]):
        return False
    return len(pair_posts(circular["posts"], posts)) * 2 >= len(posts)


def twins(a: str, b: str) -> bool:
    """Two notices of one day: the same folder, and the same date or year in the file names."""
    (folder, one), (other, two) = (urlsplit(u).path.rsplit("/", 1) for u in (a, b))
    dates = [re.findall(r"20[12]\d(?:[01]\d[0-3]\d)?", name) for name in (one, two)]
    return folder == other and dates[0] == dates[1] != []


def part_of(circular: dict[str, Any], reading: Any) -> bool:
    """Whether this is one of two notices whose posts the list shows together."""
    posts = [p for p in reading.get("posts") or [] if isinstance(p, dict)] if isinstance(reading, dict) else []
    return 0 < len(posts) < len(circular["posts"]) and day(reading.get("end")) == circular["deadline"] and len(pair_posts(circular["posts"], posts)) * 2 > len(posts)


# What Teletalk takes in all for the usual fees of 50, 100, 150, 200, 300, 500 and 1000 taka.
USUAL_TOTALS = {56, 112, 168, 223, 224, 335, 336, 558, 560, 1115, 1120}


def teletalk_fee(base: Any, charge: Any, total: Any) -> int | None:
    base, charge, total = number(base), number(charge), number(total)
    if total in USUAL_TOTALS and (not charge or base == total):
        return total  # the notice prints only the whole sum
    if None in (base, charge, total) or base + charge != total:
        return None
    # Teletalk's share is about 12 percent; anything far from it was misread.
    return total if 10 <= total <= 3000 and 0.08 <= charge / max(base, 1) <= 0.16 else None


def _scale(post: dict[str, Any], grade: int | None) -> tuple[int, int] | None:
    low, high = number(post.get("scale_min")), number(post.get("scale_max"))
    if low is None or high is None or not LOWEST_PAY <= low < high:
        return None
    return (low, high) if grade not in SCALES or SCALES[grade] == (low, high) else None


def _ages(post: dict[str, Any]) -> tuple[int, int] | None:
    low, high = number(post.get("age_min")), number(post.get("age_max"))
    return (low, high) if low and high and 16 <= low <= 30 and 25 <= high <= 65 and low < high else None


def _names(value: Any) -> list[str] | None:
    return sorted(squash(v) for v in value) if isinstance(value, list) and value else None


def agree(circular: dict[str, Any], a: dict[str, Any], b: dict[str, Any], teletalk: bool = True) -> dict[str, Any]:
    """The facts both readings share. What they do not share is left out.

    Outside [teletalk] there is no service charge to check a fee with, so more
    readings must be compared by the caller."""
    def _fee(base: Any, charge: Any, total: Any) -> int | None:
        if teletalk:
            return teletalk_fee(base, charge, total)
        total = number(total)
        return total if total and 10 <= total <= 5000 else None

    def both(make: Callable[[dict[str, Any]], Any]) -> Any:
        one, two = make(a), make(b)
        return one if one is not None and one == two else None

    first = pair_posts(circular["posts"], a["posts"])
    second = pair_posts(circular["posts"], b["posts"])
    posts = []
    for i, post in enumerate(circular["posts"]):
        out: dict[str, Any] = {"name": post["name"], "count": post["count"]}
        p, q = first.get(i), second.get(i)
        if p is not None and q is not None:
            def shared(make: Callable[[dict[str, Any]], Any]) -> Any:
                one, two = make(p), make(q)
                return one if one is not None and one == two else None

            grade = shared(lambda x: number(x.get("grade")))
            if grade and 1 <= grade <= 20:
                out["grade"] = grade
            else:
                grade = None
            # Without a grade two sums are no scale: a bank's pay during and after the training, say.
            if (teletalk or grade) and (scale := shared(lambda x: _scale(x, grade))):
                out["scale"] = list(scale)
            if ages := shared(_ages):
                out["age"] = list(ages)
            if fee := shared(lambda x: _fee(x.get("fee_base"), x.get("fee_charge"), x.get("fee_total"))):
                out["fee"] = fee
            conditions = [[c for c in x.get("qualification") or [] if squash(c)] for x in (p, q)]
            if conditions[0] and same_text(" ".join(conditions[0]), " ".join(conditions[1])):
                out["needs"] = [re.sub(r"\s+", " ", str(c)).strip(" ;।|") for c in conditions[0]]
        posts.append(out)

    facts: dict[str, Any] = {"posts": posts}
    office = re.sub(r"\s+", " ", str(a.get("org") or "")).strip()
    if 5 <= len(office) <= 120 and re.search("[\u0980-\u09ff]", office) and squash(office) == squash(b.get("org")):
        facts["org"] = office
    end = both(lambda r: moment(r.get("end")))
    if end and end.hour:
        facts["end_time"] = end.strftime("%H:%M")
    start = both(lambda r: moment(r.get("start")))
    if start and start.date().isoformat() <= circular["deadline"] and start.date().isoformat() == circular.get("published"):
        facts["start_time"] = start.strftime("%H:%M") if start.hour else ""
    if noted := both(lambda r: day(r.get("notice_date"))):
        if "2026-01-01" <= noted <= circular["deadline"]:
            facts["notice_date"] = noted
    if on := both(lambda r: day(r.get("age_on"))):
        # Counted near the time of applying; a date far from it was misread.
        if abs((date.fromisoformat(on) - date.fromisoformat(circular["deadline"])).days) <= 200:
            facts["age_on"] = on
    facts["age_exceptions"] = not (a.get("age_exceptions") is False and b.get("age_exceptions") is False)
    special = both(lambda r: _fee(*(((r.get("special_fee") or {}).get(k)) for k in ("base", "charge", "total"))))
    if special:
        facts["special_fee"] = special
    hours = both(lambda r: number(r.get("fee_hours")))
    if hours in (24, 48, 72, 96, 120):
        facts["fee_hours"] = hours
    code = both(lambda r: str(r.get("sms_code") or "").strip().upper() or None)
    if code and re.fullmatch(r"[A-Z][A-Z0-9_-]{1,14}", code) and code.lower() in (urlsplit(circular["apply_url"]).hostname or "").lower():
        facts["sms_code"] = code

    # Who may apply matters most: any doubt becomes a warning instead of silence.
    allowed, barred = both(lambda r: _names(r.get("districts_allowed"))), both(lambda r: _names(r.get("districts_not_allowed")))
    quiet = all(not r.get(k) for r in (a, b) for k in ("districts_allowed", "districts_not_allowed", "districts_vary_by_post"))
    varies = any(r.get("districts_vary_by_post") is not False for r in (a, b))
    clear = all(_names(a.get(k)) == _names(b.get(k)) for k in ("districts_allowed", "districts_not_allowed"))
    if quiet and not varies:
        facts["districts"] = "open"
    elif clear and not varies and (allowed or barred):
        facts["districts"] = "listed"
        if allowed:
            facts["only"] = [str(d).strip() for d in a["districts_allowed"]]
        if barred:
            facts["except"] = [str(d).strip() for d in a["districts_not_allowed"]]
    else:
        facts["districts"] = "look"
    facts["one_post_only"] = a.get("one_post_only") is True and b.get("one_post_only") is True
    exams = both(lambda r: sorted({str(e) for e in r.get("exams") or []} & {"written", "practical", "viva", "mcq"}) or None)
    if exams:
        facts["exams"] = exams
    for name in ("photo", "sign"):
        size = both(lambda r: "x".join(re.findall(r"\d+", plain(r.get(f"{name}_px")))) or None)
        weight = both(lambda r: number(r.get(f"{name}_kb")))
        if size and re.fullmatch(r"\d{2,4}x\d{2,4}", size) and weight and 10 <= weight <= 500:
            facts[name] = {"px": size, "kb": weight}
    papers = []
    others = [d for d in b.get("documents") or [] if squash(d)]
    for paper in a.get("documents") or []:
        if any(same_text(paper, other) for other in others):
            papers.append(re.sub(r"\s+", " ", str(paper)).strip(" ;।|"))
    if papers:
        facts["documents"] = papers
        facts["documents_whole"] = len(papers) == len(a.get("documents") or []) == len(others)
    return facts


# ---------------------------------------------------------------------------
# The job
# ---------------------------------------------------------------------------
def read_notice(circular: dict[str, Any], ask: Ask, spent: set[str], get: Callable[[str], tuple[bytes, str]] = fetch,
                paint: Callable[[bytes], list[Any]] = draw) -> tuple[dict[str, Any], list[Any]] | str:
    """The checked facts and the page pictures, or in words why there are none."""
    links = find_pdfs(circular["apply_url"], get)
    if not links:
        return "no notice on the page"
    reason = "no readable notice"

    def drawn(data: bytes) -> list[Any]:
        return paint(data) if b"%PDF" in data[:1024] and len(data) <= MAX_BYTES else []

    for place, link in enumerate(links):
        data, _ = get(link)
        try:
            pages = drawn(data)
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            reason = f"pages: {exc}"[:80]
            continue
        if not pages:
            continue
        pictures, answers, misfits, joined = halves(pages), [], 0, False
        models = list(MODELS)
        while models:
            model = models.pop(0)
            if model in spent:
                continue
            try:
                answer = ask(model, pictures)
            except QuotaSpent:
                continue
            except RuntimeError as exc:
                reason = str(exc)
                continue
            if not joined and not answers and place + 1 < len(links) and twins(link, links[place + 1]) and part_of(circular, answer):
                joined = True
                data, _ = get(links[place + 1])
                try:
                    more = drawn(data)
                except (ValueError, OSError, subprocess.SubprocessError):
                    more = []
                if more and len(pages) + len(more) <= MAX_PAGES:
                    pages, models, misfits = pages + more, list(MODELS), 0
                    pictures = halves(pages)
                    continue
            if not isinstance(answer, dict) or not fits(circular, answer):
                reason = "the notice does not fit the list"
                misfits += 1
                # Two misfits mean another year's paper; more readings would only cost quota.
                if misfits == 2:
                    break
                continue
            answers.append(answer)
            if len(answers) == 2:
                return agree(circular, *answers) | {"pdf": link}, pages
        if len(MODELS) - len(spent) < 2:
            raise QuotaSpent("fewer than two models left today")
        if misfits < 2:
            raise RuntimeError(reason)
    return reason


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


def save_pages(place: Path, facts: dict[str, Any], pages: list[Any]) -> None:
    place.mkdir(parents=True, exist_ok=True)
    for i, page in enumerate(pages, 1):
        page.resize((1080, round(page.height * 1080 / page.width))).save(place / f"{i}.webp", "WEBP", quality=55, method=6)
    _save(place / "notice.json", facts | {"version": 1, "pages": len(pages), "read_at": datetime.now(timezone.utc).isoformat(timespec="seconds")})


PORTALS = re.compile(r"(?:^|\.)(?:bdjobs\.com|google\.com|forms\.gle)$")


def same_circular(a: dict[str, Any], b: dict[str, Any]) -> bool:
    """One recruitment that two places tell about."""
    if a["deadline"] != b["deadline"]:
        return False
    hosts = [(urlsplit(c["apply_url"]).hostname or "").removeprefix("www.") for c in (a, b)]
    # Many offices take their applications on one job portal.
    if hosts[0] and hosts[0] == hosts[1] and not PORTALS.search(hosts[0]):
        return True
    if sorted(p["count"] for p in a["posts"]) != sorted(p["count"] for p in b["posts"]):
        return False
    near = alike(a["org"], b["org"])
    if near >= 0.8:
        return True
    # Two banks may each seek an unnamed number of Probationary Officers. Without the same
    # name, only several numbers that are all alike tell of one recruitment.
    both_bangla = all(re.search("[\u0980-\u09ff]", c["org"]) for c in (a, b))
    told = len(a["posts"]) > 1 and all(p["count"] for p in a["posts"])
    return told and (near >= 0.5 or not both_bangla) and len(pair_posts(a["posts"], b["posts"])) == len(a["posts"])


def merge_offices(out: Path, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The government list, and what only the owner's files or the offices' own sites have."""
    items = [i for i in items if i["id"].startswith("gov_")]
    today = datetime.now(timezone(timedelta(hours=6))).date().isoformat()
    # What the owner gave comes before the offices' sites.
    for extra in [i for name in ("uploads.json", "offices.json") for i in _load(out / "notices" / name).get("items", [])]:
        if extra["deadline"] >= today and not any(same_circular(extra, i) for i in items):
            items.append(dict(extra))
    return sorted(items, key=lambda i: min(i.get("listed") or i["published"], today), reverse=True)


def mark(out: Path) -> None:
    """Tells the app which circulars have a notice, and drops those no longer listed."""
    path, folder = out / "circulars.json", out / "notices"
    feed = _load(path)
    if not feed.get("items"):
        return
    feed["items"] = merge_offices(out, feed["items"])
    for item in feed["items"]:
        notice = _load(folder / item["id"] / "notice.json")
        item.pop("notice", None)
        item.pop("facts", None)
        if notice:
            item["notice"] = notice["pages"]
            # Facts without the pages themselves: the app sends students to the office's site.
            if not notice["pages"]:
                item["facts"] = True
            # The government list has some offices in English only.
            if notice.get("org") and not re.search("[\u0980-\u09ff]", item["org"]):
                item["org"] = notice["org"]
    _save(path, feed)
    # keep.json: those the owner gave a later last day, see uploads.py.
    ids = {item["id"] for item in feed["items"]} | set(_load(folder / "keep.json").get("ids", []))
    for old in folder.iterdir() if folder.exists() else []:
        if old.is_dir() and old.name.startswith(("gov_", "off_", "up_")) and old.name not in ids:
            shutil.rmtree(old)


def update_notices(out: Path, key: str, minutes: float = 40, ask: Ask | None = None, a_day: int = A_DAY,
                   get: Callable[[str], tuple[bytes, str]] = fetch, paint: Callable[[bytes], list[Any]] = draw) -> dict[str, Any]:
    started, now = time.monotonic(), datetime.now(timezone.utc)
    quota_day = now.astimezone(PACIFIC).date().isoformat()
    folder, spent = out / "notices", set()
    state = _load(folder / "state.json")
    if state.get("day") != quota_day:
        state = {"day": quota_day, "read": 0, "tried": state.get("tried", {}), "failed": {}}
    failed = state.setdefault("failed", {})
    question = ask or gemini(key, spent)
    asked = 0

    def ask(model: str, pictures: list[bytes]) -> dict[str, Any]:
        nonlocal asked
        asked += 1
        return question(model, pictures)

    items = [i for i in _load(out / "circulars.json").get("items", []) if i["id"].startswith("gov_")]
    today = now.astimezone(timezone(timedelta(hours=6))).date().isoformat()
    state["tried"] = {k: v for k, v in state["tried"].items() if k in {i["id"] for i in items}}
    report: dict[str, Any] = {"new": [], "left": 0, "why": {}}
    waiting = []
    for item in items:
        last = state["tried"].get(item["id"], {})
        if (folder / item["id"] / "notice.json").exists() or item["deadline"] < today:
            continue
        if last.get("day") == quota_day or last.get("times", 0) >= TRIES:
            report["why"][item["id"]] = last.get("why", "")
            continue
        waiting.append(item)
    # Little time left to apply comes first, but not the ones that close today.
    # One that failed today goes behind the others, so it cannot take their turn.
    waiting.sort(key=lambda i: (failed.get(i["id"], 0), i["deadline"] == today, i["deadline"]))
    for n, item in enumerate(waiting):
        if state["read"] >= a_day or time.monotonic() - started > minutes * 60:
            report["left"] = len(waiting) - n
            break
        asked = 0
        try:
            result = read_notice(item, ask, spent, get, paint)
        except QuotaSpent:
            report["left"], report["quota"] = len(waiting) - n, "spent"
            state["read"] = a_day
            break
        except (OSError, RuntimeError, ValueError, KeyError, TypeError, AttributeError) as exc:
            # The network or a crowded model: nothing is known about the notice, so the next run asks again.
            report["why"][item["id"]] = f"{type(exc).__name__}: {exc}"[:160].replace(key or "\0", "***")
            failed[item["id"]] = failed.get(item["id"], 0) + 1
            # A site that did not open has cost no quota.
            state["read"] += 1 if asked else 0
            _save(folder / "state.json", state)
            continue
        if isinstance(result, str):
            before = state["tried"].get(item["id"], {})
            state["tried"][item["id"]] = {"day": quota_day, "times": before.get("times", 0) + 1, "why": result}
            report["why"][item["id"]] = result
            state["read"] += 0 if result == "no notice on the page" else 1
        else:
            facts, pages = result
            save_pages(folder / item["id"], facts, pages)
            state["tried"].pop(item["id"], None)
            state["read"] += 1
            report["new"].append(item["id"])
        _save(folder / "state.json", state)
    _save(folder / "state.json", state)
    mark(out)
    report["with_notice"] = sum(1 for i in _load(out / "circulars.json").get("items", []) if i.get("notice"))
    return report
