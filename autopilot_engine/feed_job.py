"""The work GitHub does every hour: circulars, admission dates and the paper.

Standard library only, and nothing here touches questions or the database.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .admissions import update_admissions
from .config import AutopilotConfig
from .daily_paper import make_edition
from .feeds import update_circulars
from .gemini_client import GeminiAutopilotClient


def _tell(report: dict[str, Any]) -> None:
    print(json.dumps(report, ensure_ascii=False, indent=2))


def update_feed(out: Path) -> int:
    report = update_circulars(out) | update_admissions(out)
    _tell(report)
    # Published too, so a site that stopped answering can be seen from outside.
    report["ran_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    (out / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if "circulars" in report else 1


def daily_paper(out: Path, force: bool = False) -> int:
    config = AutopilotConfig.from_env()
    ask = GeminiAutopilotClient(config).ask if config.gemini_api_key else None
    try:
        report = make_edition(out, ask, force=force)
    except (RuntimeError, ValueError, OSError) as exc:
        report = {"ok": False, "error": str(exc)}
    _tell(report)
    return 0 if report["ok"] else 1


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("job", choices=["update-feed", "daily-paper"])
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    return update_feed(args.out) if args.job == "update-feed" else daily_paper(args.out)


if __name__ == "__main__":
    raise SystemExit(main())
