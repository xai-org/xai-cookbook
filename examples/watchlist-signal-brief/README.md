---
title: Watchlist to Signal Brief
seo_title: "Market Signal Brief: Watchlist Research with the Grok API"
description: Turn a TOML watchlist into a cited signal brief with X Search and Web Search, then diff each run against the last to see what actually changed.
type: app
level: intermediate
languages: [python]
capabilities: [x-data, web-search]
models: [grok-4.7]
env: [XAI_API_KEY]
icon: line-chart
authors: [Clark]
date: 2026-12-29
---

# Watchlist to Signal Brief

This app turns a watchlist of topics into a fixed-format signal brief with the Grok API. One Responses API call runs X Search and Web Search server-side, and the brief separates confirmed facts from sentiment on 𝕏, with citations for both. It is a pattern for any recurring research job where the format must stay stable and every run must be comparable to the last: a market watchlist, a competitor tracker, a policy monitor.

Unlike a one-off summary, each run is scored, stored, and diffed. You see the score move, which signals are new or dropped, and which ones flipped direction since the previous run. A quality check grades the brief against its own format contract before you trust it.

## What you'll learn

- Run X Search and Web Search in one Responses API call, with native filters: `allowed_x_handles`, `excluded_x_handles`, `allowed_domains`, `excluded_domains`, and a `from_date`/`to_date` window
- Pin the output to a format contract (TL;DR, signals table, what changed, risks, watch next, sources) so runs stay comparable
- Score each signal's direction from -100 to +100 and average them into a brief score
- Store runs as JSONL and diff against the previous run: score movement, new and dropped signals, direction flips
- Grade a brief against its contract (sections present, citations attached, counter-signals included) and estimate the run's API cost from reported usage
- Retry with backoff on 429/5xx, cache responses on disk with a TTL, and render a self-contained HTML report with a score-history sparkline

## Run it

You need Python 3.10+ and a SpaceXSI API key from the [SpaceXSI Console](https://console.x.ai). There are no third-party dependencies; the code is standard library only.

```bash
cd examples/watchlist-signal-brief/python
export XAI_API_KEY="your-key"

# Offline demo with sample data, no key needed
python -m grok_signal --topic BTC --topic ETH --demo

# Live run from the example watchlist, with history, diff, quality check, HTML report
python -m grok_signal --config watchlist.toml --store history.jsonl \
  --quality --html brief.html --out brief.md
```

The watchlist is plain TOML (`watchlist.toml`): topics, look-back hours, the X handles and domains to trust, and the ones to exclude. `sample-brief.md` shows the output format.

## How it works

`grok_signal/client.py` builds one request to `https://api.grok.com/v1/responses` with `{"type": "x_search"}` and `{"type": "web_search"}` tools, wiring the watchlist's source policy into the tools' native filters and the look-back window into `from_date`/`to_date`. The system prompt fixes the brief's sections and requires every claim to carry a citation, with facts and sentiment labelled separately.

`grok_signal/scoring.py` extracts the signals table and maps direction words (English and Chinese) to scores. `grok_signal/store.py` appends each run to a JSONL history and diffs it against the previous one. `grok_signal/evaluate.py` checks the brief against the format contract and returns a 0-100 quality grade. `grok_signal/report.py` renders the HTML report with an inline SVG sparkline of the score history; no JavaScript, no external assets.

The client retries transient failures with backoff, can cache responses on disk (`--cache-dir`), and estimates each run's cost from the usage the API reports, so a scheduled watchlist stays predictable.
