"""Gemini REST client (stdlib urllib only) + Free-Tier RPM Pacer + Mock client."""

from __future__ import annotations

import base64
import json
import mimetypes
import random
import re
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from .config import AutopilotConfig
from .schemas import Explanation360, GeneratedMCQ

_SYSTEM_GENERATOR_PROMPT = """আপনি বাংলাদেশের সেরা পরীক্ষাপ্রস্তুতি (SSC, HSC, Medical, BUET, DU, BCS, Bank, Primary, NTRCA) বিশেষজ্ঞ।
আপনার কাজ হলো নিখুঁত, প্রমাণভিত্তিক ও স্ট্যান্ডার্ড MCQ তৈরি করা।
প্রতিটি প্রশ্নের জন্য অবশ্যই নিচের JSON schema মানবেন:
{
  "questions": [
    {
      "stem_bn": "প্রশ্নের মূল বাক্য (গণিত/বিজ্ঞানের সূত্র $...$ LaTeX এ লিখবেন)",
      "options": ["অপশন ক", "অপশন খ", "অপশন গ", "অপশন ঘ"],
      "correct_index": 0,
      "explanation_360": {
        "core_bn": "সঠিক উত্তরের সুস্পষ্ট বাংলা ব্যাখ্যা",
        "option_notes": [
          "ক) কেন সঠিক বা ভুল এবং সংশ্লিষ্ট তথ্য",
          "খ) কেন সঠিক বা ভুল এবং সংশ্লিষ্ট তথ্য",
          "গ) কেন সঠিক বা ভুল এবং সংশ্লিষ্ট তথ্য",
          "ঘ) কেন সঠিক বা ভুল এবং সংশ্লিষ্ট তথ্য"
        ],
        "mnemonic_bn": "মনে রাখার শর্টকাট ছন্দ বা সূত্র",
        "source_ref": "যেমন: NCTB / বাংলাদেশ সংবিধান / বাংলাপিডিয়া"
      },
      "difficulty": "easy | medium | hard",
      "past_exam_tags": ["BCS Preli"],
      "has_latex": false,
      "math_check_expr": null
    }
  ]
}
গণিত হলে অবশ্যই `math_check_expr` ফিল্ডে Python গাণিতিক এক্সপ্রেশন (যেমন `(120 * 1.15) - 100`) দেবেন যাতে স্বয়ংক্রিয়ভাবে হিসাব যাচাই করা যায়।"""

_BLIND_SOLVER_PROMPT = """আপনি একজন নিরপেক্ষ ফ্যাক্ট-চেকার ও এক্সামিনার।
নিচের প্রশ্ন ও ৪টি অপশন নিজে সমাধান করুন (কোনো ইঙ্গিত দেওয়া হয়নি)।
শুধুমাত্র JSON রিটার্ন করুন:
{"chosen_index": 0, "confidence": 0.98, "reason": "সংক্ষিপ্ত যুক্তি"}"""


_BLIND_BATCH_PROMPT = """আপনি একজন নিরপেক্ষ ফ্যাক্ট-চেকার ও এক্সামিনার।
নিচের প্রতিটি প্রশ্ন আলাদাভাবে নিজে সমাধান করুন (কোনো ইঙ্গিত দেওয়া হয়নি)। options-এর ক্রম 0 থেকে 3।
কোনো প্রশ্নে সঠিক উত্তর না থাকলে, একাধিক উত্তর সঠিক হলে বা প্রশ্নের তথ্য ভুল হলে confidence 0.5-এর নিচে দিন এবং reason-এ কারণ লিখুন।
শুধুমাত্র JSON রিটার্ন করুন:
{"answers": [{"id": 0, "chosen_index": 0, "confidence": 0.98, "reason": "সংক্ষিপ্ত যুক্তি"}]}"""


# Text that ties an option to its place, such as "all of the above" or "option ক".
_PLACE_BOUND = re.compile("উপরের|সবগুলো|সব কয়টি|কোনোটি|কোনটিই|(?:অপশন|বিকল্প)\\s*[কখগঘ]|above|both", re.I)


