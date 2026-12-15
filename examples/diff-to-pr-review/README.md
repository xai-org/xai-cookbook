---
title: Diff to PR Review
seo_title: "Autonomous PR Review & Triage Agent with the Grok API"
description: Review pull request diffs with Grok and path-jailed read-only repository tools, returning severity-ranked inline findings, triage labels, and a merge verdict.
type: app
level: intermediate
languages: [typescript]
capabilities: [function-calling, structured-output, streaming, reasoning, prompt-caching]
models: [grok-4.7]
env: [XAI_API_KEY]
icon: code
authors: [SpaceXSI Cookbook Contributors]
date: 2026-12-15
---

# Diff to PR Review

This app builds an autonomous pull request reviewer on `grok-4.7`. Given a unified git diff, Grok inspects surrounding repository code through four path-jailed read-only tools and returns a structured review report: merge verdict, risk level, triage labels, and severity-ranked inline findings with suggested fixes.

## What you'll learn

- Combine streaming, client-side function calling, and strict `json_schema` structured outputs in one `@grok/sdk` loop
- Jail read-only repository tools (`list_changed_files`, `get_diff_hunk`, `read_file_lines`, `search_repo`) inside the repo root with `realpath`, size caps, and case-insensitive `.git`/`.env*` blocking
- Reuse one `prompt_cache_key` across turns so the system prompt and diff stay cached while Grok checks callers and tests
- Stream reasoning and tool calls over Server-Sent Events (SSE) with `AbortController` cancellation on client disconnect
- Run PR reviews automatically in CI with a SHA-pinned, least-privilege [GitHub Actions workflow](github-action/pr-review.yml)

## Run it

You need Node.js 22.13 or later. Put your API key in `.env` at the root of the repo, or export `XAI_API_KEY`.

```bash
cd examples/diff-to-pr-review/typescript
npm install
npm start
```

Open http://localhost:3000, pick one of the three bundled diffs (or paste your own), choose a reasoning effort, and click **Review diff**. Without `XAI_API_KEY`, check **Demo mode** to exercise the diff parser, tools, and UI offline.

From the terminal:

```bash
npm run review -- --sample auth-token-bypass              # live grok-4.7 review
npm run review -- --base main --repo /path/to/repo        # diff local branch against main
git diff main...HEAD | npm run review -- --stdin --json --fail-on high
npm run review -- --demo --sample checkout-race-condition # offline fixture mode
```

Progress logs go to `stderr` so `stdout` stays clean Markdown or JSON. Pass `--fail-on high` to exit with code `2` when a finding meets or exceeds that severity. Run `npm run typecheck && npm test` to execute the offline test suite.

## How it works

- `src/diff.ts`: Parses unified git diffs into files, hunks, and explicit old/new line numbers.
- `src/tools.ts`: Exposes four read-only function tools jailed to the repo root (`resolveSafeRepoPath` blocks traversal, escaping symlinks, `.git`, and `.env*` files, and `search_repo` supports `|`-separated literal multi-term queries without spawning a shell).
- `src/reviewer.ts`: Streams `client.responses.create()` with `grok-4.7`, `prompt_cache_key`, configurable `reasoning.effort`, and `REVIEW_REPORT_SCHEMA`. Collects `client_tool_call` items during streaming and runs them after `stream.done()`, then validates and severity-ranks the final JSON report.
- `src/format.ts`: Formats reports as GitHub PR Markdown comments or JSON.
- `src/server.ts` & `public/index.html`: Small `node:http` SSE server with bounded body reads, one-shot run tokens, and `AbortController` cleanup.
- [`github-action/pr-review.yml`](github-action/pr-review.yml): Drop-in workflow that runs `npm run review` on pull requests and updates one sticky comment per PR.
