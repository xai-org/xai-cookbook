---
title: Browser Game with Server-Ready Rules
seo_title: "Generate a Multiplayer-Ready Browser Game with the Grok API"
description: Ask Grok for a one-file browser game whose rules also run on a game server, then check it by playing a full match in V8 and send any problem back.
type: recipe
level: intermediate
languages: [python]
capabilities: [chat, structured-output, reasoning]
models: [grok-4.7]
env: [XAI_API_KEY]
notebook: python/guide.ipynb
icon: code
authors: [Mathieu Duperré]
date: 2026-11-30
---

# Browser Game with Server-Ready Rules

This notebook asks Grok for a whole browser game in one HTML file, with one difference from a usual game prompt: every rule lives in one block that a game server can run unchanged. It's the first step to taking a game Grok wrote online with an authoritative server, where players only send inputs and the server decides what happens.

## What you'll learn

- Shape a prompt so generated code has a clean boundary: game rules in one marked block, browser code outside it
- Get a whole file back as structured output, with no Markdown to strip
- Check generated code by running it: copy the block out, play a full four-player match in V8 with no browser, and make sure the world survives a JSON round trip every tick
- Pick a reasoning effort for code generation when the prompt already defines the structure
- Send the exact problem back to Grok in the same conversation so it fixes only what's wrong

## Run it

You need a SpaceXSI API key in `XAI_API_KEY`. The notebook installs `openai`, `pydantic`, `python-dotenv` and `mini-racer` (V8 for Python, so no Node.js is needed).

```bash
cd examples/browser-game-server-rules/python
jupyter notebook guide.ipynb
```

It writes `crown-keeper.html`, which you can open in any browser to play against bots.

## How it works

The prompt has two parts: the gameplay, which you change for your own game, and an architecture paragraph you keep as it is. The architecture asks for a world that's plain data, a `createWorld()` with no players, `addPlayer()` with a start spot per player, `setInput()` for every player, bots moved inside `step()`, and events returned from `step()`. Those are what a server needs to seat its own players, fill empty seats with bots, and send the world to everyone.

The notebook then does what a server build would do. It refuses browser-only code in the block, checks that the six functions exist, and runs a match in a bare V8 engine until someone wins. If anything fails, the problem goes back to Grok, up to two times.
