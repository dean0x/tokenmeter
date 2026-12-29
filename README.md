# Tokenmeter: the smartest token analytics for coding agents

[![npm](https://img.shields.io/npm/v/@dean0x/tokenmeter.svg)](https://www.npmjs.com/package/@dean0x/tokenmeter)
[![CI](https://github.com/dean0x/tokenmeter/actions/workflows/ci.yml/badge.svg)](https://github.com/dean0x/tokenmeter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/dean0x/tokenmeter/blob/main/LICENSE)

**Know what a job costs before your agent starts it.**

Start the big refactor today, or wait for the reset? Tokenmeter answers from your own history. After a few finished sessions, it can price your next job, and it learns each repo as you work. Your agents can ask it how much of the week that job will take. No more finding out on Thursday that the week is gone:

```text
Claude wk 80% | 140% by reset, runs out in 24h | today 45.6M, 3m ago
```

Claude, Codex and Grok, plus Gemini and Kimi when you turn them on: one place shows how much is gone and where you'll land.

```bash
npm install -g @dean0x/tokenmeter
```

Then add it to your Claude Code status line, and run `tokenmeter collect` every five minutes.

The status line is one entry in `~/.claude/settings.json`:

```json
{
  "statusLine": { "type": "command", "command": "tokenmeter statusline" }
}
```

Save the file and send your next message. Your forecast is there. Run `tokenmeter collect` once, and today's tokens join the line.

Already have a status line? [Keep it, and put Tokenmeter in front](#works-with-the-status-line-you-already-have).

## Every limit you pay for, in one place

You don't run one agent anymore. Tokenmeter reads Claude, Codex, Gemini, Kimi and Grok, and gives you the same answer for each: how much is gone, and where you'll land.

```console
$ tokenmeter status | jq -r '.data.limits[] | select(.forecast.seven_day?)
    | "\(.id) \(.seven_day.pct | round)% now, \(.forecast.seven_day.at_reset_pct | round)% by reset"'

claude 36% now, 63% by reset
codex 42% now, 74% by reset
```

Both have room to spare here. That's the moment to start something big.

| | Limits and forecasts | Tokens |
|---|---|---|
| **Claude** | Week with a forecast, five-hour window | Claude Code sessions and their subagents |
| **Codex** | Week and five-hour window, both with a forecast | Sessions here, plus your account total from every machine |
| **Cursor** | Not shown | Runs through [Subswitch](https://github.com/dean0x/subswitch) |
| **Gemini** | Week and five-hour window, with forecasts | Runs through a local proxy |
| **Kimi** | Week, five-hour and month windows, with forecasts | Kimi sessions, and runs through a local proxy |
| **Grok** | Week or month limit, with forecasts | Not counted |

Claude, Codex and Grok need no switch. The Grok limit needs a scheduled `tokenmeter hud`, with `grok` on its `PATH`. It runs `grok usage --json` at most once per hour per data folder. To turn it off, run `tokenmeter config grok_limits off`.

Tokenmeter uses the sign-in you already have, for Gemini through the `agy` CLI and for Grok through the `grok` CLI. Turn on Gemini and Kimi with one command each:

```bash
tokenmeter config gemini_limits on
tokenmeter config kimi_limits on
```

**Keep it all fresh.** Run `tokenmeter collect` and `tokenmeter hud` every five minutes, and every number on this page stays current. [One line of cron does it, or a launchd job on your Mac](https://github.com/dean0x/tokenmeter/blob/main/docs/setup.md#keep-the-numbers-fresh).

Do you think of it all as one budget? Give Claude, Codex, Gemini and Kimi a weight each, and [the pool](https://github.com/dean0x/tokenmeter/blob/main/docs/limits.md#the-pool) turns them into a single number.

## Know what a session costs before you start it

Tokenmeter turns your Claude and Codex sessions into a cost history, repo by repo. You don't tag anything. Work as you always do. After a few finished sessions, just ask:

```bash
echo '{"items":[{"key":"next","tags":{"repo":"my-app"}}]}' | tokenmeter estimate
```

The answer comes in **percent of your week**. These are its main fields, rounded:

```json
{ "typical_pct": 0.30, "budget_pct": 0.61, "guide_pct": [0.56, 0.28, 0.14] }
```

A session like this usually takes 0.30% of your week. Set 0.61% aside. The last three in this repo really cost 0.56%, 0.28% and 0.14%.

- **Price your whole backlog.** Send your open issues and your finished work with `tokenmeter tasks sync`, and see what the queue adds up to in percent of your week.
- **See where the week went.** Each of your latest tasks shows its own share, even when several agents worked at the same time.
- **A meter that grades itself.** Tokenmeter logs its range for each item in your queue. When you sync the finished work, it checks the range against the real cost and shows you its hit rate.

[How estimates work](https://github.com/dean0x/tokenmeter/blob/main/docs/estimates.md)

And what did one session cost? `tokenmeter cost` shows it at API list prices, subagents included. It is not a bill, and [it has limits](https://github.com/dean0x/tokenmeter/blob/main/docs/limits.md#the-cost-of-one-session).

## Counts you can trust

- **Claude and Codex subagents included.** The parallel work that eats your week is in the number.
- **Each reply counts once.** The same reply can sit in your logs several times. Tokenmeter counts it once.
- **Every kind of token.** Input, output, cache reads and cache writes are separate, with the cache hit rate for each provider.
- **Every model, every day.** Totals by day, week and month, by model family, with up to 400 days of history.

And it's fast: **100,000 replies, 149 MB of logs, in 1.7 seconds**. After that it reads only the new lines. Your answer from `tokenmeter status` takes 0.15 seconds. [How we measured it, on 0.14.0](https://github.com/dean0x/tokenmeter/blob/main/docs/data.md#speed).

## Private by design

Your session text never appears in Tokenmeter's output or in its files. It keeps token counts, limits, times, model names and folder names, all on your machine. There's no telemetry, no API key to create and not a single runtime dependency.

## Works with the status line you already have

Put this in `command`. Your line looks the same, because your command gets the same input, byte for byte. Tokenmeter records your limits behind it, and `tokenmeter status` has the forecast:

```sh
{ tokenmeter record 2>/dev/null || cat; } | { <your status line command>; }
```

Building your own view? Every number is JSON, with a stable schema name to check: `tokenmeter.v1`.

| Command | What you get |
|---|---|
| `tokenmeter statusline` | Your week and its forecast, in one line |
| `tokenmeter status` | Limits, forecasts, tokens, tasks and queue, in one reply |
| `tokenmeter hud` | Codex, Gemini, Kimi and Grok limits, refreshed in the background |
| `tokenmeter sessions` | Your recent agent sessions and the size of their context |
| `tokenmeter tasks` | Your latest tasks and the share of the week each one used |
| `tokenmeter estimate` | What the next piece of work will cost |
| `tokenmeter cost` | What one Claude Code or Codex session cost at API list prices |
| `tokenmeter collect` | Reads the new lines of your logs |

You need Node.js 22 or later. The Claude forecast comes with a Claude Pro, Max or Ultra plan.

## Go deeper

[Setup](https://github.com/dean0x/tokenmeter/blob/main/docs/setup.md) · [Commands](https://github.com/dean0x/tokenmeter/blob/main/docs/commands.md) · [Limits and providers](https://github.com/dean0x/tokenmeter/blob/main/docs/limits.md) · [Estimates](https://github.com/dean0x/tokenmeter/blob/main/docs/estimates.md) · [JSON output](https://github.com/dean0x/tokenmeter/blob/main/docs/json-output.md) · [Your data](https://github.com/dean0x/tokenmeter/blob/main/docs/data.md) · [What it reads and contacts](https://github.com/dean0x/tokenmeter/blob/main/SECURITY.md#what-tokenmeter-reads-and-contacts) · [Contributing](https://github.com/dean0x/tokenmeter/blob/main/CONTRIBUTING.md) · [Changelog](https://github.com/dean0x/tokenmeter/blob/main/CHANGELOG.md)

Built by [Dean Sharon](https://github.com/dean0x). Works great with [Subswitch](https://github.com/dean0x/subswitch), which runs your Claude Code subagents on other models.

MIT license.
