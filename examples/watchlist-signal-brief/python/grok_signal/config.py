"""Watchlist configuration (v0.2).

A watchlist pins down *whose* posts and *which* outlets a brief may draw
from, using the Grok API's native search filters
(``allowed_x_handles`` / ``allowed_domains``). That turns a generic
"search X" prompt into a reproducible, auditable source policy.
"""

from __future__ import annotations

import tomllib
from dataclasses import dataclass, field
from pathlib import Path


@dataclass
class Watchlist:
    topics: list[str] = field(default_factory=list)
    handles: list[str] = field(default_factory=list)          # max 10, no @
    exclude_handles: list[str] = field(default_factory=list)
    domains: list[str] = field(default_factory=list)          # max 5
    exclude_domains: list[str] = field(default_factory=list)
    hours: int = 24
    language: str = "Chinese"
    model: str | None = None

    def validate(self) -> None:
        if len(self.handles) > 10:
            raise ValueError("x_search allows at most 10 allowed_x_handles")
        if len(self.domains) > 5:
            raise ValueError("web_search allows at most 5 allowed_domains")
        for handle in self.handles + self.exclude_handles:
            if handle.startswith("@") or " " in handle:
                raise ValueError(f"invalid X handle: {handle!r} (omit the @)")


def load_watchlist(path: str | Path) -> Watchlist:
    data = tomllib.loads(Path(path).read_text(encoding="utf-8"))
    section = data.get("watchlist", data)
    watchlist = Watchlist(
        topics=list(section.get("topics", [])),
        handles=[h.lstrip("@") for h in section.get("handles", [])],
        exclude_handles=[h.lstrip("@") for h in section.get("exclude_handles", [])],
        domains=list(section.get("domains", [])),
        exclude_domains=list(section.get("exclude_domains", [])),
        hours=int(section.get("hours", 24)),
        language=str(section.get("language", "Chinese")),
        model=section.get("model"),
    )
    watchlist.validate()
    return watchlist