def shuffle_options(mcq: GeneratedMCQ) -> None:
    """Moves the answer to a random place: left alone, the model keeps putting it first."""
    notes = mcq.explanation_360.option_notes
    if len(mcq.options) != 4 or len(notes) != 4 or not 0 <= mcq.correct_index <= 3:
        return
    if _PLACE_BOUND.search(" ".join([*mcq.options, *notes, mcq.explanation_360.core_bn])):
        return
    order = random.sample(range(4), 4)
    mcq.options = [mcq.options[i] for i in order]
    mcq.explanation_360.option_notes = [
        re.sub(r"^\s*[কখগঘ]\)", f"{letter})", notes[i]) for letter, i in zip("কখগঘ", order)
    ]
    mcq.correct_index = order.index(mcq.correct_index)


# Asked in this order when the configured model is too busy. The "lite" models
# are left out: they are quick, but weaker on facts.
DAY_SPENT = "the free requests of the day are used up"
_FALLBACK_MODELS = ("gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.8-flash")


class GeminiAutopilotClient:
    """Calls Gemini REST API with fallback models and Free-Tier pacing."""

    # The model that answered last, shared so the server does not wait on a busy one again.
    _model: str | None = None

    def __init__(self, config: AutopilotConfig) -> None:
        self.config = config
        self._last_call_ts = 0.0
        self._spent: set[str] = set()  # models whose free requests of the day are used up
        self._solved: dict[str, tuple[int, float, str]] = {}

    def _pace(self) -> None:
        elapsed = time.monotonic() - self._last_call_ts
        wait = self.config.min_interval_sec - elapsed
        if wait > 0:
            time.sleep(wait)

    def _call_json(self, parts: list[dict[str, Any]], system_instruction: str, timeout: int = 90) -> dict[str, Any]:
        if not self.config.gemini_api_key:
            raise RuntimeError("GEMINI_API_KEY is missing. Set it in E:\\PrepBattle\\.env or use --dry-run.")

        payload = {
            "systemInstruction": {"parts": [{"text": system_instruction}]},
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": {
                "responseMimeType": "application/json",
            },
        }
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")

        # A crowded model answers 503 or not at all, so the next one is asked instead.
        models = list(dict.fromkeys([self._model or self.config.gemini_model, self.config.gemini_model, *_FALLBACK_MODELS]))
        started = time.monotonic()
        problem = ""
        for model in models * 2:
            if model in self._spent:
                continue
            if time.monotonic() - started > timeout * 2.5:
                break
            self._pace()
            req = urllib.request.Request(
                f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
                data=body,
                headers={"Content-Type": "application/json", "x-goog-api-key": self.config.gemini_api_key},
                method="POST",
            )
            try:
                self._last_call_ts = time.monotonic()
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    raw = json.loads(resp.read().decode("utf-8"))
                answer = raw["candidates"][0]["content"]["parts"]
                text = "".join(p.get("text", "") for p in answer if not p.get("thought"))
                result = json.loads(text)
                GeminiAutopilotClient._model = model
                return result
            except urllib.error.HTTPError as exc:
                problem = f"HTTP {exc.code}: {exc.read().decode('utf-8', errors='ignore')[:2000]}"
                if exc.code == 429 and "PerDay" in problem:
                    self._spent.add(model)
                if exc.code not in (404, 429, 500, 503, 504):
                    raise RuntimeError(f"Gemini API {problem}") from exc
            except (TimeoutError, urllib.error.URLError) as exc:
                problem = f"no answer: {exc}"
            except (KeyError, IndexError, json.JSONDecodeError):
                problem = "the reply was empty or cut short"
        if self._spent.issuperset(models):
            raise RuntimeError(f"Gemini API: {DAY_SPENT}")
        raise RuntimeError(f"Gemini API failed on every model, last {problem[:400]}")

    def ask(self, instruction: str, text: str) -> dict[str, Any]:
        """One long question with a JSON answer, used by the daily paper."""
        return self._call_json([{"text": text}], instruction, timeout=240)

    @staticmethod
    def _parse_mcqs(data: dict[str, Any], default_topic_ids: list[str]) -> list[GeneratedMCQ]:
        results: list[GeneratedMCQ] = []
        for item in data.get("questions", []):
            exp_raw = item.get("explanation_360", {})
            exp = Explanation360(
                core_bn=str(exp_raw.get("core_bn", "")).strip(),
                option_notes=[str(n).strip() for n in exp_raw.get("option_notes", [])],
                mnemonic_bn=str(exp_raw.get("mnemonic_bn", "")).strip(),
                source_ref=str(exp_raw.get("source_ref", "")).strip(),
            )
            results.append(
                GeneratedMCQ(
                    stem_bn=str(item.get("stem_bn", "")).strip(),
                    options=[str(o).strip() for o in item.get("options", [])],
                    correct_index=int(item.get("correct_index", -1)),
                    explanation_360=exp,
                    difficulty=str(item.get("difficulty", "medium")).strip().lower(),
                    topic_node_ids=list(default_topic_ids),
                    past_exam_tags=[str(t).strip() for t in item.get("past_exam_tags", [])],
                    has_latex=bool(item.get("has_latex", False)),
                    math_check_expr=item.get("math_check_expr"),
                )
            )
        return results

    def generate_mcqs(
        self,
        command_text: str,
        topic_node_ids: list[str],
        count: int,
        difficulty: str,
        reference_text: str | None = None,
    ) -> list[GeneratedMCQ]:
        prompt = (
            f"নির্দেশনা: {command_text}\n"
            f"মোট প্রশ্ন সংখ্যা: {count}\n"
            f"কঠিন্য: {difficulty}\n"
            "সম্ভাব্য সব প্রশ্নে বাকি ৩টি অপশনেরও তথ্যসমৃদ্ধ নোট দিন এবং ডুপ্লিকেট বা অস্পষ্ট প্রশ্ন এড়িয়ে চলুন।\n"
            "শুধু সুপ্রতিষ্ঠিত তথ্য নিন; যে তথ্য নিয়ে সূত্রভেদে মতভেদ আছে তা বাদ দিন। "
            "প্রশ্নটি কোনো নির্দিষ্ট পরীক্ষায় এসেছিল, এমন দাবি কোথাও করবেন না।\n"
        )
        if reference_text:
            prompt += f"\nশুধুমাত্র নিচের নির্ভরযোগ্য সোর্স তথ্যের ভিত্তিতে প্রশ্ন তৈরি করুন:\n{reference_text}\n"
        data = self._call_json([{"text": prompt}], _SYSTEM_GENERATOR_PROMPT)
        mcqs = self._parse_mcqs(data, topic_node_ids)
        for mcq in mcqs:
            mcq.past_exam_tags = []  # newly written, so it has been in no exam
            shuffle_options(mcq)
        return mcqs

    def extract_mcqs_from_file(self, file_path: Path, default_topic_ids: list[str]) -> list[GeneratedMCQ]:
        mime, _ = mimetypes.guess_type(str(file_path))
        if not mime:
            mime = "application/pdf" if file_path.suffix.lower() == ".pdf" else "image/jpeg"
        encoded = base64.b64encode(file_path.read_bytes()).decode("ascii")
        parts: list[dict[str, Any]] = [
            {
                "inlineData": {
                    "mimeType": mime,
                    "data": encoded,
                }
            },
            {
                "text": (
                    "এই প্রশ্নপত্র বা বইয়ের পৃষ্ঠা থেকে প্রতিটি MCQ নিখুঁতভাবে বের করুন, "
                    "গণিত/বিজ্ঞানের সূত্র LaTeX ($...$)-এ লিখুন, সঠিক উত্তর নির্ণয় করুন এবং "
                    "৩৬০° ব্যাখ্যাসহ JSON ফরম্যাটে রিটার্ন করুন।"
                )
            },
        ]
        data = self._call_json(parts, _SYSTEM_GENERATOR_PROMPT)
        return self._parse_mcqs(data, default_topic_ids)

    def solve_blind_batch(self, mcqs: list[GeneratedMCQ]) -> None:
        """Solves many questions in one call. solve_blind() then answers from here,
        and asks again on its own for any question the reply left out."""
        listed = [{"id": i, "question": m.stem_bn, "options": m.options} for i, m in enumerate(mcqs)]
        data = self._call_json([{"text": json.dumps(listed, ensure_ascii=False)}], _BLIND_BATCH_PROMPT)
        for a in data.get("answers", []):
            try:
                mcq = mcqs[int(a["id"])]
                self._solved[self._solve_key(mcq.stem_bn, mcq.options)] = (
                    int(a["chosen_index"]), float(a["confidence"]), str(a.get("reason", "")),
                )
            except (KeyError, IndexError, TypeError, ValueError):
                continue

    @staticmethod
    def _solve_key(stem_bn: str, options: list[str]) -> str:
        return json.dumps([stem_bn, options], ensure_ascii=False)

    def solve_blind(self, stem_bn: str, options: list[str]) -> tuple[int, float, str]:
        known = self._solved.pop(self._solve_key(stem_bn, options), None)
        if known:
            return known
        formatted_opts = "\n".join(f"{i}. {opt}" for i, opt in enumerate(options))
        prompt = f"প্রশ্ন: {stem_bn}\nঅপশনসমূহ:\n{formatted_opts}\n"
        data = self._call_json([{"text": prompt}], _BLIND_SOLVER_PROMPT)
        return (
            int(data.get("chosen_index", -1)),
            float(data.get("confidence", 0.0)),
            str(data.get("reason", "")),
        )


