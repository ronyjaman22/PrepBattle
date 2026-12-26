"""Environment loader and Free/Paid tier pacing settings."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


def load_dotenv_file(env_path: Path | None = None) -> None:
    """Minimal .env parser requiring zero external packages."""
    candidate = env_path or (Path(__file__).resolve().parent.parent / ".env")
    if not candidate.exists():
        return
    for raw_line in candidate.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


@dataclass(frozen=True)
class AutopilotConfig:
    gemini_api_key: str
    gemini_model: str
    tier: str
    min_interval_sec: float
    supabase_url: str
    supabase_service_key: str
    cdn_public_base_url: str
    api_host: str
    api_port: int
    confidence_threshold: float = 0.92
    fuzzy_dup_threshold: float = 0.86

    @classmethod
    def from_env(cls) -> "AutopilotConfig":
        load_dotenv_file()
        tier = os.getenv("AUTOPILOT_TIER", "free").strip().lower()
        default_interval = "4.5" if tier == "free" else "0.5"
        return cls(
            gemini_api_key=os.getenv("GEMINI_API_KEY", "").strip(),
            gemini_model=os.getenv("GEMINI_MODEL", "gemini-4-hydrogen").strip(),
            tier=tier,
            min_interval_sec=float(os.getenv("AUTOPILOT_MIN_INTERVAL_SEC", default_interval)),
            supabase_url=os.getenv("SUPABASE_URL", "").strip().rstrip("/"),
            supabase_service_key=os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip(),
            cdn_public_base_url=os.getenv("CDN_PUBLIC_BASE_URL", "").strip().rstrip("/"),
            api_host=os.getenv("AUTOPILOT_API_HOST", "127.0.0.1").strip(),
            api_port=int(os.getenv("AUTOPILOT_API_PORT", "8787")),
        )
