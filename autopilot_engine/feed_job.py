"""The work GitHub does every hour: circulars, admission dates and the paper.

Standard library only, and nothing here touches questions or the database.
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .admissions import update_admissions
from .config import AutopilotConfig
from .daily_paper import make_edition
from .feeds import BD_TIME, update_circulars
from .gemini_client import GeminiAutopilotClient
from .notices import mark, update_notices
from .offices import update_offices
from .others import update_missing
from .uploads import remember_edits, update_uploads


PATIENCE = 90 * 60  # seconds in which a run may begin another round; the workflow stops it at 150 minutes
MAX_TRIES = 5  # papers written in vain in one day; each costs a share of the Gemini quota


def _tell(report: dict[str, Any]) -> None:
    print(json.dumps(report, ensure_ascii=False, indent=2))


def _key_state(config: AutopilotConfig) -> str:
    """Whether Gemini accepts the key. Looks the model up, which costs no quota."""
    req = urllib.request.Request(
        f"https://generativelanguage.googleapis.com/v1beta/models/{config.gemini_model}",
        headers={"x-goog-api-key": config.gemini_api_key},
    )
    try:
        with urllib.request.urlopen(req, timeout=20):
            return "accepted"
    except urllib.error.HTTPError as exc:
        return f"refused with HTTP {exc.code}"
    except OSError:
        return "Gemini did not answer"


def update_feed(out: Path) -> int:
    report = update_circulars(out) | update_admissions(out)
    remember_edits(out)
    mark(out)
    _tell(report)
    # Published too, so a site that stopped answering can be seen from outside.
    report["ran_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if "circulars" in report else 1


def daily_paper(out: Path, force: bool = False) -> int:
    config = AutopilotConfig.from_env()
    ask = GeminiAutopilotClient(config).ask if config.gemini_api_key else None
    path = out / "report.json"
    whole = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    today = datetime.now(BD_TIME).date().isoformat()
    note = out / "tries.json"
    tries = json.loads(note.read_text(encoding="utf-8")).get(today, 0) if note.exists() else 0
    if tries >= MAX_TRIES and not force:
        report = {"ok": True, "date": today, "skipped": f"given up for today after {tries} tries"}
    else:
        try:
            report = make_edition(out, ask, force=force, patience=PATIENCE)
        except (RuntimeError, ValueError, OSError) as exc:
            report = {"ok": False, "error": str(exc)}
            if "Gemini API" not in str(exc):  # a busy or refused request costs nothing
                note.write_text(json.dumps({today: tries + 1}), encoding="utf-8")
    _tell(report)
    # Joins the report of update_feed. That file is public, so the key is kept out.
    public = {k: report[k] for k in ("ok", "date", "skipped", "error") if k in report}
    if config.gemini_api_key:
        public["key"] = _key_state(config)
        if "error" in public:
            public["error"] = public["error"].replace(config.gemini_api_key, "***")[:4000]
    if "file" in report:
        # Kept until the next paper: how many reports each newspaper gave, and which feeds did not answer.
        made = {k: report[k] for k in ("date", "bn", "en", "papers", "errors") if k in report}
        made["cut"] = len(report.get("cut", []))
        (out / "paper_report.json").write_text(json.dumps(made, ensure_ascii=False, indent=2), encoding="utf-8")
    path.write_text(json.dumps(whole | {"paper": public}, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if report["ok"] else 1


def notices(out: Path) -> int:
    """Pictures and checked facts of the official notices, a few a day, and jobs only the offices' own sites tell of."""
    key = AutopilotConfig.from_env().gemini_api_key
    if not key:
        return 0
    # First, for the owner is waiting for it.
    try:
        uploads = update_uploads(out, key)
    except Exception as exc:
        uploads = {"error": f"{type(exc).__name__}: {exc}"[:300].replace(key, "***")}
    report = update_notices(out, key) | {"uploads": uploads}
    try:
        report["others"] = update_missing(out)
    except Exception as exc:  # the owner's list, and where to look for official files
        report["others"] = {"error": f"{type(exc).__name__}: {exc}"[:300]}
    try:
        report["offices"] = update_offices(out, key)
    except Exception as exc:  # the government list and its notices are published all the same
        report["offices"] = {"error": f"{type(exc).__name__}: {exc}"[:300].replace(key, "***")}
    _tell(report)
    path = out / "report.json"
    whole = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    path.write_text(json.dumps(whole | {"notices": report}, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("job", choices=["update-feed", "daily-paper", "notices"])
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    return {"update-feed": update_feed, "daily-paper": daily_paper, "notices": notices}[args.job](args.out)


if __name__ == "__main__":
    raise SystemExit(main())
