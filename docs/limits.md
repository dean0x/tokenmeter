# Limits and providers

## Credentials and network access

By default, tokenmeter needs no credentials and makes no direct network requests.
If `app_server` is on, only `refresh` can run `codex --version` and `codex app-server`.
The Codex CLI can contact OpenAI to get rate limits and daily account token totals.
The account totals include use from other machines and clients.
If `gemini_limits` is on, only `refresh` can run `agy --version` and `agy usage --json`.
It attempts `agy usage --json` at most once every five minutes per data folder.
`agy` contacts Google with its own sign-in. tokenmeter reads no `agy` files.

Turn on `gemini_limits` in one data folder per machine.
Each enabled folder has its own schedule, so two folders can make twice as many `agy` calls.

`grok_limits` is on by default. Only `refresh` can run `grok --version` and `grok usage --json`.
It attempts `grok usage --json` at most once per hour per data folder.
`grok` contacts its own service with its own sign-in. tokenmeter opens no file in `~/.grok`.
Each data folder has its own hourly schedule, so two folders can make twice as many `grok` calls.
`grok` runs with `/` as its working folder, so tokenmeter does not start it in a repo.
tokenmeter does not give `GROK_HOME` to `grok`, so `grok` reads only its default home.

`kimi_limits` is off by default. Only `refresh` reads a Kimi credential file when you turn it on.
It checks `~/.kimi-code/credentials/kimi-code.json` and `~/.kimi-code/credentials/kimi-code-env-0e4f99c69cc27850.json`.
The first file supplies the access token for `https://api.kimi.com/coding/v1/usages`.
The second file supplies the access token for `https://api.kimi.ai/coding/v1/usages`.
A non-private file or two slot files give unknown limits and no request.
tokenmeter does not store, log or refresh the token. It does not read Kimi configuration or use Kimi environment overrides.
Kimi requests do not use `HTTPS_PROXY`. If Node network diagnostics are on, the refresh skips the request.
The wallet balance does not appear in the output.

