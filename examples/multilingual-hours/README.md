---
title: Multilingual Hours Lookup
seo_title: Multilingual Lookup with Structured Outputs and the Grok API
description: Ask in Spanish when a library closes, let Grok pick the branch and weekday, and cite the exact row in a French or Japanese timetable.
type: recipe
level: beginner
languages: [typescript]
capabilities: [chat, structured-output]
models: [grok-4.7]
env: [XAI_API_KEY]
icon: translate
authors: [devshashwat]
date: 2026-12-30
---

# Multilingual Hours Lookup

A reader asks in Spanish when the Harbor library closes on Saturday. The branch publishes its hours in French. Grok turns the question into a lookup, and a few lines of TypeScript read the time and print the row that supports it.

## What you'll learn

- Use a JSON schema to map a question in any language to a branch, weekday and time column.
- Look up a weekday in the source language with `Intl.DateTimeFormat`.
- Build a citation from the row that supplied the answer. A time like `17:30` can appear in several timetables.

## Run it

You need Node.js 22.13 or later. From the repository root, install the dependencies and run the offline tests.

```bash
cd examples/multilingual-hours/typescript
npm ci
npm test
```

For a live question, export `XAI_API_KEY` or put it in `.env` at the repository root. Each run sends one question to Grok and may incur API charges. Start with the default Spanish question.

```bash
npm start
```

For the selection `Harbor`, `Saturday`, `closes`, the result looks like this.

```text
¿A qué hora cierra la biblioteca del puerto los sábados?
Harbor · Saturday · closes → 17:30
[harbor.tsv:3] samedi	10:00	17:30
```

Try the same question in English, then switch to a French question about the Garden library. The second lookup should cite the Japanese timetable, where Saturday closing time is `18:00`.

```bash
npm start -- "When does Harbor Library close on Saturdays?"
npm start -- "À quelle heure ferme la bibliothèque du jardin le samedi ?"
```

## How it works

[lookup.ts](typescript/src/lookup.ts) sends the question and a directory of branch names to `client.responses.create()`. The hours stay local. The schema includes an `unknown` choice so Grok can decline to pick a branch, day or column. The printed selection lets you spot a misunderstood question even when the citation is accurate.

Both [Harbor](typescript/data/harbor.tsv) and [Garden](typescript/data/garden.tsv) are fictional. Each file has a header and one row per listed weekday, with opening and closing times in local time. The code maps Saturday to `samedi` or `土曜日`, requires a unique matching row and copies the requested cell. It keeps the original line and its one-based line number, counting the header. Harbor explicitly lists Sunday as `fermé` (closed). Monday is missing, so the lookup returns no match.

The [tests](typescript/src/lookup.test.ts) substitute a fixed response through the SDK's `fetch` option. They check the request, lookup and citations offline. Use the live questions above to check how Grok interprets each language.
