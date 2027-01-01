"""Job notices the owner gives as a PDF or pictures on the admin page.

For banks and others that no site may be read for. The owner also types the
office and the last date. Three models read the pages as in offices.py, and
their last date has to be the owner's. What became of each file is told in
uploads.json, which the admin page shows.

The table is read with the public key; nothing here can write to the database.
"""

from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

from . import notices as n
from . import offices as o

# Both are meant to be public, see admin_site/js/config.js.
BASE = "https://pmpvwiyxvcmlvvrtgowq.supabase.co"
PUBLIC_KEY = "sb_publishable_2w-iZ5rA6edMbNjZIpGINg_m2AMGwU9"
FILES = f"{BASE}/storage/v1/object/public/circular-uploads/"
A_DAY = 5
TRIES = 2
_FILE = re.compile(r"[0-9a-f-]{36}\.(?:pdf|jpg)")


def _rows(query: str) -> list[dict[str, Any]]:
    req = urllib.request.Request(f"{BASE}/rest/v1/{query}", headers={"apikey": PUBLIC_KEY})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read())


def fetch_rows() -> list[dict[str, Any]]:
    return _rows("circular_uploads?select=id,org,deadline,files,created_at&order=created_at&limit=100")


def remember_edits(out: Path, rows: Callable[[str], list[dict[str, Any]]] = _rows) -> None:
    """The pages of a circular stay as long as the owner's correction on the admin page (circular_edits) shows it."""
    try:
        found = rows("circular_edits?select=id&hidden=is.false&limit=1000")
    except (OSError, ValueError):
        return  # the last answer stays; 404 until 016_circular_edits.sql has been run
    n._save(out / "notices" / "keep.json", {"ids": sorted(str(r["id"]) for r in found if isinstance(r, dict) and r.get("id"))})


def valid(row: Any) -> bool:
    return (isinstance(row, dict) and bool(re.fullmatch(r"[0-9a-f-]{36}", str(row.get("id")))) and bool(str(row.get("org") or "").strip())
            and n.day(row.get("deadline")) is not None and isinstance(row.get("files"), list) and bool(row["files"])
            and all(isinstance(f, str) and _FILE.fullmatch(f) for f in row["files"]))


def update_uploads(out: Path, key: str, minutes: float = 25, ask: n.Ask | None = None, a_day: int = A_DAY, rows: Callable[[], list[dict[str, Any]]] = fetch_rows,
                   get: Callable[[str], tuple[bytes, str]] = n.fetch, paint: Callable[[bytes], list[Any]] = n.draw) -> dict[str, Any]:
    started, now = time.monotonic(), datetime.now(timezone.utc)
    today, quota_day = now.astimezone(timezone(timedelta(hours=6))).date(), now.astimezone(n.PACIFIC).date().isoformat()
    path = out / "notices" / "uploads.json"
    state = {"items": [], "seen": {}} | n._load(path)
    try:
        given = [r for r in rows() if valid(r)]
    except urllib.error.HTTPError as exc:
        # 404 until 015_circular_uploads.sql has been run.
        return {"error": f"HTTP {exc.code}"}
    if state.get("day") != quota_day:
        state |= {"day": quota_day, "read": 0}
    ids = {r["id"] for r in given}
    # What the owner took back leaves the app too.
    state["items"] = [i for i in state["items"] if i["upload"] in ids and i["deadline"] >= today.isoformat()]
    state["seen"] = {k: v for k, v in state["seen"].items() if k in ids}
    others = [i for i in n._load(out / "circulars.json").get("items", []) if i["id"].startswith("gov_")]
    spent: set[str] = set()
    question, asked = ask or n.gemini(key, spent, o.PROMPT), 0

    def counted(model: str, pictures: list[bytes]) -> dict[str, Any]:
        nonlocal asked
        asked += 1
        return question(model, pictures)

    report: dict[str, Any] = {"given": len(given), "new": [], "why": {}}
    for row in given:
        last = state["seen"].get(row["id"], {})
        if last.get("state") in ("shown", "known", "stuck") or row["deadline"] < today.isoformat():
            continue
        if state["read"] >= a_day or time.monotonic() - started > minutes * 60:
            break
        asked = 0
        note = {"state": "waiting", "times": last.get("times", 0)}
        try:
            pages: list[Any] = []
            for name in row["files"]:
                pages += paint(get(FILES + name)[0])
            if len(pages) > n.MAX_PAGES:
                note = {"state": "stuck", "why": "too many pages"}
            else:
                result = o.ask_three(pages, counted, spent, o.judge(row["deadline"], today, re.sub(r"\s+", " ", row["org"]).strip()))
                if isinstance(result, str):
                    # A doubt gets a second try with other readings; a plain no does not.
                    times = note["times"] + 1
                    note = {"state": "stuck" if times >= TRIES or not result.endswith("not certain") else "waiting", "times": times, "why": result}
                else:
                    circular, told = result
                    circular |= {"id": "up_" + row["id"].replace("-", "")[:12], "website": "", "listed": str(row["created_at"])[:10], "upload": row["id"]}
                    if any(n.same_circular(circular, i) for i in others + state["items"]):
                        note = {"state": "known"}
                    else:
                        told["pdf"] = FILES + row["files"][0] if len(row["files"]) == 1 and row["files"][0].endswith(".pdf") else ""
                        n.save_pages(out / "notices" / circular["id"], told, pages)
                        state["items"].append(circular)
                        report["new"].append(circular["id"])
                        note = {"state": "shown", "posts": len(circular["posts"]), "vacancies": circular["vacancies"]}
        except n.QuotaSpent:
            state["read"] = a_day
            report["quota"] = "spent"
            break
        except (ValueError, n.subprocess.SubprocessError) as exc:
            # The file itself: broken, too small or too long.
            note = {"state": "stuck", "why": f"unreadable: {exc}"[:120]}
        except (OSError, RuntimeError, KeyError, TypeError, AttributeError) as exc:
            note["why"] = f"{type(exc).__name__}: {exc}"[:120].replace(key or "\0", "***")
        state["read"] += asked / 3
        state["seen"][row["id"]] = note
        if note.get("why"):
            report["why"][row["id"]] = note["why"]
        n._save(path, state)
    n._save(path, state)
    n.mark(out)
    # For the admin page.
    n._save(out / "uploads.json", {"version": 1, "updated_at": now.isoformat(timespec="seconds"), "seen": state["seen"]})
    return report
