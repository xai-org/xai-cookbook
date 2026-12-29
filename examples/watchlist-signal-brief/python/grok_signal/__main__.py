"""CLI for Grok Signal Desk.

Examples:
  python -m grok_signal --topic BTC --topic ETH --demo
  python -m grok_signal --config examples/watchlist.toml --store history.jsonl
  python -m grok_signal --topic BTC --html brief.html --quality
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone

from .client import GrokError, fetch_brief
from .config import load_watchlist
from .demo import demo_brief
from .evaluate import evaluate_brief, render_quality
from .report import render_html
from .scoring import brief_score, extract_signals, score_label
from .store import RunRecord, append_run, diff_runs, load_runs


def render(brief, topics: list[str]) -> str:
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    signals = extract_signals(brief.text)
    score = brief_score(signals)
    score_line = (f" · signal score {score} ({score_label(score)})"
                  if score is not None else "")
    lines = [
        f"# Grok Signal Desk — {', '.join(topics)}",
        f"_Generated {stamp} · model: {brief.model}{score_line}_",
        "",
        brief.text,
    ]
    if brief.citations:
        lines += ["", "## Sources"]
        for cite in brief.citations:
            title = cite.get("title") or cite["url"]
            lines.append(f"- [{title}]({cite['url']})")
    cost = brief.estimated_cost_usd()
    if cost is not None:
        lines += ["", f"_Estimated API cost: ${cost:.4f}_"]
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="grok-signal",
        description="Cited market-signal briefs from X + web search via Grok.")
    parser.add_argument("--topic", action="append", default=[],
                        help="Topic to cover; repeat for multiple topics.")
    parser.add_argument("--config", default=None,
                        help="Watchlist TOML (topics, handles, domains).")
    parser.add_argument("--handle", action="append", default=[],
                        help="Restrict x_search to this X handle (max 10).")
    parser.add_argument("--domain", action="append", default=[],
                        help="Restrict web_search to this domain (max 5).")
    parser.add_argument("--hours", type=int, default=None,
                        help="Look-back window in hours (default 24).")
    parser.add_argument("--lang", default=None,
                        help="Brief language (default Chinese).")
    parser.add_argument("--model", default=None,
                        help="Grok model override (default grok-4.7).")
    parser.add_argument("--demo", action="store_true",
                        help="Offline sample brief; no API key needed.")
    parser.add_argument("--json", action="store_true",
                        help="Emit JSON instead of markdown.")
    parser.add_argument("--out", default=None, help="Write markdown to this file.")
    parser.add_argument("--html", default=None,
                        help="Also write a self-contained HTML report here.")
    parser.add_argument("--store", default=None,
                        help="Append this run to a JSONL history file and "
                             "diff against the previous run.")
    parser.add_argument("--quality", action="store_true",
                        help="Append a brief-quality report (sections, "
                             "citations, source diversity).")
    parser.add_argument("--cache-dir", default=None,
                        help="Cache API responses in this directory.")
    args = parser.parse_args(argv)

    topics, handles, domains = list(args.topic), list(args.handle), list(args.domain)
    exclude_handles: list[str] = []
    exclude_domains: list[str] = []
    hours, language, model = args.hours, args.lang, args.model
    if args.config:
        watchlist = load_watchlist(args.config)
        topics = topics or watchlist.topics
        handles = handles or watchlist.handles
        domains = domains or watchlist.domains
        exclude_handles = watchlist.exclude_handles
        exclude_domains = watchlist.exclude_domains
        hours = hours if hours is not None else watchlist.hours
        language = language or watchlist.language
        model = model or watchlist.model
    if not topics:
        parser.error("give at least one --topic or a --config with topics")
    hours = hours if hours is not None else 24
    language = language or "Chinese"

    try:
        brief = demo_brief() if args.demo else fetch_brief(
            topics, hours=hours, language=language, model=model,
            handles=handles or None, exclude_handles=exclude_handles or None,
            domains=domains or None, exclude_domains=exclude_domains or None,
            cache_dir=args.cache_dir)
    except (GrokError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    signals = extract_signals(brief.text)
    score = brief_score(signals)
    record = RunRecord.from_brief(brief, topics)

    markdown = render(brief, topics)
    runs = load_runs(args.store) if args.store else []
    if args.store:
        markdown += "\n" + diff_runs(runs[-1] if runs else None, record)
        append_run(args.store, record)
        runs = runs + [record]
    if args.quality:
        markdown += render_quality(evaluate_brief(brief.text, brief.citations))

    if args.html:
        with open(args.html, "w", encoding="utf-8") as fh:
            fh.write(render_html(markdown, runs=runs, score=score))
        print(f"wrote {args.html}")

    if args.json:
        output = json.dumps({
            "topics": topics, "model": brief.model, "score": score,
            "signals": [vars(s) for s in signals], "text": brief.text,
            "citations": brief.citations, "usage": brief.usage,
            "estimated_cost_usd": brief.estimated_cost_usd(),
        }, ensure_ascii=False, indent=2) + "\n"
    else:
        output = markdown

    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(output)
        print(f"wrote {args.out}")
    else:
        sys.stdout.write(output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