`status`, `usage`, `record`, `statusline`, `sessions` and `cost` start no process. `hud` can start one detached `refresh` per call.
The [security policy](../SECURITY.md#what-tokenmeter-reads-and-contacts) lists the local data sources and the programs that tokenmeter can start.

tokenmeter does not report or store session messages. `record` still copies its stdin to stdout.
The Kimi reader keeps only timestamps, token counts and fixed model IDs. No Kimi session text, `agy` reply text or `grok` reply text reaches the output or store.

## Provider limits and refresh

Run `tokenmeter hud` with no flags or stdin. From a [source checkout](setup.md#install-from-source), run `npm run build` first.
The command returns the stored limits at once. It does not write to the data folder or wait for a provider.

Read `data.hud` for the format version (1). `data.codex` keeps the same format and is `null` if no usable Codex reading exists.
The `data.codex.windows` list can contain 300-minute and 10080-minute windows. Each window reports a used percent (`pct`), reset time, and reading time.
Its `source` is `rollouts` for session logs or `appserver` for a Codex reply. The quota also reports the newest reading time and `limit_reached`.

Read `data.providers` for the current Codex, Gemini, Kimi and Grok limits, in that order.
This list excludes Claude and omits expired windows. If the HUD refuses the data folder, the list is empty.
Each provider gives its `state`, `reason`, `last_good_at`, `stale_after_s`, `plan` and `windows`. The `stale_after_s` value is in seconds.
Each window adds `window_minutes`. This value is `null` for a `month` window.
Kimi uses the pools `main` and `code`. HUD windows have no `source` or `forecast` field.
`doctor` gives `switch`, `last_attempt_at`, `outcome` and `state` in `data.limits.gemini`, `data.limits.kimi` and `data.limits.grok`.
`outcome` is the result of the last attempt. `state` tells you if the saved value is current.

Grok has one pool, `main`, with a `week` or `month` window. Grok limits do not supply task estimates or a weight in the combined pool.
tokenmeter counts no Grok tokens.
`status`, `usage` and `hud` have a Grok row only with a current value. Without one, they show no row and no error.
Thus `hud` has no Grok row with `reason: "off"`.
One failure hides the row until the next good call. The row is also away while a call runs.
`doctor` gives the outcome of the last attempt in `data.limits.grok`.
There, `error` can mean that `grok` is not signed in. The next attempt can take up to one hour.
After `shape`, `old`, `bad_percent` or `unsupported`, the next attempt can take up to 24 hours.

If the newest Codex sample is absent or at least 60 seconds old, `hud` can start a detached `refresh`.
The first refresh creates the data folder if necessary. The Codex log read uses only the tails of recent session logs.
If a Gemini, Kimi or Grok attempt is due and its switch is on, `hud` can also start a refresh.
Gemini needs `agy` 1.5.22 or later on `PATH`. It has no prompt mode fallback.
If the version check fails, the Gemini outcome is `old`. A failed attempt does not replace the last valid windows.
Grok needs `grok` 2.0.0 or newer on `PATH`. An older version gives `old`, and a version text of another form gives `shape`.
In these cases, `grok usage --json` does not run.
`grok-start.json` or `grok-version.json` in the data folder can cause `unsafe` or `too_large` for `grok`.
If one of these files is the cause, delete them both.
`too_large` can also come from a `grok` answer or a `provider-limits.json` over its size limit.
A full disk or simultaneous calls before the first refresh takes its lock can cause extra refresh starts.

The Codex account requests need Codex 0.56.0 or newer on `PATH`.
The Codex, `agy` and `grok` child processes do not run on Windows.
The executable lookup and child `PATH` use only absolute folders that you or root own.
You or root must also own each executable and its folder.
Group and other users must not have write access to these paths.
For `grok`, the lookup and the child `PATH` also skip each `node_modules/.bin` folder.
They trust each other folder of your `PATH` that passes these checks.
The refresher checks `codex --version` when necessary. It runs `codex app-server` to request account rate limits over stdin and stdout.
It tries the limits read at most once per minute per data folder. Some failures extend the wait before another attempt.
After a limits reply, it can request daily account totals in the same process.
It tries the account totals at most once every 15 minutes per data folder. Some failures extend that wait to 24 hours.
An account request can fail without a change to the limits result.

```sh
tokenmeter config
tokenmeter config app_server off
tokenmeter config gemini_limits on
tokenmeter config kimi_limits on
tokenmeter config grok_limits off
```

`app_server off` prevents new Codex processes. The refresh still reads local Codex logs.
Saved account totals stay available until they expire.
Run `tokenmeter config app_server on` to enable both account requests again.
Run `tokenmeter config gemini_limits off` to stop new Gemini attempts.
Run `tokenmeter config kimi_limits off` to stop new Kimi attempts.
Run `tokenmeter config grok_limits off` to stop new Grok attempts.

For current provider limits, call `tokenmeter hud` on each poll. A call can start a refresh, and a later poll can read its result.
`status` and `usage` read the saved values. These commands, `sessions` and `cost` start no process.

## The pool

By default the providers are separate.
Then `pool` is `{"mode":"separate"}`, and `pool_pct` of each task is `null`.

To use one pool, set two variables:

```sh
export TOKENMETER_POOL=combined
export TOKENMETER_POOL_WEIGHTS=claude=0.5,codex=1
```

Use at least two distinct provider IDs. This build accepts `claude`, `codex`, `gemini` and `kimi`.
Each weight is a number above 0 and up to 1.
The combined `pool` has `weights`, `used_pct`, `included_weight` and `excluded`.
`used_pct` adds each included weight times its window percent. The calculation does not change the weights.
Claude and Codex use their weekly window. Gemini uses the `gemini` weekly window. Kimi uses the `main` weekly window, if present.
`included_weight` is the sum of the weights of available windows.
Each `excluded` entry has the provider `id` and a fixed `reason`.
If a weighted Claude or Codex subscription has no current week percent, `used_pct` is `null`.
If no window contributes, `used_pct` is `null` and `pool.reason` is `no_contributors`.
A current window with zero use contributes zero.
`pool_pct` of a task adds the weight times `week_pct` for each weighted transcript share.
If one of these shares has no `week_pct`, the task pool percent is `null`.
For each other weighted provider, it adds the weight times the task delta. If the delta is not available, `pool_excluded` gives the reason.
A combined pool with missing or bad weights is separate.
`tokenmeter doctor` shows `pool.reason`: `pool_weights_missing`, `pool_weights_bad`, or `pool_mode_bad` for an unknown mode.

## Cursor through Subswitch

`collect` reads Cursor usage from subswitch 0.10.0 or newer. It adds tokens by model and local day.
A model name with other characters than letters, digits, `.`, `_` and `-` counts as `other`.
The root is `--cursor-root` if set. Otherwise it is `$XDG_CACHE_HOME/subswitch/cursor-usage` if `XDG_CACHE_HOME` is absolute.
The default is `~/.cache/subswitch/cursor-usage`. A relative `XDG_CACHE_HOME` has no effect.
Use folders that you own for the root, its parent and each port.
These folders must not be links or allow group or other writes.
`doctor` shows the current Cursor root state in `roots.cursor`. If the root is missing, `collect` has no Cursor source.

Before the first `collect` that reads Cursor data, run `tokenmeter doctor`.
Make sure that `roots.cursor` is `scanned`.
If the root is unsafe on that first run, the backfill sets the Cursor mark but reads no Cursor lines. Then the backfill counts as cut.
Later runs do not count lines from before the store horizon, even after you fix the folder.

Each port folder can hold `cursor-usage.jsonl` and seven rotated files, `cursor-usage.1.jsonl` through `cursor-usage.7.jsonl`.
Each usage file must be a regular file that you own. It must have no group or other permissions and exactly one hard link.
`collect` skips files that fail these checks and counts them in `unreadable`. For symbolic links, it uses `skipped_links` instead.
`collect` checks at most 64 ports. It accepts files up to 4 MiB and lines up to 4 KiB.
It counts estimates unless the run ends with an error. A run with an error counts only if it reports actual, nonzero usage.
The `cursor_estimates` counter shows new estimate rows. `cursor_day_full` and `cursor_ports_capped` show skips at the day and port caps.

A run ID counts once per UTC date. With no run ID, two byte-equal lines in the same port count as one.
If you copy a port folder to a different port, lines without run IDs can count twice.
Cursor tokens do not count toward tasks. Cursor IDE use and direct Cursor CLI use are outside this count.

## Devin through Subswitch

`collect` reads the Devin usage records that Subswitch 0.17.0 or newer writes. It counts the prompts by model and local day.
Devin gives no full token count today. Thus the prompts are the number to track, and most token numbers are missing or estimated.
Only use through Subswitch counts. tokenmeter reads no file of Devin itself.
The root is `$XDG_CACHE_HOME/subswitch/devin-usage` if `XDG_CACHE_HOME` is absolute. Otherwise it is `~/.cache/subswitch/devin-usage`.
If the folder does not exist, no earlier `collect` read it and no Devin use is stored, the output shows no Devin entry.

The folder, file, port and line rules are the same as for Cursor. The files are `devin-usage.jsonl` and `devin-usage.1.jsonl` through `devin-usage.7.jsonl`.
`doctor` shows the current state in `roots.devin`. If it is `unsafe`, `collect` reads no Devin record.
The first `collect` with a usable folder also runs the backfill for Devin.

Each prompt counts once per UTC date, also if it ended with an error or a limit. A record with an unknown source or outcome does not count.
If a limit stops Devin before Subswitch sends the prompt, no prompt counts. The limit still shows in `last_limit`.
The Devin entry in `periods` and `rolling`, and `use_d30` in `limits`, have these fields:

- `prompts` is the number of prompts. `prompts_by_model` splits it by model family.
  A day keeps up to 16 model names, and each list shows up to 16. If there are more, `other` holds the rest.
- `prompts_without_count` is the number of prompts with no Devin token count in the numbers. Their tokens are missing or are an estimate.
- `note` says in words that Devin gives no full token count. It is `null` if `prompts_without_count` is 0 and no sign below is on.
  `periods` has no `uncounted`, so its `note` does not show that sign. Compare `last_uncounted_at` with the period.
- `in`, `out` and `raw` are `null` if there are such prompts and no tokens at all. `limits` has no `raw`. A total of all providers does not include missing tokens.

These rules decide which tokens count:

- A record with `source: "acp"` adds tokens only if its `countScope` is `prompt`. Without it, the counts are the last ones that Devin sent, most likely for only one of the model requests in the prompt.
  The record adds no tokens, and `collect` counts it in `devin_no_scope`. Subswitch does not write this scope today.
- A record with `source: "estimate"` has an estimate that Subswitch makes from the length of the text. It is not a count from Devin. It counts under the model name with `:estimate` at the end, for example `swe:estimate`. A program that shows the name to a person writes "swe (estimate)". tokenmeter prints model names only in JSON.
- An estimate for a prompt that ended with an error or a limit adds no tokens. `collect` counts it in `devin_error`.
- If a record has cache counts, its total decides if the input includes them. If the total cannot decide, tokenmeter subtracts the cache from the input and sets the sign `uncounted`.
  A cache above the input cannot be a part of it. Then the input stays as it is, and only a total that does not agree sets the sign.
- tokenmeter never adds thought tokens. If a record has more thought tokens than output, or a total above the counted sum, it sets `uncounted`.

Two signs tell you how far to trust a Devin number:

- `estimated` is `true` if the number includes estimates, or if tokenmeter cannot exclude them.
- `uncounted` is `true` if the number can be too low. The sign can also be on for a number that is complete.

These cases set `uncounted`:

- A record in the window has use that is not in the number, or possibly not in full. An optional count that is not valid also has this effect.
- `collect` could not use a line. If the line has no usable time, the file time applies.
- `collect` first read a record after its date left the store horizon, or the backfill did not read all old records.
- `collect` built a lost `days.json` again. Prompts from before the store horizon come back only from logs that still exist.
  If the folder is missing or unsafe at that time, the next `collect` with a usable folder reads these logs.
- The folder is unsafe, or the last `collect` could not read all of it. Examples are a refused file or port folder, too many ports and a byte limit.
  Then the sign is on in each window until a later `collect` can read everything. `collect` shows this state in `devin_unread`.

`last_uncounted_at` is the last known time for which use is possibly not in full in the number. It can be a file time. It is `null` if no such time is known.
A past week or month can be too low if `last_uncounted_at` is on or after its start.

`last_limit` has the last limit that Devin reported: `at` is its time. `retry_at` is that time plus the wait that Devin suggested, or `null` without a wait of 1 to 86,400 whole seconds.
`null` in `last_limit` means that no limit is stored. It does not mean that no limit applies.
The record does not say when the limit ends. You can try again after `retry_at`, but the limit can still apply.
The Subswitch record has no percent of the Devin limit. Thus the state is always `unknown`, with the reason `no_percent`.

A Devin reply with no record does not count. Devin tokens do not count toward tasks.
For Devin replies that versions up to 0.14.0 counted as `proxy` use, see [After an update](data.md#devin).

## Direct Kimi use

`collect` reads `~/.kimi-code/sessions/wd_<dirname>_<12 hex>/session_<uuid>/agents/main/wire.jsonl`.
It skips the session index files and agents other than `main`.
It does not read Kimi credentials or run the Kimi CLI. It ignores `KIMI_CODE_HOME`.
The sessions root and its parent must be folders that you own. The same rule applies to each folder below the root.
These folders must not be links or allow group or other writes.
A wire file must be a private regular file that you own. It must have one hard link and be at most 256 MiB.
After `collect`, run `doctor` to check the root state in `roots.kimi`. A value of `scanned` means the root is available.

Before it parses JSON, the reader skips lines without the literal `"usage.record"`.
It counts only `usage.record` events with `agentId: "main"` and `usageScope: "turn"`.
The `time` field holds epoch milliseconds. Total input is the sum of `inputOther`, `inputCacheRead` and `inputCacheCreation`.
The reader records cache reads and writes separately. The `output` field holds the output count.
The known model IDs are `kimi-code/k3.1-pro` and `kimi-code/kimi-for-coding`. Other model IDs show as `other`.
The reader does not store session text. Direct use has no task folder.
Task history can retain raw Kimi totals from relay rows with a task folder.

## The cost of one session

These limits apply to [`tokenmeter cost`](commands.md#the-cost-of-one-session), also as `tokenmeter usage <session>`.

### How exact the number is

For Claude Code, the total of Claude Code itself is higher.
It is higher usually by about 4%, in the worst case we saw by 68% (a session with much web research).
If one Claude Code process writes more than one session, for example a fork, the total of Claude Code includes all of them.
`cost` shows only the one session, so the difference can then be much larger.
For Codex, 193 threads had a total of their own. The token sum of 192 of them is equal to that total.
The other one is a fork that a person made. Also, 200 of 200 threads give the same answer from the compressed logs as from the plain ones.
Requests that no log lists, probably permission checks, are missing.

### Prices

The dollars are API list prices of the date in the answer. An old session also gets these prices.
With a subscription, you do not pay this amount.
The prices were read on 2026-12-29 from the price pages of Anthropic and OpenAI.
They ship with tokenmeter. It does not fetch prices.

- Each request gets its own price. A long request has a higher price for all its tokens.
  This applies to OpenAI models above 272,000 input tokens, and to Claude Haiku 5.5 above 100,000.
  These counts include cache reads and cache writes.
- For `gpt-5.5`, the price page says that the long price applies to the full session. `cost` uses it for each request.
- The Codex log does not give the lifetime of a cache write. `cost` uses the 30-minute price.
  `gpt-5.5` has no price for a cache write, so `cost` uses its input price.
- A model with no list price shows `unknown`. `cost` uses no price of another model.
  A model name that ends in a date of the form `-YYYY-MM-DD` also shows `unknown`.
- `cost` has no price for fast mode, US residency, the Priority tier or the Flex tier.
  It uses the standard price. The answer then says "at least", or "about" for the Flex tier.
- A web search has a fee of 0.01 USD. `cost` does not add it. For a Codex web search, the answer gives no sign.

### Known limits

- On Node 22.0 to 22.14, a compressed Codex log can not be read. Node 22.15 or newer can read it.
- `collect` and `tasks` do not read compressed Codex logs, and they do not search `archived_sessions`. This is a known difference from `cost`.
- A Claude Code compact request with no model name, or with a non-Claude model, shows no tokens: the answer says "at least" and counts it under "log rows could not be used".
- A fork of a Claude Code session starts with copied replies. They do not count, and the answer shows their number.
  An old version of Claude Code (we saw 2.1.296) does not mark them. They then count in the fork also.
- Claude Code writes compacts to its log from version 2.1.339. Older compacts are missing, and the answer gives no sign.
- A Codex log before 0.153.0 does not show the compacts. A pre-release of 0.153.0 counts as older.
- A log row above 1 MiB is not read, so the answer says "at least".
- One answer reads at most 4 GiB of logs and 500,000 replies, and stops after 30 seconds. The answer then says "at least".
  A compressed log counts with its unpacked size.
- A missing subagent file is not visible.
- A compact request that the log also lists as a normal reply counts two times. We found no such case.
- The web call count is the number of tool calls, not of requests.
- With no `<session>`, the command can miss a session in a renamed or very long project folder. An ID always works.
- With no `<session>`, a newer log whose first 64 KiB do not show its folder stops the choice.
- With no `<session>`, a newer log that is a link stops the choice. The time of the link counts, not the time of its target.
- With no `<session>`, a linked project folder is refused. The answer can then name an older session as the newest one.
- With no `<session>`, a project folder with more than 5,000 names stops the search (`search_incomplete`).
- With no `<session>`, a Codex log that goes away during the search, or whose time can not be read, stops the search (`search_incomplete`).
  If Codex compresses the newest log while its folder is listed, the answer can in rare cases name an older session.

### The difference from `tasks`

| Point | `cost` | `tasks` |
|---|---|---|
| Unit | One session with its subagents | A span of time in a folder. Parallel tasks split it. |
| Compacts | Counted | Counted. Compacts from before 0.18.2 can be missing. |
| Long requests | Higher API price in the dollars | No higher price in `weighted` |
| Compressed Codex logs | Read, with Node 22.15 or newer | Not read |

Thus `cost` can show more tokens and a larger share than `tasks` for the same work.
The dollars of `cost` include the higher API price of long Codex requests. The shares do not.
For compacts from before 0.18.2, see [Claude logs](data.md#claude-logs) and the [changelog](../CHANGELOG.md).

### Other agents

`cost` gives no cost for these agents. For the ID of a Kimi session, it says so (`agent_not_supported`).

| Agent | What its local log permits | Why `cost` does not support it |
|---|---|---|
| Kimi | Tokens and a model name for each request | We found no public list price for the name `kimi-for-coding` |
| Gemini CLI | Tokens and a model for each answer | Side requests, for example compression, are not in the log |
| Grok Build | Totals for each turn and model, and a dollar value of the service | No row for each request, so the price step at 200,000 tokens is not visible. Use `grok usage <session-id>`. |
| Devin CLI | A local store that the vendor does not document | No stable format and no clear list price |
