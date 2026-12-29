"""Offline demo brief so the tool can be evaluated without an API key.

The content below is illustrative sample data, clearly labelled as such;
it is not live market information.
"""

from .client import Brief

DEMO_TEXT = """## TL;DR
- (Sample data) BTC sentiment on X turned constructive after a softer CPI print.
- (Sample data) ETH lagged BTC; ETF-flow chatter dominated X discussion.
- (Sample data) Next catalyst: FOMC minutes, Wednesday 21:30 Beijing time.

## Signals
| Signal | Direction | Evidence | Source |
|---|---|---|---|
| X sentiment on BTC | Bullish | Rising share of positive posts after CPI | x_search (sample) |
| Spot ETF flows | Mixed | Inflows reported, amounts disputed | web_search (sample) |
| Funding rates | Neutral | Near-zero across major venues | web_search (sample) |

## What changed
(Sample) The brief separates confirmed facts (official releases, ETF flow
reports) from X sentiment, and flags where the two disagree.

## Risks & counter-signals
(Sample) A hawkish surprise in the minutes, or ETF outflows resuming,
would invalidate the constructive read.

## Watch next
- FOMC minutes — Wednesday 21:30 Beijing time (sample)
- US CPI — next scheduled release (sample)

*This is a demo with sample data, not financial advice.*
"""


def demo_brief() -> Brief:
    return Brief(
        text=DEMO_TEXT,
        citations=[
            {"url": "https://x.com/example/status/1",
             "title": "Sample X post (demo citation)"},
            {"url": "https://www.reuters.com/example",
             "title": "Sample news report (demo citation)"},
            {"url": "https://grok.com/builders",
             "title": "Grok for Builders (demo citation)"},
        ],
        model="demo",
        usage={},
    )
