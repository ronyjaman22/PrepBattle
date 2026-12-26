"""Data schemas and Bengali/English normalization helpers for Autopilot Engine."""

from __future__ import annotations

import hashlib
import re
from dataclasses import asdict, dataclass, field
from typing import Any

_BN_DIGITS = str.maketrans("০১২৩৪৫৬৭৮৯", "0123456789")
_PUNCT_RE = re.compile(r"[^\w\u0980-\u09FF]+", re.UNICODE)
_SPACE_RE = re.compile(r"\s+")


def normalize_text(text: str) -> str:
    """Normalize Bengali & English text for robust exact/fuzzy deduplication."""
    if not text:
        return ""
    lowered = text.strip().lower().translate(_BN_DIGITS)
    cleaned = _PUNCT_RE.sub(" ", lowered)
    return _SPACE_RE.sub(" ", cleaned).strip()


def compute_stem_hash(stem_bn: str) -> str:
    """Return deterministic SHA-256 hex digest of normalized question stem."""
    return hashlib.sha256(normalize_text(stem_bn).encode("utf-8")).hexdigest()


@dataclass
class Explanation360:
    core_bn: str
    option_notes: list[str]
    mnemonic_bn: str = ""
    source_ref: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class GeneratedMCQ:
    stem_bn: str
    options: list[str]
    correct_index: int
    explanation_360: Explanation360
    difficulty: str = "medium"
    topic_node_ids: list[str] = field(default_factory=list)
    past_exam_tags: list[str] = field(default_factory=list)
    has_latex: bool = False
    math_check_expr: str | None = None
    question_id: str | None = None

    @property
    def stem_hash(self) -> str:
        return compute_stem_hash(self.stem_bn)

    def to_public_question_dict(self, qid: str) -> dict[str, Any]:
        """STRICTLY strip correct_index and explanation_360 for cheat-proof live exams."""
        return {
            "id": qid,
            "stem_bn": self.stem_bn,
            "options": list(self.options),
            "has_latex": self.has_latex,
            "past_exam_tags": list(self.past_exam_tags),
            "difficulty": self.difficulty,
        }

    def to_solution_dict(self, qid: str) -> dict[str, Any]:
        return {
            "id": qid,
            "correct_index": self.correct_index,
            "explanation_360": self.explanation_360.to_dict(),
        }

    def to_db_row(self, status: str, confidence: float, verifier_log: dict[str, Any]) -> dict[str, Any]:
        return {
            "stem_bn": self.stem_bn,
            "stem_hash": self.stem_hash,
            "options_json": list(self.options),
            "correct_index": self.correct_index,
            "explanation_360": self.explanation_360.to_dict(),
            "difficulty": self.difficulty,
            "past_exam_tags": list(self.past_exam_tags),
            "has_latex": self.has_latex,
            "status": status,
            "ai_confidence": round(confidence, 3),
            "verifier_log": verifier_log,
        }


@dataclass
class VerificationReport:
    passed: bool
    status: str  # "published" | "needs_review"
    confidence: float
    generator_index: int
    blind_solver_index: int | None
    math_verified: bool | None
    reasons: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)
