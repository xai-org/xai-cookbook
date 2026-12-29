"""Minimal Grok Responses API client (standard library only).

Uses the server-side ``x_search`` and ``web_search`` tools so a single call
can ground a brief in what people are posting on X *and* what reputable
outlets are reporting, with citations attached to the answer.

v0.2: native source filters (allowed handles / domains, date range).
v0.4: retries with backoff, on-disk response cache, cost estimation.
"""

from __future__ import annotations

import hashlib
import json
import os
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path

API_URL = "https://api.grok.com/v1/responses"
DEFAULT_MODEL = "grok-4.7"

# Indicative December 2026 list prices, used only for cost *estimates*.
PRICE_PER_MTOK = {"input": 2.00, "cached_input": 0.50, "output": 6.00}
PRICE_PER_1K_TOOL_CALLS = 5.00


class GrokError(RuntimeError):
    """Raised when the Grok API cannot be reached or returns an error."""


@dataclass
class Brief:
    text: str
    citations: list[dict] = field(default_factory=list)
    model: str = DEFAULT_MODEL
    usage: dict = field(default_factory=dict)

    def estimated_cost_usd(self) -> float | None:
        """Rough cost from reported usage; None when usage is absent."""
        if not self.usage:
            return None
        inp = self.usage.get("input_tokens", 0) or 0
        cached = (self.usage.get("input_tokens_details", {}) or {}).get(
            "cached_tokens", 0) or 0
        out = self.usage.get("output_tokens", 0) or 0
        tool_calls = 0
        for value in (self.usage.get("server_side_tool_usage", {}) or {}).values():
            if isinstance(value, dict):
                tool_calls += value.get("call_count", 0) or 0
        return (
            (inp - cached) / 1e6 * PRICE_PER_MTOK["input"]
            + cached / 1e6 * PRICE_PER_MTOK["cached_input"]
            + out / 1e6 * PRICE_PER_MTOK["output"]
            + tool_calls / 1000 * PRICE_PER_1K_TOOL_CALLS
        )


def build_payload(topics: list[str], hours: int, language: str, model: str,
                  handles: list[str] | None = None,
                  exclude_handles: list[str] | None = None,
                  domains: list[str] | None = None,
                  exclude_domains: list[str] | None = None,
                  today: date | None = None) -> dict:
    topic_list = ", ".join(topics)
    instructions = (
        "You are a market-signal analyst. Use x_search to see what is being "
        "posted on X and web_search to verify facts against reputable "
        "sources. Separate confirmed facts from social-media sentiment, "
        "never invent prices or timestamps, and cite sources inline."
    )
    prompt = (
        f"Write a signal brief on: {topic_list}. "
        f"Focus on developments from the last {hours} hours. "
        f"Write in {language}. Use exactly these sections:\n"
        "## TL;DR\n(3 bullets max)\n"
        "## Signals\n(a markdown table: Signal | Direction | Evidence | Source)\n"
        "## What changed\n"
        "## Risks & counter-signals\n"
        "## Watch next\n(upcoming catalysts with dates/times and timezone)\n"
        "End with a short disclaimer that this is not financial advice."
    )
    today = today or date.today()
    x_tool: dict = {"type": "x_search",
                    "from_date": (today - timedelta(days=max(1, hours // 24))).isoformat(),
                    "to_date": today.isoformat()}
    if handles:
        x_tool["allowed_x_handles"] = handles[:10]
    if exclude_handles:
        x_tool["excluded_x_handles"] = exclude_handles[:10]
    web_tool: dict = {"type": "web_search"}
    if domains:
        web_tool["allowed_domains"] = domains[:5]
    if exclude_domains:
        web_tool["excluded_domains"] = exclude_domains[:5]
    return {
        "model": model,
        "instructions": instructions,
        "input": prompt,
        "tools": [x_tool, web_tool],
    }


def parse_response(data: dict, model: str) -> Brief:
    """Extract text + url citations from a Responses API payload."""
    texts: list[str] = []
    citations: list[dict] = []
    seen: set[str] = set()

    if isinstance(data.get("output_text"), str) and data["output_text"].strip():
        texts.append(data["output_text"])

    for item in data.get("output", []) or []:
        if not isinstance(item, dict):
            continue
        for part in item.get("content", []) or []:
            if not isinstance(part, dict):
                continue
            if part.get("type") in ("output_text", "text") and part.get("text"):
                if part["text"] not in texts:
                    texts.append(part["text"])
            for ann in part.get("annotations", []) or []:
                if not isinstance(ann, dict):
                    continue
                url = ann.get("url")
                if url and url not in seen:
                    seen.add(url)
                    citations.append({"url": url, "title": ann.get("title", "")})

    text = "\n".join(texts).strip()
    if not text:
        raise GrokError("Grok returned no text output; raw keys: "
                        + ", ".join(sorted(data.keys())))
    return Brief(text=text, citations=citations,
                 model=data.get("model", model), usage=data.get("usage", {}) or {})


def _cache_path(cache_dir: Path, payload: dict) -> Path:
    digest = hashlib.sha256(
        json.dumps(payload, sort_keys=True).encode()).hexdigest()[:24]
    return cache_dir / f"{digest}.json"


def fetch_brief(topics: list[str], hours: int = 24, language: str = "Chinese",
                model: str | None = None, api_key: str | None = None,
                timeout: int = 180, retries: int = 3,
                handles: list[str] | None = None,
                exclude_handles: list[str] | None = None,
                domains: list[str] | None = None,
                exclude_domains: list[str] | None = None,
                cache_dir: str | Path | None = None,
                cache_ttl_seconds: int = 3600) -> Brief:
    key = api_key or os.environ.get("XAI_API_KEY")
    if not key:
        raise GrokError(
            "XAI_API_KEY is not set. Create a key at https://console.x.ai "
            "and export it, or run with --demo for an offline sample.")
    model = model or os.environ.get("GROK_MODEL", DEFAULT_MODEL)
    payload = build_payload(topics, hours, language, model, handles,
                            exclude_handles, domains, exclude_domains)

    cache_file = None
    if cache_dir:
        cache_file = _cache_path(Path(cache_dir), payload)
        if cache_file.exists() and (
                time.time() - cache_file.stat().st_mtime < cache_ttl_seconds):
            return parse_response(
                json.loads(cache_file.read_text(encoding="utf-8")), model)

    last_error: Exception | None = None
    for attempt in range(retries):
        request = urllib.request.Request(
            API_URL,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Authorization": f"Bearer {key}",
                     "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                data = json.loads(response.read().decode("utf-8"))
            if cache_file:
                cache_file.parent.mkdir(parents=True, exist_ok=True)
                cache_file.write_text(json.dumps(data), encoding="utf-8")
            return parse_response(data, model)
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:500]
            last_error = GrokError(f"Grok API HTTP {exc.code}: {detail}")
            if exc.code not in (429, 500, 502, 503, 504):
                raise last_error from exc
        except urllib.error.URLError as exc:
            last_error = GrokError(f"Could not reach Grok API: {exc.reason}")
        if attempt < retries - 1:
            time.sleep(min(2 ** attempt * 2, 30))
    raise last_error or GrokError("Grok API request failed")