class MockLLMClient:
    """Deterministic offline LLM client for --dry-run and unit tests."""

    def __init__(self, override_blind_index: int | None = None, blind_confidence: float = 0.98) -> None:
        self.override_blind_index = override_blind_index
        self.blind_confidence = blind_confidence

    def generate_mcqs(
        self,
        command_text: str,
        topic_node_ids: list[str],
        count: int,
        difficulty: str,
        reference_text: str | None = None,
    ) -> list[GeneratedMCQ]:
        bank = [
            GeneratedMCQ(
                stem_bn="বাংলাদেশের সংবিধানের কত নম্বর অনুচ্ছেদে 'চলাফেরার স্বাধীনতা' নিশ্চিত করা হয়েছে?",
                options=["৩৬ নম্বর অনুচ্ছেদ", "৩৭ নম্বর অনুচ্ছেদ", "৩৮ নম্বর অনুচ্ছেদ", "৩৯ নম্বর অনুচ্ছেদ"],
                correct_index=0,
                explanation_360=Explanation360(
                    core_bn="গণপ্রজাতন্ত্রী বাংলাদেশের সংবিধানের ৩৬ নম্বর অনুচ্ছেদে প্রত্যেক নাগরিকের চলাফেরার স্বাধীনতার অধিকার নিশ্চিত করা হয়েছে।",
                    option_notes=[
                        "ক) ৩৬ নম্বর অনুচ্ছেদ: চলাফেরার স্বাধীনতা (সঠিক)।",
                        "খ) ৩৭ নম্বর অনুচ্ছেদ: সমাবেশের স্বাধীনতা।",
                        "গ) ৩৮ নম্বর অনুচ্ছেদ: সংগঠনের স্বাধীনতা।",
                        "ঘ) ৩৯ নম্বর অনুচ্ছেদ: চিন্তা, বিবেক ও বাক-স্বাধীনতা।",
                    ],
                    mnemonic_bn="৩৬-এ চলা, ৩৭-এ সমাবেশ, ৩৮-এ সংগঠন, ৩৯-এ বাক-স্বাধীনতা।",
                    source_ref="বাংলাদেশ সংবিধান (ভাগ ৩: মৌলিক অধিকার)",
                ),
                difficulty=difficulty,
                topic_node_ids=list(topic_node_ids),
                past_exam_tags=["BCS Preli", "Primary", "DU B-Unit"],
                has_latex=False,
            ),
            GeneratedMCQ(
                stem_bn="কোনো পণ্যের ক্রয়মূল্য $100$ টাকা এবং ধার্যমূল্য $120$ টাকা। $15\\%$ লাভ করতে হলে পণ্যটি কত টাকায় বিক্রি করতে হবে?",
                options=["$115$ টাকা", "$138$ টাকা", "$125$ টাকা", "$140$ টাকা"],
                correct_index=1,
                explanation_360=Explanation360(
                    core_bn="ধার্যমূল্য $120$ টাকার ওপর $15\\%$ লাভ যুক্ত করলে বিক্রয়মূল্য হয় $120 \\times 1.15 = 138$ টাকা।",
                    option_notes=[
                        "ক) ১১৫ টাকা হলো ১০০ টাকার ওপর ১৫% লাভ।",
                        "খ) ১৩৮ টাকা হলো সঠিক মান (সঠিক)।",
                        "গ) ১২৫ টাকা ভুল হিসাব।",
                        "ঘ) ১৪০ টাকা ভুল হিসাব।",
                    ],
                    mnemonic_bn="বিক্রয়মূল্য = ভিত্তি × (১ + লাভ/১০০)।",
                    source_ref="NCTB সাধারণ গণিত (শতকরা ও লাভ-ক্ষতি)",
                ),
                difficulty=difficulty,
                topic_node_ids=list(topic_node_ids),
                past_exam_tags=["Bank Math", "BCS Math", "SSC"],
                has_latex=True,
                math_check_expr="120 * 1.15",
            ),
            GeneratedMCQ(
                stem_bn="ঐতিহাসিক ৭ই মার্চের ভাষণকে ইউনেস্কো কত সালে 'বিশ্ব প্রামাণ্য ঐতিহ্য' হিসেবে স্বীকৃতি দেয়?",
                options=["২০১৫ সালে", "২০১৬ সালে", "২০১৭ সালে", "২০১৮ সালে"],
                correct_index=2,
                explanation_360=Explanation360(
                    core_bn="২০১৭ সালের ৩০ অক্টোবর ইউনেস্কো ৭ই মার্চের ঐতিহাসিক ভাষণকে 'Memory of the World Register'-এ অন্তর্ভুক্ত করে।",
                    option_notes=[
                        "ক) ২০১৫ সালে নয়।",
                        "খ) ২০১৬ সালে নয়।",
                        "গ) ২০১৭ সালের ৩০ অক্টোবর ইউনেস্কো স্বীকৃতি দেয় (সঠিক)।",
                        "ঘ) ২০১৮ সালে নয়।",
                    ],
                    mnemonic_bn="৩০ অক্টোবর ২০১৭ — ৭ই মার্চের বিশ্ব স্বীকৃতি।",
                    source_ref="UNESCO Memory of the World / বিসিএস বাংলাদেশ বিষয়াবলি",
                ),
                difficulty=difficulty,
                topic_node_ids=list(topic_node_ids),
                past_exam_tags=["BCS Preli", "Primary", "HSC"],
                has_latex=False,
            ),
        ]
        # Repeat/slice safely for requested count
        selected: list[GeneratedMCQ] = []
        for idx in range(max(1, count)):
            base = bank[idx % len(bank)]
            suffix = "" if idx < len(bank) else f" (সেট #{idx + 1})"
            selected.append(
                GeneratedMCQ(
                    stem_bn=base.stem_bn + suffix,
                    options=list(base.options),
                    correct_index=base.correct_index,
                    explanation_360=base.explanation_360,
                    difficulty=base.difficulty,
                    topic_node_ids=list(base.topic_node_ids),
                    past_exam_tags=list(base.past_exam_tags),
                    has_latex=base.has_latex,
                    math_check_expr=base.math_check_expr,
                )
            )
        return selected

    def solve_blind(self, stem_bn: str, options: list[str]) -> tuple[int, float, str]:
        if self.override_blind_index is not None:
            return self.override_blind_index, self.blind_confidence, "mock_override"
        # Deterministic lookup by known Bengali cues
        if "৩৬ নম্বর অনুচ্ছেদ" in options[0]:
            return 0, self.blind_confidence, "constitution_art_36"
        if "138" in options[1]:
            return 1, self.blind_confidence, "120*1.15=138"
        if "২০১৭ সালে" in options[2]:
            return 2, self.blind_confidence, "unesco_2017"
        return 0, self.blind_confidence, "mock_default"
