"""Run history + diffing (v0.3).

Each run is appended as one JSON line. Diffing against the previous run
answers the question a daily brief actually exists for: *what changed
since yesterday* — new signals, dropped signals, direction flips and
score movement.
"""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from .scoring import Signal, brief_score, extract_signals


@dataclass
class RunRecord:
    timestamp: str
    topics: list[str]
    model: str
    score: float | None
    signals: list[dict] = field(default_factory=list)
    citation_count: int = 0

    @classmethod
    def from_brief(cls, brief, topics: list[str]) -> "RunRecord":
        signals = extract_signals(brief.text)
        return cls(
            timestamp=datetime.now(timezone.utc).isoformat(timespec="seconds"),
            topics=topics, model=brief.model, score=brief_score(signals),
            signals=[asdict(s) for s in signals],
            citation_count=len(brief.citations),
        )


def append_run(path: str | Path, record: RunRecord) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(asdict(record), ensure_ascii=False) + "\n")


def load_runs(path: str | Path) -> list[RunRecord]:
    path = Path(path)
    if not path.exists():
        return []
    runs = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            runs.append(RunRecord(**json.loads(line)))
    return runs


def diff_runs(previous: RunRecord | None, current: RunRecord) -> str:
    if previous is None:
        return "## Since last run\n\nNo previous run on record; this is the baseline.\n"
    prev = {s["name"]: s for s in previous.signals}
    cur = {s["name"]: s for s in current.signals}
    lines = ["## Since last run", ""]
    if previous.score is not None and current.score is not None:
        delta = round(current.score - previous.score, 1)
        arrow = "▲" if delta > 0 else "▼" if delta < 0 else "■"
        lines.append(f"- Score {previous.score} → {current.score} ({arrow} {abs(delta)})")
    for name in sorted(cur.keys() - prev.keys()):
        lines.append(f"- New signal: **{name}** ({cur[name]['direction']})")
    for name in sorted(prev.keys() - cur.keys()):
        lines.append(f"- Dropped signal: **{name}** (was {prev[name]['direction']})")
    for name in sorted(cur.keys() & prev.keys()):
        if cur[name]["direction"] != prev[name]["direction"]:
            lines.append(
                f"- Flip: **{name}** {prev[name]['direction']} → {cur[name]['direction']}")
    if len(lines) == 2:
        lines.append("- No signal changes.")
    return "\n".join(lines) + "\n"
