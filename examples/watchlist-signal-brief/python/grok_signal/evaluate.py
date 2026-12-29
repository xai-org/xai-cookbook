"""Brief quality evaluation (v0.6).

LLM output drifts. This module scores every brief against the contract
the prompt promises — required sections, a parseable signals table,
citation coverage, source diversity (X vs web) and the disclaimer — so
prompt or model changes can be regression-tested instead of eyeballed.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from urllib.parse import urlparse

from .scoring import extract_signals

REQUIRED_SECTIONS = ["TL;DR", "Signals", "What changed",
                     "Risks", "Watch next"]


@dataclass
class QualityReport:
    score: int                      # 0..100
    checks: dict[str, bool] = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)

    @property
    def grade(self) -> str:
        return ("A" if self.score >= 90 else "B" if self.score >= 75
                else "C" if self.score >= 60 else "D")


def evaluate_brief(text: str, citations: list[dict]) -> QualityReport:
    checks: dict[str, bool] = {}
    notes: list[str] = []

    for section in REQUIRED_SECTIONS:
        checks[f"section:{section}"] = section.lower() in text.lower()
    signals = extract_signals(text)
    checks["signals_table"] = len(signals) >= 3
    if len(signals) < 3:
        notes.append(f"only {len(signals)} parseable signals (want >= 3)")

    checks["citations>=3"] = len(citations) >= 3
    hosts = {urlparse(c["url"]).netloc for c in citations if c.get("url")}
    checks["has_x_source"] = any(h in ("x.com", "twitter.com") for h in hosts)
    checks["has_web_source"] = any(
        h not in ("x.com", "twitter.com") for h in hosts)
    if not checks["has_x_source"]:
        notes.append("no X citation — x_search may not have fired")
    if not checks["has_web_source"]:
        notes.append("no web citation — facts are unverified against outlets")

    lowered = text.lower()
    checks["disclaimer"] = ("not financial advice" in lowered
                            or "不构成投资建议" in text or "非投资建议" in text)
    checks["no_placeholder"] = "lorem" not in lowered and "todo" not in lowered

    passed = sum(checks.values())
    score = round(100 * passed / len(checks)) if checks else 0
    return QualityReport(score=score, checks=checks, notes=notes)


def render_quality(report: QualityReport) -> str:
    lines = ["", "## Quality check",
             f"- Score: **{report.score}/100 ({report.grade})**"]
    for name, ok in report.checks.items():
        lines.append(f"- {'✓' if ok else '✗'} {name}")
    for note in report.notes:
        lines.append(f"- Note: {note}")
    return "\n".join(lines) + "\n"
