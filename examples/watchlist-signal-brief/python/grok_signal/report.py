"""HTML report rendering (v0.5).

A single self-contained HTML file (inline CSS + inline SVG score history)
that can be emailed, archived or screenshotted for sharing — no external
assets, no JavaScript.
"""

from __future__ import annotations

import html
import re

from .scoring import score_label
from .store import RunRecord


def _inline(text: str) -> str:
    text = html.escape(text)
    text = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", text)
    text = re.sub(r"\[([^\]]+)\]\((https?://[^)]+)\)",
                  r'<a href="\2">\1</a>', text)
    return text


def markdown_to_html(markdown: str) -> str:
    out: list[str] = []
    lines = markdown.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i].rstrip()
        if line.startswith("|") and i + 1 < len(lines) and "---" in lines[i + 1]:
            header = [c.strip() for c in line.strip().strip("|").split("|")]
            out.append("<table><thead><tr>" + "".join(
                f"<th>{_inline(c)}</th>" for c in header) + "</tr></thead><tbody>")
            i += 2
            while i < len(lines) and lines[i].strip().startswith("|"):
                cells = [c.strip() for c in lines[i].strip().strip("|").split("|")]
                out.append("<tr>" + "".join(
                    f"<td>{_inline(c)}</td>" for c in cells) + "</tr>")
                i += 1
            out.append("</tbody></table>")
            continue
        if line.startswith("### "):
            out.append(f"<h3>{_inline(line[4:])}</h3>")
        elif line.startswith("## "):
            out.append(f"<h2>{_inline(line[3:])}</h2>")
        elif line.startswith("# "):
            out.append(f"<h1>{_inline(line[2:])}</h1>")
        elif line.startswith("- "):
            out.append(f"<li>{_inline(line[2:])}</li>")
        elif line.strip():
            out.append(f"<p>{_inline(line)}</p>")
        i += 1
    return "\n".join(out)


def score_sparkline(runs: list[RunRecord], width: int = 560, height: int = 90) -> str:
    scores = [r.score for r in runs if r.score is not None]
    if len(scores) < 2:
        return ""
    lo, hi = min(scores + [-10]), max(scores + [10])
    span = (hi - lo) or 1
    points = " ".join(
        f"{x * width / (len(scores) - 1):.1f},"
        f"{height - (s - lo) / span * (height - 12) - 6:.1f}"
        for x, s in enumerate(scores))
    zero_y = height - (0 - lo) / span * (height - 12) - 6
    return (
        f'<svg viewBox="0 0 {width} {height}" width="100%" role="img" '
        f'aria-label="score history">'
        f'<line x1="0" y1="{zero_y:.1f}" x2="{width}" y2="{zero_y:.1f}" '
        f'stroke="#888" stroke-dasharray="4 4"/>'
        f'<polyline points="{points}" fill="none" stroke="#2563eb" '
        f'stroke-width="2.5"/></svg>')


def render_html(markdown: str, runs: list[RunRecord] | None = None,
                score: float | None = None) -> str:
    badge = ""
    if score is not None:
        badge = (f'<p class="badge">Signal score: <strong>{score}</strong> '
                 f'({score_label(score)})</p>')
    chart = ""
    if runs:
        svg = score_sparkline(runs)
        if svg:
            chart = f"<h2>Score history</h2>{svg}"
    return f"""<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Grok Signal Desk</title>
<style>
body{{font-family:-apple-system,'Segoe UI',sans-serif;max-width:760px;
margin:2rem auto;padding:0 1rem;line-height:1.55;color:#1a1a1a}}
table{{border-collapse:collapse;width:100%;margin:1rem 0}}
th,td{{border:1px solid #ddd;padding:.45rem .6rem;text-align:left}}
th{{background:#f4f6fb}} a{{color:#2563eb}}
.badge{{background:#eef3ff;border-radius:8px;padding:.6rem .9rem}}
@media(prefers-color-scheme:dark){{body{{background:#111;color:#eee}}
th{{background:#1d2433}} th,td{{border-color:#333}}
.badge{{background:#1d2433}}}}
</style></head><body>
{badge}
{markdown_to_html(markdown)}
{chart}
</body></html>
"""
