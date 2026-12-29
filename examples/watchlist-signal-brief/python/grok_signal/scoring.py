"""Signal extraction and scoring (v0.3).

The brief's Signals table is parsed back into structured rows so runs can
be stored, diffed and charted. Direction words (English + Chinese) map to
a -100..+100 score; the brief score is the mean of its signals.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

DIRECTION_SCORES = {
    "strongly bullish": 100, "bullish": 60, "positive": 40,
    "mixed": 0, "neutral": 0, "cautious": -25,
    "negative": -40, "bearish": -60, "strongly bearish": -100,
    "强烈看多": 100, "看多": 60, "偏多": 40, "中性": 0, "分歧": 0,
    "谨慎": -25, "偏空": -40, "看空": -60, "强烈看空": -100,
}


@dataclass
class Signal:
    name: str
    direction: str
    score: int
    evidence: str = ""
    source: str = ""


def direction_score(direction: str) -> int:
    text = direction.strip().lower()
    for key in sorted(DIRECTION_SCORES, key=len, reverse=True):
        if key in text:
            return DIRECTION_SCORES[key]
    return 0


def extract_signals(markdown: str) -> list[Signal]:
    """Parse the Signals markdown table (Signal | Direction | ...)."""
    signals: list[Signal] = []
    in_table = False
    for line in markdown.splitlines():
        stripped = line.strip()
        if not stripped.startswith("|"):
            if in_table and signals:
                break
            continue
        cells = [c.strip() for c in stripped.strip("|").split("|")]
        if len(cells) < 2:
            continue
        header = " ".join(cells).lower()
        if "signal" in header and "direction" in header:
            in_table = True
            continue
        if set(cells[0]) <= {"-", " ", ":"}:
            continue
        if in_table:
            signals.append(Signal(
                name=cells[0], direction=cells[1],
                score=direction_score(cells[1]),
                evidence=cells[2] if len(cells) > 2 else "",
                source=cells[3] if len(cells) > 3 else "",
            ))
    return signals


def brief_score(signals: list[Signal]) -> float | None:
    if not signals:
        return None
    return round(sum(s.score for s in signals) / len(signals), 1)


def score_label(score: float | None) -> str:
    if score is None:
        return "no signals"
    if score >= 40:
        return "bullish"
    if score >= 10:
        return "mildly bullish"
    if score > -10:
        return "neutral"
    if score > -40:
        return "mildly bearish"
    return "bearish"
