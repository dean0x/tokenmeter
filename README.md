# tokenmeter

tokenmeter counts Claude Code, Codex, Kimi and local relay tokens on your machine.
It shows how much of your limits you used and gives a forecast when it has enough data.
Its token counts come from local logs and, when available, from your Codex account. It has no runtime dependencies.

Use it to:

- Show the Claude week percent on the Claude Code status line, with a forecast.
- Read Codex, Cursor, Gemini and Kimi limits from the last refresh.
- Count tokens for today, the week and the month, for each model family.
- Show how much of the week each finished task used.
- Estimate how much of the week a new task will use.

## Install and run

Use Node 22.0 or newer. Install the package at a fixed version:

```sh
npm install --global @dean0x/tokenmeter@0.16.0
```

The examples below use the installed command `tokenmeter`.

From a source checkout, install the development dependencies first. The tests need Node 22.18 or newer.
Run `npm run build` before you run the command.

```sh
npm ci
npm run build
./bin/tokenmeter.js status
```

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

`kimi_limits` is off by default. Only `refresh` reads a Kimi credential file when you turn it on.
It checks `~/.kimi-code/credentials/kimi-code.json` and `~/.kimi-code/credentials/kimi-code-env-0e4f99c69cc27850.json`.
The first file supplies the access token for `https://api.kimi.com/coding/v1/usages`.
The second file supplies the access token for `https://api.kimi.ai/coding/v1/usages`.
A non-private file or two slot files give unknown limits and no request.
tokenmeter does not store, log or refresh the token. It does not read Kimi configuration or use Kimi environment overrides.
Kimi requests do not use `HTTPS_PROXY`. If Node network diagnostics are on, the refresh skips the request.
The wallet balance does not appear in the output.

`cursor_limits` is off by default and works only on macOS. Only `refresh` reads the Cursor keychain item.
It runs the fixed command `/usr/bin/security find-generic-password -a cursor-user -s cursor-access-token -w`.
It ignores `auth.json` and the file and memory stores. An old keychain item can still be read.
The keychain read gives `missing` only when the item is absent.

The token goes only in the `Authorization` header of JSON POSTs to `https://api2.cursor.sh`:

- `/aiserver.v1.DashboardService/GetCurrentPeriodUsage`
- `/aiserver.v1.DashboardService/GetPlanInfo`
- `/aiserver.v1.DashboardService/GetHardLimit`

These requests use no proxy and have no protobuf fallback.
Node network diagnostics stop the requests, but not the local keychain read.
tokenmeter does not store, log or refresh the token.
While `hud` runs, a Cursor attempt can run every five minutes per enabled data folder.
That is at most 288 keychain reads and 864 POSTs a day per folder.
If macOS shows a keychain prompt, see the [prompt trust rule](SECURITY.md#cursor-keychain-access).

`status`, `usage`, `record`, `statusline` and `sessions` start no process. `hud` can start one detached `refresh` per call.
The [security policy](SECURITY.md#what-tokenmeter-reads-and-contacts) lists the local data sources and the programs that tokenmeter can start.

tokenmeter does not report or store session messages. `record` still copies its stdin to stdout.
The Kimi reader keeps only timestamps, token counts and fixed model IDs. No Kimi session text or `agy` reply text reaches the output or store.

## Commands

Run `tokenmeter --help` to see all commands and flags. `-h` and `help` do the same.
Run `tokenmeter <command> --help` to see the flags of one command.
Run `tokenmeter --version` or `tokenmeter -v` to see the version.
Help and version print plain text and exit with code 0. They do not open, create or read the data folder.

Except for `record`, `statusline` and `sessions --format table`, every public command prints one line of JSON:

```json
{"schema":"tokenmeter.v1","ok":true,"data":{}}
```

On an error, the line is `{"schema":"tokenmeter.v1","ok":false,"error":{"code":"...","hint":"..."}}`.
The hint is a fixed text. It never holds input text.
The exit code is 0 for success, 2 for `usage_error` and 1 for every other error.

| Command | What it does |
|---|---|
| `tokenmeter collect` | Reads new lines of the logs and updates the data folder. |
| `tokenmeter status` | Prints `limits[].windows` for Claude, Codex, Cursor, Gemini and Kimi when available. It also shows use for `kimi`, `cursor`, `devin`, `together` and `proxy_other`. New data fields include `provider_estimates`, `provider_queue` and `self_check_by_provider`. It reads no session log and starts no process. |
| `tokenmeter usage` | Gives the same fields as `status`, with up to 200 families in `models`. `status` shows up to 8. The byte limits can leave fewer families. |
| `tokenmeter sessions` | Shows [recent session context](#recent-session-context) from local logs. Use `--format table` for a text table. |
| `tokenmeter tasks sync` | Replaces unsourced task windows and open items from stdin. |
| `tokenmeter tasks sync-source <name>` | Replaces task windows and open items of one named source from stdin. |
| `tokenmeter tasks` | Prints the tasks of the last result, with their shares of the week. |
| `tokenmeter estimate` | Reads open items from stdin and prints estimates for the selected provider. |
| `tokenmeter doctor` | Prints counters, `roots.kimi`, `roots.devin` if the Devin folder exists, `limits.cursor`, `limits.gemini` and `limits.kimi`. The `cross_day_claude_keys` counter excludes proxy replies. |
| `tokenmeter record` | Copies stdin to stdout and stores Claude rate limits. |
| `tokenmeter statusline` | Stores Claude rate limits and prints a Claude-only line of at most 80 characters. |
| `tokenmeter hud` | Prints `hud: 1`, the legacy `codex` field and a `providers` list for `codex`, `cursor`, `gemini` and `kimi`. It can start one detached refresh. |
| `tokenmeter config` | Prints the effective `app_server`, `cursor_limits`, `gemini_limits`, `kimi_limits` and `repo_tags` values. Use `tokenmeter config <key> on\|off` to set one. |

The table lists public commands. `refresh` is an internal command with no output. The help shows it as internal.
With no `config.json`, `app_server` and `repo_tags` are on by default. The other switches are off.
If a valid file omits `repo_tags`, it is on. All other omitted switches are off.
If the file is invalid, all switches are off.
A config write keeps the other switch values. It keeps the first 16 unknown keys that meet both conditions:

- The name matches `^[a-z][a-z0-9_]{0,31}$`.
- The value is `on` or `off`.

The write drops all other unknown keys. It replaces an invalid private config file, including one with an unsupported version.
If another process holds `config.lock`, the command reports `lock_held` and makes no change.

`collect` and `doctor` take `--claude-root`, `--codex-root` and `--cursor-root`.
The Claude and Codex defaults are `~/.claude/projects` and `~/.codex/sessions`.
See [Cursor through subswitch](#cursor-through-subswitch) for the Cursor root rule.
The Devin root has no flag. See [Devin through Subswitch](#devin-through-subswitch).
Every public command except `record`, `statusline`, `hud` and `sessions` takes `--data-dir`.
`status` and `usage` also take `--week-start`. See "Days, weeks and months".
An unknown command or flag gives `usage_error`. Its hint names `tokenmeter --help`.
A task sync can also write one warning line to stderr for a folder collision. See "The folder match".

Use `collect --min-age <seconds>` to skip a recent collect. Specify a nonnegative whole number of seconds.
`collect` checks the last collect time after it takes the store lock.
It runs if the last collect is too old, its time is missing or invalid, the snapshot is stopped, or its price rule differs.
Otherwise it exits 0 with `data.skipped: true` and does not change the stored data.
If another process holds the store lock, `collect` reports `lock_held` instead.

`collect` stops after a fixed amount of bytes and time.
A large backlog takes several passes.
After this update, `collect` reads the Claude files it finds again once, within the normal budget.
The re-read lets it make tasks from Claude sessions inside the store horizon.
Only rows inside the horizon can add tokens. A row that already counts does not count twice in the token store.
If the month changes before the re-read ends, unread rows can fall outside the horizon.
To estimate the number of passes, divide the Claude bytes found by the byte limit per pass and round up.
Multiply the result by the interval between passes. The time limit or new log data can increase the wait.
While a backlog remains, `status` shows `collect.state: counting` and a `progress_pct`.

### Recent session context

`tokenmeter sessions` shows context use from local Claude, Codex and Kimi logs.
Recent means the file modification time (mtime) is within 30 minutes. The command does not check processes or locks.
A closed session can still appear. An open session with no recent writes can be absent.
Gemini and Cursor have no local figure. Their provider state is `no_local_figure`.

Claude and Kimi sub-agents do not appear. Each recent Codex rollout has its own row, within the scan limits.
A Codex child rollout can show a parent figure until its first request.
Version 1 does not detect compaction. The last usage row can overstate context after compaction until the next request.
Claude and Kimi need a documented window table entry for the exact model ID.
The table is empty in version 1, so their window and percent are null.
Codex takes the window from the log. Percent is the token count divided by the window, times 100.

The command uses a cooperative three-second deadline and gives each provider at most one second to find files.
A file system call can finish after the deadline. The command selects up to 64 of the newest files it finds.
After a partial scan, these are the newest files found, not necessarily the newest overall.
Codex checks at most 14 day folders and 200 rollout files per day.
The command reads up to 256 KiB from each tail, with one larger attempt up to 2 MiB.
The total read budget is 16 MiB. A partial result exits 0.

Use `--claude-root` or `--codex-root` to set an absolute log root.
The command ignores `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. It has no `--kimi-root` flag.
It does not read or write the data folder. It starts no process and makes no network call.

## The data folder

The folder is the first of these that is set:

1. The flag `--data-dir`.
2. The variable `TOKENMETER_DATA_DIR` (an absolute path; a relative value is ignored).
3. On macOS: `~/Library/Application Support/tokenmeter`.
4. Elsewhere: `$XDG_STATE_HOME/tokenmeter` (an absolute path), or `~/.local/state/tokenmeter`.

tokenmeter makes the folder with mode 0700 and its files with mode 0600.
It refuses a folder that is a link, that belongs to another user, or that others can write to.
It also refuses a folder whose parent folder others can write to, unless the parent has the sticky bit (as `/tmp` has).
Then the code is `data_dir_unsafe`, and nothing is written.

The folder holds the token counts from 7 days before the start of the current month, in UTC. See "The horizon" in the section about the folder match.
It also holds the totals of each local day for the last 400 days (`days.json`). See "Days, weeks and months".
These files supply the saved quota data:

- `quota-latest.json` and `quota-YYYY-MM.jsonl` hold Claude and Codex quota values and samples.
- `refresh-state.json` holds the Codex refresh schedule. `codex-version.json` holds the key for a supported Codex executable.
- `limits-state.json` holds the Cursor, Gemini and Kimi attempt results and schedules. `provider-limits.json` holds their last valid windows.
- `limits-cursor-YYYY-MM.jsonl`, `limits-gemini-YYYY-MM.jsonl` and `limits-kimi-YYYY-MM.jsonl` hold limit samples. Cursor forecasts use the last valid snapshot, not the sample log.
- `agy-version.json` holds the key for a supported `agy` executable.
- `config.json` holds the refresh switches and the `repo_tags` switch.

`windows.json` holds synced task windows and open items. `made-tasks.json` holds session spans.
Each span has a SHA-256 digest of the log file path, a start time and a last time.
It also has the repo folder name or `null`, and a `frozen` mark that is `true` after the task is in the history.
Each span has 1 to 16 folder entries. Each entry has a folder key digest and the first and last row times for that folder.
The file can also hold one time, `heldFrom`, from the first `collect` that could not read the history.
`tasks.jsonl` holds up to 5,000 finished tasks. `tasks-archive.jsonl` holds older finished tasks in the same format.
Both files hold synced tasks and tasks from sessions. Each task has a label, tags, times, raw token counts and features.
An optional `models` field holds the raw counts by Claude or Codex model family.
Tags can include the saved repo name. For tasks from sessions, neither file stores the log path or session ID.
Only the newest 20,000 tasks count across both files. See [Task history limits](#task-history-limits).
`tasks-old-prices.jsonl` and `tasks-archive-old-prices.jsonl` are private copies from before a price conversion.
See [How to use an older tokenmeter](#how-to-use-an-older-tokenmeter) for restore steps.
`estimates-YYYY-MM.jsonl` and `provider-estimates-YYYY-MM.jsonl` hold estimates.
`ledger.json` stores the Claude parser revision in `rev`. If the revision is absent or older, `collect` reads that file again from the start.
`status.json` stores Codex raw log totals for today, the week, the month and each UTC date in `codex_raw`.
That field holds only dates and token counts. It does not appear in command output.
`account-usage.json` holds UTC dates and raw Codex account totals, the fetch time, and the last attempt time and result.
It also holds an executable key for the retry schedule, but no account ID.
A reply can have at most 100 rows. The file keeps 62 days through today and can also hold a row for tomorrow.
The folder holds folder keys, but no raw log file path, session ID or text from a session.
Made tasks can also keep a repo folder name. See [Tasks from sessions](#tasks-from-sessions).

## Store size

| File or output | Limit | Size basis |
|---|---:|---|
| `store.json` | 4 KiB | One version value and its JSON object. |
| `ledger.json` | 32 MiB | JSON wrapper plus the file entries. At 574 bytes per entry, 58,457 entries fit. |
| `buckets-YYYY-MM.json` | 40 MiB per month | JSON wrapper plus up to 2,976 slots (31 × 96) and the rows in each slot. |
| Dedupe files | 64 MiB per file | JSON wrapper plus the reply or event entries. At 625 bytes per entry, 107,374 entries fit. |
| `windows.json` | 4 MiB | JSON wrapper plus up to 500 windows and 500 open items. |
| `made-tasks.json` | 2 MiB | JSON wrapper plus up to 4,096 session spans, and up to 7,168 folder entries beyond the first of each span. |
| `tasks.jsonl` | 16 MiB | Up to 5,000 history lines, with one newline per entry. |
| `tasks-archive.jsonl` | 48 MiB | Up to 20,000 history lines, with one newline per entry. |
| `tasks-old-prices.jsonl` and `tasks-archive-old-prices.jsonl` | 64 MiB together | One copy of each history file, with the same limits as the original. |
| `status.json` | 1 MiB | Snapshot fields and report, with up to 200 model families. It has no period lists, rolling windows or limits list. |
| `days.json` | 8 MiB | JSON wrapper, route marks and up to 800 day rows. The size test fits 40 models, all route totals and 16 Devin prompt counts per day. |
| `status` and `usage` output | 950 KiB | Status fields, rolling windows and limits, plus the period rows that fit. See [The periods of status and usage](#the-periods-of-status-and-usage). |

For dedupe and ledger files, the entry width includes the key, value, quotes, colon and comma.
The size tests use maximum key and model lengths, a 200-character folder key and maximum safe integer sums.
Subtract the JSON wrapper size from the cap, add one byte for the absent final comma, and divide by the entry width.
Round down for the entry count. Shorter entries can fit in greater numbers.

For a bucket month, multiply the slot count by the row count per slot and the average row size.
For each route and slot, count one row per model and folder-key pair. Add the JSON wrapper and omit the final comma.
Each route and month can add 32 model names. Extra names count under `other`.
The size test uses 33 names with `other`, one route and one 200-character folder key in every slot.
With maximum-length model names and maximum sums, it uses 36,063,190 bytes, about 367 bytes per row.

Cursor uses one fixed folder key, `unknown`. A Cursor row uses at most `S + M + 27 + 4 × D` bytes.
`S` is the largest slot ID width. `M` is the model name width. `D` is the largest token sum width.
The 27 bytes include the route, folder key, zero 1-hour cache write and separators. The row size includes its final comma.
A UTC day can add 100,000 entries of at most 100,000,000 tokens per column. Use `D = 14` to bound each column sum.
For `B = S + 27 + 4 × D`, the Cursor rows in a 31-day month use at most `2,976 × (32 × (B + 64) + B + 5) + 22` bytes.
The 5 bytes are for `other`. The 22 bytes are for the JSON wrapper less the last comma.
Even at `S = 9`, the Cursor rows use less than 15 MiB of the 40 MiB bucket cap.

Bucket files stay in the data folder. A typical month adds about 1 MB.
Extra routes or folder keys can put a month over 40 MiB.
If a bucket file in the store horizon exceeds this cap, `collect` stops with `store_too_large` and does not update the store.
The normal scan can resume when that month leaves the horizon. It cannot recover rows from logs that no longer exist.

The store checks at most 1,000 names in the data folder.
`collect` keeps the dedupe files of the store horizon and of the month before it. Then rows do not count twice if the clock shows the next month for one pass.
A Codex row without a running total is an exception.
The ten-year size test uses 3 × 70 dedupe files, 12 × 10 bucket files and 17 other names, for 347 names.
The two price copies can add two names.

## Error and empty states

| State | JSON code | What it means |
|---|---|---|
| `tokenmeter` was not found | `not_installed` | A tool that calls tokenmeter reports this when the command is missing. tokenmeter itself never prints it. |
| Never collected | `not_collected` | Run `tokenmeter collect`. |
| Scan backlog | ok, `collect.state: counting` | The scan is not complete. This includes the one-time Claude re-read. `progress_pct` shows the progress. No period row is full and no rolling window is complete. |
| Damaged `tasks.jsonl` or `windows.json` | `store_corrupt` | `collect` saves tokens and new session spans where capture is possible. It freezes no task and leaves both task files unchanged. It then reports the error and exits with code 1. Restore a good copy of the damaged file, then run `collect`. Tasks that finished after that copy can be missing. |
| Refused `made-tasks.json` | ok, `made_store_refused` above 0 | `collect` still saves tokens but does not make or freeze session tasks. Move this file out of the data folder to clear the refusal. You lose the saved spans that have not frozen. Finished task history stays. |
| `made-tasks.json` cannot be saved | `internal_error` | The hint is `Could not save made-tasks.json.` `collect` saves nothing from this pass and exits with code 1. The next `collect` reads the same rows again. |
| A Claude or Codex log cannot be read | ok, with a `note` in the `collect` output | This applies only while `collect` makes tasks from sessions. A session task waits up to 24 hours after it closes. Then it finishes with the tokens that tokenmeter could read, and `made_incomplete` counts it. The note names no path. |
| `tasks-archive.jsonl` cannot be read | ok, with a `note` in `collect` and `estimate` | If a newer tokenmeter wrote it, update tokenmeter. For a repair, stop scheduled `collect` runs first. Follow [Repair the archive](#repair-the-archive). Until repair, only `tasks.jsonl` counts. It keeps up to 5,000 tasks. A task that falls out of that file is lost. `collect` makes session tasks only if `tasks.jsonl` and `windows.json` have no synced data. |
| Other damaged store file | `store_corrupt` | `collect` stops. Move the data folder away and run `collect` again. The counts come back from the logs. The task history does not. |
| Store newer than the program, except the archive | `store_newer` | A newer tokenmeter wrote the data. Update tokenmeter. If `windows.json` or `tasks.jsonl` is newer, `collect` can save tokens and session spans first. |
| Store file too large | `store_too_large` | A store file would pass its size limit. `collect` stops and writes nothing. Move the data folder away and run `collect` again. The counts come back from the logs. The task history does not. |
| Damaged, newer or oversize days file | ok, `periods: null`, `rolling: null` | `periods_error` and `rolling_error` show the same code. `limits` keeps subscriptions with a known quota window. With `gemini_limits` on, it also keeps Gemini, unless the last outcome is `missing` and there is no saved value. These rows have `use_d30: null`. The other fields stay. `collect` stops with the same code. Delete `days.json` to clear it. See [The periods of status and usage](#the-periods-of-status-and-usage). |
| Data folder unsafe | `data_dir_unsafe` | The folder is refused. See the section about the data folder. |
| No usable Claude quota | ok, `quota.source: none` | Neither saved window has a usable value. Run `record` or `statusline` from the Claude Code status line. |
| No usable Codex quota window | ok, `quota.unknown` | The window is `null`. `missing` means no saved window. `bad_shape` means invalid data. A window whose reset time has passed is `stale`. An invalid time or percent gives `out_of_range`. |
| Codex folder missing | ok, `root: root_missing` | No local Codex logs are available. |
| Codex account data absent, damaged or at least 24 hours old | ok, `source: logs` | `status` and `usage` use log totals. `account` and `subs.codex.account` are `null`. |
| No calibration | ok, `calibration: null` | Shares of the week are not ready yet. |
| Rough calibration | ok, `confidence: rough` | Shares are shown, with a low confidence. |
| Estimate fall-back | ok, `basis: wide` | No feature fit or pair fit beats the finished tasks of the same type, or all finished tasks. The range is wide and has a low confidence. |
| No estimate basis | ok, `basis: none` | Fewer than 3 finished tasks have a cost, the calibration is not ready, or the costs are too equal to score a range. |
| Estimate log damaged | ok, `estimate_log_damaged` above 0 | `collect` did not read a month file of the estimate log, or did not list the data folder in full. See the section about the estimate log for the steps that clear it. |
| Estimate log at the cap | ok, `estimate_log_at_cap` above 0 | A month file of the estimate log holds 1 MiB and takes no new line. See the section about the estimate log. |
| Another tokenmeter process holds the lock | `lock_held` | No data changed. Try again later. |
| A task history file changed during `collect` | `history_changed` | `collect` saves tokens but does not replace the changed file. No task is lost. The last snapshot stays. The next `collect` reads the new file. |
| Bad command, flag or input | `usage_error` | The exit code is 2. |
| Node older than 22.0 | `node_too_old` | Install a newer Node. |
| Unexpected failure | `internal_error` | No text of the failure is printed. |

An unknown Claude or Codex quota window has a reason in `quota.unknown`:
`missing`, `unsafe`, `too_large`, `bad_shape`, `out_of_range`, `stale`, `absent`, `bad_percent` or `bad_reset`.
Show `?` for an unknown window.
If the latest file has no Codex section, both Codex windows show `missing`, even if the snapshot has a quota.
A Codex five-hour sample taken more than 5 hours and 5 minutes before its reset gives `out_of_range`.

## What it counts

Only the `five_hour` and `seven_day` windows of the status line count.
Model-scoped weekly limits (Opus, Sonnet) and Claude Desktop transcripts do not.

The Claude quota comes from the status line, with `record` or `statusline`.
`collect` reads Claude `.jsonl` transcripts and Codex `rollout-*.jsonl` session logs at the roots listed above.
It gets Codex quota from the session logs. The [refresh](#provider-limits-and-refresh) can also read current limits from Codex.
`status` and `usage` read the quotas for both subscriptions from `quota-latest.json` when they run. They do not use the quotas in the snapshot.
The Codex subscription's `quota.source` is `appserver` if at least one known window came from the app-server.
If all known windows came from the logs, the source is `rollouts`. If neither window is known, it is `none`.
Use `limits` for the source of each window.

The subscription forecast uses the latest usable seven-day reading. `limits` also has a five-hour forecast for Codex, but not for Claude.
`burn_pct_per_h` is the percent used, divided by the hours from the window start to the sample time.
`runs_out_at` and `at_reset_pct` use the same burn and sample. `basis` is `latest sample`.
`forecast.at` is the sample time, in milliseconds. It is the last time tokenmeter saw the percent.
If the sample is in the first 3 percent of the window, the forecast is `null`.
`runs_out_at` is `null` if the forecast does not reach the limit by the reset.

A token count has five columns: input, cache write (5 minutes), cache write (1 hour), cache read and output.
A raw total adds these columns without weights. A message that appears twice in the logs counts once.

### Model prices

For Claude and Codex, `weighted` applies the listed price of each model to each token column.
One million weighted tokens represent 4 USD on Claude or 50 credits on Codex. These units do not change with the price table.
Claude cache writes cost 1.25 times the model input price for 5 minutes and 2 times that price for 1 hour.
Codex cache writes use the model input price. Other routes keep the five weights 1, 1.25, 2, 0.1 and 5.

In our data, Claude weighted counts fall by about a third. The latest Opus cache reads get half the previous weight.
Sonnet and Haiku also cost less than Opus. The change depends on which models you use.
Raw counts do not change, but finished tasks can show a different percent of the week.

The price table ships with tokenmeter. It does not fetch prices. Fast mode and long Haiku prompts use the standard rates.
If a model is not listed, tokenmeter uses the latest listed version in its line that is not newer than the model.
If it finds none, it uses the oldest in that line. If the model gives no version, it uses the latest.
If the line or model is unknown, it uses the route reference price: Opus 5.6 for Claude, or GPT-6.2 Sol for Codex.
The same reference applies to tokens without a saved model.

The Codex rate card is not proven to match the week limit. Sums of weighted Claude and Codex tokens only set an order.
USD and credits do not have a common unit. A price table change also changes weighted totals for past periods.

### Proxy and Codex cache counts

A local proxy can record replies from other models, such as Kimi, Together or Gemini, in a Claude log.
An assistant row with a valid `requestId` counts as Claude, even if its model starts with `gpt-`.
Without `requestId`, an ID that starts with `resp_` and a model that starts with `gpt-` count as Codex.
Other rows without `requestId` can count as `proxy` if the ID and model name are valid.
The model name must not start with `claude-` or `gpt-`, and must not be `other`.
For these proxy rows, `collect` skips shared IDs such as `msg_codex` as `shared_id`.
It skips names of more than 64 characters as `bad_model`. A native row with a long model name counts under `other`.
It skips IDs that start with `msg_cursor_` as `cursor_route`. The Cursor usage log supplies the count instead.
It skips IDs that start with `msg_devin_` as `devin_route`. The Devin usage log supplies the count instead.

Within the store horizon, a proxy reply counts once across adjacent UTC dates. The earliest slot and the largest output apply.
A copy two or more UTC dates after the earliest row can count again.
If a proxy reports cache reads as input, tokenmeter prices those tokens as input.
For proxy replies that count as Codex, this can affect task shares and Codex calibration.

A Codex event can state a cache write in `cache_write_input_tokens`.
tokenmeter moves that amount from the input column to the cache write (5 minutes) column.
It moves at most the input that the cache did not serve, so the raw total does not change.
A missing value counts as 0.
A value that is not a valid token count also counts as 0.
Then `collect` counts the event in `codex_cache_invalid`, and the event stays.
Codex rollout events have no 1-hour cache write. That column is 0 for these events.
A Claude-format Codex reply can report a 1-hour cache write. These tokens use the Codex model input price.
A Codex row that predates the cache write split keeps its raw columns. tokenmeter does not count it again.

### Cursor through subswitch

`collect` reads Cursor usage from subswitch 0.10.0 or newer. It adds tokens by model and local day.
A model name with other characters than letters, digits, `.`, `_` and `-` counts as `other`. The output also shows such a name from an older version as `other`.
The root is `--cursor-root` if set. Otherwise it is `$XDG_CACHE_HOME/subswitch/cursor-usage` if `XDG_CACHE_HOME` is absolute.
The default is `~/.cache/subswitch/cursor-usage`. A relative `XDG_CACHE_HOME` has no effect.
Use folders that you own for the root, its parent and each port.
These folders must not be links or allow group or other writes.
`doctor` shows the current Cursor root state in `roots.cursor`. If the root is missing, `collect` has no Cursor source.

Before the first `collect` after the upgrade, run `tokenmeter doctor`.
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

### Devin through Subswitch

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

Versions up to 0.14.0 count Devin replies in Claude logs as `proxy` use. That use stays there.
To prevent a double count, records from a UTC date that has such stored replies add no Devin tokens. Their prompts count.
`collect` counts these records in `devin_stored_reply`, and `uncounted` is `true`.
For a date before the store horizon, only a stored `proxy` row with the same model name has this effect.
Update tokenmeter before you use the Devin route.

A Devin reply with no record does not count. Devin tokens do not count toward tasks.

### Direct Kimi use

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

## Tasks and tags

A task is a window of time in some folders.
`tokenmeter tasks sync` reads this JSON from stdin:

```json
{
  "windows": [
    {"label": "T-1", "start": "2026-11-03T07:00:00Z", "end": "2026-11-03T09:00:00Z",
     "match": {"folders": ["/work/alpha"]}, "tags": {"type": "feature"}, "features": {"size": 120}}
  ],
  "open": [{"key": "I-1", "tags": {"type": "feature"}, "features": {"size": 150}}]
}
```

A window without `end` is open. Folder paths become keys at once. No path is stored.
`tasks sync` replaces only windows and open items without a source.
`tasks sync-source <name>` takes the same JSON and replaces only the windows and open items of that source.
Send the full list for that source each time. Use `{}` to remove all its windows and open items.
Send each finished window until it falls outside the store horizon: the current month and the 7 days before it.
Use distinct task labels and item keys across sources so that estimates and task history can tell them apart.

Labels, keys, source names, tag names and tag values use 1 to 64 ASCII letters, digits or `. _ : -`.
Do not use these flag names as source names: `--data-dir`, `--claude-root`, `--codex-root`, `--cursor-root`,
`--week-start`, `--backfill-ms`, `--min-age` and `--format`. `--help` and `-h` print the help there.
A plain sync counts refused entries and stores the rest. A named sync refuses the whole input if any entry or feature is refused.
The combined store accepts at most 500 windows and 500 open items. A sync over a combined limit makes no change.
Both sync commands use the same store lock as `collect`. If the lock is busy, they report `lock_held` and make no change.
Use the same version of tokenmeter for all sync commands. Versions before source sync can remove sourced entries with a plain sync.

Give each task a `type` tag, for example `feature`, `bug` or `docs`.
A task can also carry features, which are numbers. See "Features".
An open item can carry a `stage` tag, the work stage of the item, for example `issue`, `plan` or `review`.
`collect` stores the stage in the estimate log, and the self-check shows its numbers for each stage.
See "The estimate log and the self-check".
`tokenmeter estimate` reads `{"items": [{"key": "I-1", "tags": {"type": "feature"}, "features": {"size": 150}}]}` from stdin.
It uses the type and the features to find similar tasks. See "The estimate".
Set `subscription` to a provider ID to select it. The default is `claude`.
The accepted IDs are `claude`, `codex`, `proxy`, `cursor`, `gemini`, `kimi`, `devin`, `together` and `proxy_other`.
Claude and Codex keep the transcript estimate shape. Other IDs return the provider estimate shape in `estimates`.
A provider with no estimate data returns `basis: "none"` and a reason.
If `estimate` cannot read `tasks-archive.jsonl`, it uses only `tasks.jsonl` and adds a `note` to the result for any provider.

A task or item can have a `project` tag, for example `"tags": {"project": "alpha"}`.
If it has no `project` tag, tokenmeter uses its `repo` tag. If it has both, `project` wins.
Tag names and values are case-sensitive.
For synced tasks and `estimate` items, tokenmeter takes the project only from the tags that you send.
For made tasks, tokenmeter can use the folder name of the main repo as the `repo` tag.
An item with neither tag uses only the shared candidates.

Choose a short, neutral value. tokenmeter keeps project values in task history, `status.json` and the estimate log.
No command removes a project value from these records on its own.
For transcript estimates, `estimate` output and `status.json` can show `guide_pct`.
This field has up to 3 past costs of the same project, without task labels.

### Tasks from sessions

`collect` makes tasks from Claude and Codex sessions only.
A Claude session and its subagents share one task. Each Codex session file is separate.
A task needs a row with a folder. A quiet hour ends the task. Later rows start a new task.
If a pass finds rows from more than one hour before a saved span, they make their own task.
A session that changes its folder stays one task. The task keeps each folder that the session used, up to 16.
If two sessions use the same folder in the same 15-minute slot, they split the rows of that folder evenly.
A task shares a folder only from its first row to its last row in that folder.
If the session returns to a folder, the task also shares the time between visits.
While a task is open, the folder of the last row stays open.
A Codex file that `collect` had already read past its first row before the update does not make a task.

Each made task has a label that starts with `made:` and a `made` tag with value `1`.
`tasks sync`, `tasks sync-source` and `estimate` refuse that prefix in labels or item keys.
They also refuse the `made` tag in input.

`collect` makes session tasks only if `windows.json` has no window or open item.
A synced task in either readable history file also prevents new session tasks.
If the first sync adds data, the next `collect` makes no session tasks and clears the saved session spans.
Frozen made tasks stay in the history. A sync of past windows can count the same tokens in task history twice.
This can occur only back to the store horizon: 7 days before the start of the current month, in UTC.
If an empty sync leaves no synced data, `collect` still makes tasks.
If you stop sync, remove the synced windows and open items with the same sync commands that supplied them.
Saved synced tasks still prevent new session tasks. It can take up to 20,000 newer finished tasks to replace them.
This does not happen by itself if no more tasks can finish.

Use `tokenmeter estimate` to use this history. Send an item with a `repo` tag that matches the saved name.
Use the `claude` or `codex` subscription. A made-task estimate gives the cost of one session in that repo.

#### The saved repo folder name

For a made task, tokenmeter can save the folder name of the main repository.
It changes each character outside `A-Z a-z 0-9 . _ -` to `-` and keeps at most 64 characters.
It saves no path, branch, remote address or session ID for this lookup.

- The lookup works only for repos inside your home folder. It reads only `.git` entries, never `.git/config`.
- A linked worktree gets the name of its main repo. It gets no name if group or other can write its `.git` file.
- The main repo must have a real `.git` folder that you own. If not, the linked worktree gets no name.
- A linked worktree of a bare repo or of a submodule gets no name if its `.git` file has an absolute path.
- If the `.git` file has a relative `gitdir` path, the linked worktree gets its own folder name.
- Two repos with the same saved name count as one for estimates.
- Two folder paths can give the same folder key, for example `/work/a-b` and `/work/a/b`. Then both can get the repo name that tokenmeter found first.
- On macOS, a scheduled `collect` can cause a permission prompt. If macOS blocks the lookup, the task gets no repo name.

`made-tasks.json` keeps the name in `repo`.
`tasks.jsonl`, `tasks-archive.jsonl` and `status.json` keep it in `tags.repo`. The two price copies can also hold it.
A made label can also hold the first 40 characters of the name.
If a project range wins, `status.json` and `estimates-YYYY-MM.jsonl` can keep it in `basis_project`.
`status`, `usage` and `tasks` print the task tag and label.
`status`, `usage` and `estimate` can print the name in `basis_project`.
The name stays on this machine. No tokenmeter command sends it out. A tool that reads the output can read the name.

Run `tokenmeter config repo_tags off` to stop repo tags on new session spans.
`off` does not remove names that tokenmeter saved before.
To remove them, stop any scheduled `collect`. Let any current pass finish.
Move `made-tasks.json`, `tasks.jsonl`, `tasks-archive.jsonl`, `tasks-old-prices.jsonl`, `tasks-archive-old-prices.jsonl`, `status.json` and all `estimates-YYYY-MM.jsonl` files out of the data folder.
You lose saved session spans, all finished task history and the past ranges for the self-check.
Run `collect` again to rebuild the snapshot. Token counts stay in the data folder.

`collect` reports these counts. `doctor` shows the counts from the last snapshot:

- `made_new`: new saved spans.
- `made_skipped`: spans that did not fit the capture or label limits, that expired before they finished, or that began one hour or less before a saved span.
- `made_folder_skipped`: rows whose folder did not fit in the folder list of the span. The span still includes the time of the row.
- `made_incomplete`: tasks that finished after the 24-hour wait while a Claude or Codex scan was not complete.
- `made_store_refused`: the session store was damaged, newer or over a size limit.
- `tasks_archive_refused`: 1 if `collect` could not read `tasks-archive.jsonl`, otherwise 0. Old snapshots without this field read as 0.
- `tasks_unpriced`: finished tasks that count in history and still lack a model split for some Claude or Codex use.
  An empty split counts as present. Old snapshots without this field read as 0.
- `repo_found`: lookups that found a name, including cache hits.
- `repo_none`: lookups that found no usable repo.
- `repo_refused`: lookups that did not pass a check.
- `repo_skipped`: lookups that reached a network root, the scan time limit or the lookup cap.

### Features

A feature is a name and a number.
Send features in the `features` object of a window or an open item.
`tokenmeter estimate` takes them in its items in the same way.
A window, an item and a finished task each keep at most 16 features.

- A name has 1 to 16 characters. It starts with a lower-case letter. The other characters are lower-case letters, digits or `_`.
- The names `elapsed_hours`, `constructor`, `type`, `all`, `none` and `spent` are reserved. tokenmeter refuses them.
  The last four are basis names of the estimate (see "The estimate"), so no feature can take them.
  A stored window, item or task that already has a feature `spent` stays. tokenmeter reads it without that feature and counts it in `features_refused`.
  The freeze drops the feature from the task history.
  A line of the estimate log that holds the feature `spent` is not valid any more. See "The estimate log and the self-check".
- A value is a finite number from 0 to 1e12. tokenmeter keeps it to six decimal places.

tokenmeter refuses a bad feature alone and counts it. The window, the item or the task stays.
A good feature after the 16th is refused too. A `features` value that is not an object counts as one refused feature.
Three counts show refused features. Each command shows its own count:

- `tokenmeter tasks sync` shows `refused.features`. It counts the bad features in the windows and the open items of that input.
- `tokenmeter estimate` shows `refused_features`, next to `refused`. It counts the bad features in the items of that input. `refused` counts the items that are refused.
- `collect` shows `features_refused` in `counters`. It counts bad features in stored windows, open items and each readable task history file that the pass leaves unchanged. A rewrite removes bad features and clears that file's count. This number is for one `collect`. It is not a total over time. `doctor` shows the number of the last `collect`.

`tasks sync` and `estimate` do not count the features of an item or a window that they refuse or that repeats an earlier one.
`tasks sync` stores only good features. So after a normal sync, `features_refused` is 0. It is more than 0 only when a stored file holds a bad feature.
A user who reads `features_refused` alone does not see the bad features that `tasks sync` or `estimate` refused.
A window or a task line that has no `features` reads as having none. This is true for data that an older tokenmeter wrote.

### The estimate

The estimate learns from the finished tasks. It uses their weighted tokens of the Claude week.
`collect` and `tokenmeter estimate` use the same rules.
A candidate is one way to predict the cost of an item:

- A feature fit: a line from one feature to the cost. It needs 8 finished tasks that carry the feature.
  The selector scores at most 16 feature names. It takes the names with the most tasks, and the ties go by name.
- A pair fit: a plane from two features to the cost. It needs 40 finished tasks that carry both features.
  It counts only when it beats both single fits by at least 5 percent.
  The selector makes pairs only from the 3 best single fits.
- Type: the finished tasks of the same type as the item. It needs 3 of them.
- All: all finished tasks. It needs 3.
- None: no candidate gives a range.

A fit works on the log of the cost and the log of 1 plus the feature value.
An item can use a candidate only when it has the features or the type that the candidate needs.

A finished task that cost less than 0.1 percent of the week is under the floor. It stays out of the fits.
The floor is a part of the week, so it moves when the size of the week changes. A task near it can enter or leave the fits.
With fewer than 3 finished tasks at or over the floor, every item gets the basis `none`, unless it is on the `spent` basis.
The project range ends, the `spent` basis and the queue use no floor.
The self-check does not score a task under the floor. It counts these tasks apart.

The selector scores each candidate with leave-one-out.
For each finished task, it predicts the cost from the other tasks.
The score is the median error of the candidate, divided by the median error of all on the same tasks.
The item takes the candidate with the lowest score that can give it a range.
If two scores are equal, the simpler candidate wins: all, then type, then a feature fit, then a pair fit.
The score does not measure the ends of a range. So a feature fit or a pair fit must also pass the range rules below.

The shared range aims to hold the cost of 8 of 10 new tasks at or over the floor. It uses walk-forward errors from past tasks.
The range does not aim at a task that ends under the floor. Such a task falls below the low end in most cases.

- Each candidate tries at most 100 targets, the tasks with the most recent start times that match that candidate.
  For each target, the candidate learns only from tasks that ended at least 1 hour before the target started.
  The targets and these earlier tasks must meet the current fit floor. A task below the floor gives no error.
  A task without valid start and end times cannot give an error or enter an earlier fit.
- An error is the actual log cost minus the predicted log cost.
  With enough errors, the candidate shifts its current log cost prediction by two errors in sorted order.
  Type and all need at least 20 errors. A feature fit or a pair fit needs at least 50.
  For `n` errors, take the errors at ranks `floor((n + 1) / 10)` and `ceil(9 * (n + 1) / 10)`, from rank 1.
- If the errors of a type candidate cannot give a range, it tries the `all` errors with the same prediction.
  This fallback also needs at least 20 errors. The estimate reads `wide` and keeps its candidate name.
- A feature fit or a pair fit has no fallback. It gives a range only from its own errors.
  That range must also be narrower than the range that the item gets from type or all.
  The comparison uses the factor between the high end and the low end, and the type or all candidate with the lowest score.
  If the fit fails one of these rules, it gives the item no range. The item then takes the next candidate that gives it a range.
  This is type or all in most cases. It can be another fit that passes the rules, or the project range.
  If no type or all candidate gives the item a range, the fit keeps its range: from its own errors, or from the cold-start rule.
- If no candidate has enough errors, each candidate uses the cold-start rule. The two rules for a feature fit or a pair fit do not apply then.
  For type and all, the ends are the 10th and 90th percentiles of the costs of the group.
  For feature and pair fits, the prediction shifts by the same ranks of the leave-one-out errors.
  With fewer than 9 tasks, each end moves outward by half the size of its extreme error.
  A type or all candidate also uses this rule when neither set of errors gives it a range.

A project needs at least 9 finished tasks at or over the floor for its own range.
The selector tries at most 8 projects: those with the most fit tasks, with ties by name.

The gate compares leave-one-out scores on the same project tasks.
A shared candidate enters the gate if it covers at least 9 project fit tasks and both scores are valid.
At least one shared candidate must enter the gate.
The project score must be at most 90% of each such shared score. Otherwise the shared candidates stay.
A shared feature or pair fit that beats the project score on the tasks it covers stays where it applies.

The project range uses the costs of all its finished tasks with a cost, even below the floor.
For `m` such tasks, take the costs at ranks `floor((m + 1) / 10)` and `ceil(9 * (m + 1) / 10)`, from rank 1.
Both ends must be finite. The low end must be positive and no greater than the high end.

For the typical and budget costs, blend the fit tasks of the project with all fit tasks.
With `n` project fit tasks, give the project group weight `n / (n + 9)` and the shared group the rest.
Each group splits its weight evenly among its tasks.
Clamp the weighted 50th and 80th percentiles into the range. The budget is at least the typical cost.

The 80% rank rule applies only to items on the project basis. A kept fit uses its own range and follows the same range rules.
The rank rule does not account for the gate or changes in task costs over time.
The `spent` basis and the queue sum stay shared.

A repo shift applies to a shared walk-forward range if the repo has at least 9 finished fit tasks.
Here, the repo is the `project` tag, or the `repo` tag if there is no `project` tag.
The rule uses the pool that set the range. The pool has errors from at most the 100 newest targets for its candidate.
The offset is the mean of the repo errors minus the pool median, times `n / (n + 9)`.
Here, `n` counts the repo errors in that pool.
The factor is `exp(offset)`, limited to the interval from 0.5 to 2.
The same factor applies to both ends, the typical cost and the budget.
The ratio between the ends does not change. No estimate field shows the shift.

A project range, a kept fit, a `spent` range and a cold-start range do not shift.
An item without a repo tag or project tag does not shift. A repo with no error in the pool does not shift.
If the offset or shifted range is invalid, the range stays the same.
The shift uses only task history, not the self-check or the estimate log. Codex uses the same rule.

A fit does not predict outside the feature values that it learned from.
When a feature value of an item is above the largest or under the smallest value of the finished tasks of the fit, the range is the range at that largest or smallest value.
A pair does this for each of its two features.
The typical cost and the budget cost (see below) are the ones at that value too.
The range then reads rough: its basis word is `wide`, and `basis_name` and both ends stay.
A value equal to the largest or smallest value is not clamped.
The estimate log keeps the basis of the fit. A clamp alone writes no new line.

The basis word says how much to trust the range:

- `similar`: a feature fit or a pair fit that is not rough.
- `wide`: type, all, a project range, `spent` or a rough range. The range has low confidence.
  An open range, a range with a clamp or a type range that uses the `all` fallback is rough.
  The log keeps the candidate basis for these rough ranges.
- `none`: no basis. The estimate has no range.

An item that has not started keeps a wide range: the signals at intake are weak.

`basis_name` says what the range rests on. It is a feature name, two feature names with `+` between them for a pair, `type`, `all`, `spent` or `none`.
In a snapshot that an older tokenmeter wrote, `basis_name` is `null` until the next `collect`.
A tool that maps `basis_name` to its own words shows its default word for `spent` until it learns the name.

An estimate with a basis has these fields, in this order, after `key`, `subscription`, `basis` and `basis_name`:

- `low_pct` and `high_pct`: the range, in percent of the week.
- `raw_low` and `raw_high`: the same range in raw tokens.
  The raw range is the weighted range times the median raw tokens for each weighted token of the finished tasks of the candidate.
  So the two ranges have the same factor between their ends.
  For a project range, the median uses all project tasks with a cost. For `spent`, it uses all finished tasks.
  In a snapshot that an older tokenmeter wrote, `raw_low` and `raw_high` are `null` until the next `collect`.
- `count`: the number of finished tasks in the basis. A shared range counts fit tasks, not errors.
  A project range counts only the fit tasks of the project.
- `typical_pct`: the typical cost, in percent of the week.
  For a shared walk-forward range, the prediction shifts by the median of the errors that set the range.
  For a cold-start type or all range, or for `spent`, it is the median of the costs of the basis.
  For a cold-start feature or pair fit, the prediction shifts by the median leave-one-out error.
- `budget_pct`: the cost to plan with, in percent of the week. It uses the 80th percentile instead of the 50th.
- `guide_pct`: up to 3 past costs of the same repo, in percent of the week. Use them as a guide, not as a more accurate estimate.
  The costs come from tasks at or above the fit floor. A task with a label that matches an open item key does not qualify.
  For a single feature fit, the closest values of `log(1 + feature)` come first.
  If fewer than 3 tasks have that feature, the newest other tasks fill the list.
  Other models use the newest tasks first. Ties go by end time (newest first), then label, then order in the history.
  The value is `null` if no past cost qualifies. An absent or invalid guide in a snapshot also reads as `null`.
- `basis_project`: the project value when the estimate uses the project range. Then `basis` is `wide` and `basis_name` is `all`.
  This field is `null` for a shared range, a kept fit or `spent`. tokenmeter reads an absent snapshot field as `null`.

So `low_pct`, `typical_pct`, `budget_pct` and `high_pct` are in this order, from the least to the most.
An open range (see below) has `null` for `high_pct`, `raw_high`, `typical_pct` and `budget_pct`.
In a snapshot that an older tokenmeter wrote, `typical_pct` and `budget_pct` are `null` until the next `collect`.
An estimate with no basis has none of these fields.

In `status`, a running item has a low end rule.
Its open window has the key of the item as its label.
The low end of the range is never below the weighted tokens that this window used so far.
When the item has used more than the high end, the range is open.
Then `high_pct` and `raw_high` are `null`, and `low_pct` is the cost so far: read it as `low_pct` and more, for example `19%+`.
An open range reads rough: its basis word is `wide`, also on a feature fit or a pair fit.
`basis_name` keeps the name of the basis.
The estimate log keeps the basis of the fit, so an item that runs past its range writes no new line.
`tokenmeter estimate` does not use the cost of an open window, so it has no low end rule.

When a running item has used 0.5 percent of the week or more, it takes the `spent` basis instead of any other.
Its range is the 10th to 90th percentile of the costs of the finished tasks that cost at least as much as the item has used.
`typical_pct` and `budget_pct` are the median and the 80th percentile of the same costs, and `count` is their number.
The 0.1 percent floor does not apply to these tasks.
With fewer than 5 such tasks the range is open from the cost so far, as above.
The rule needs at least one finished task. With none, the item has no basis.
`basis_name` is `spent`, and the basis word is `wide`.
Under 0.5 percent, the low end rule above holds.

The rule has no memory. It reads the cost so far and nothing else.
So an item can leave the `spent` basis when the size of the week grows, and a new window with the same key starts its cost so far again.
`collect` writes one log line for each change of the basis. A larger cost so far on the `spent` basis writes no new line.
`tokenmeter estimate` never shows this basis.

### The queue

`status` shows `queue` in `data`, right after `pool`. It is the sum of the costs of the open items, in percent of the week:
`{"count":3,"expected_pct":12,"low_pct":8,"high_pct":18,"likely_low_pct":10,"likely_high_pct":14,"spent_pct":2}`.

- `count`: the number of open items, from 0 to 500.
- `expected_pct`: the sum of the mean costs of the items.
  The mean cost of an item is the mean of the costs that it draws from (see below).
  An item that counts as its cost so far adds that cost.
- `low_pct` and `high_pct`: the 10th and the 90th percentile of the drawn sums.
- `likely_low_pct` and `likely_high_pct`: the 25th and the 75th percentile of the same sums. They lie inside `low_pct` and `high_pct`.
- `spent_pct`: the sum of the costs so far of the items.

The queue draws 4000 sums. In each draw, every open item takes the cost of one finished task, and the draw adds the costs.
An item with no cost so far takes any finished task that has a cost.
A running item takes one of the finished tasks that cost at least as much as the item has used.
When fewer than 5 finished tasks cost that much, the item counts as its cost so far and takes no draw.
The draws use a fixed generator with a fixed start. So the same input always gives the same numbers.
The queue uses no floor: every finished task that has a cost counts.

`queue` includes all stored open items, with or without a source.
`queue_by_source` lists one row for each named source with open items, in source name order.
Each row adds `source` to the same fields as `queue`, but counts only that source's open items.
An item's cost so far comes only from windows of the same source, also in the total queue.
If a snapshot has a repeated source or an invalid row, `status` omits that source and keeps the other rows.
The six sums can be `null`. With no named sources or with an older snapshot, the list is empty.
The queues reflect the last `collect`.

- With no open item, `count` is 0 and every sum is 0.
- When the size of the week is not known, or fewer than 3 finished tasks have a cost, `count` stays and the six sums are `null`.
- With more than 500 open items, `queue` is `null`.
- In a snapshot that an older tokenmeter wrote, `queue` is `null`. So is a `queue` that is not valid.
  A `queue` that is not valid does not make the store corrupt.

### The folder match

A folder key is a folder path with each character other than a letter or a digit changed to `-`.
The key keeps at most the first 200 characters of the path.
A token row goes to the windows on its longest existing folder key.
A key exists when a window in use holds it. That window comes from a sync or from a made task, but never both.
The key of the row itself is the longest. If no window holds it, the longest key that is the start of the row key and ends before a `-` wins.
So a real subfolder still matches its parent if no window holds the key of the subfolder.
Only the windows on that key that cover the time of the row get the row. Several of them split it evenly.
If none covers the time, nobody gets the row. A shorter key is never a second choice.

These limits are known. tokenmeter does not fix them:

- Folder collisions. Two different paths can give one key. For example, `/work/a-b` and `/work/a/b` both give `-work-a-b`.
  The rows of both folders merge. The key rule stays the same.
  `tokenmeter tasks sync` warns when two different paths of one sync give one key.
  Only the windows that it stores count: the open ones, and the ones that ended inside the horizon.
  tokenmeter cleans each path first (`.`, `..`, a double `/` and a trailing `/`). Two paths that are equal after that are one path.
  The warning is in the `collisions` field of the JSON output:
  `"collisions": {"keys": 1, "windows": ["T-1", "T-2"]}`.
  `keys` is the number of keys that 2 or more different paths gave. `windows` holds the labels of the windows that hold such a key.
  With no collision, it is `{"keys": 0, "windows": []}`.
  With a collision, `tasks sync` also writes one line to stderr, and the exit code stays 0:
  `tokenmeter: warning: 1 folder key comes from 2 or more different paths (windows T-1, T-2). Their rows merge. See "The folder match" in the README.`
  The output holds no path and no key.
  Only `tasks sync` warns. `status` and the other commands show no warning, because no path is stored.
  tokenmeter cannot see a collision between a folder of the logs and a folder of the sync, because it changes the folder of a log row to a key at once and keeps no path.
  So it does not warn when a log folder `/work/a-b` merges with a sync folder `/work/a/b`.
  A row of the sibling folder `/work/p1-x` goes to a window on `/work/p1`, when no window holds the key `-work-p1-x`.
  When a window holds that key, it takes the rows of the real subfolder `/work/p1/x` as well. tokenmeter gives no warning for these two cases.
- The 200-character cut. Two paths with the same first 200 characters give one key.
  A folder deeper than 200 characters matches the cut key.
- The horizon. tokenmeter keeps token rows from 7 days before the start of the current month, in UTC.
  A task that began before that day counts only the rows after it.
  `tokenmeter tasks sync` drops a window that ended before the horizon.

### Frozen tasks

`collect` freezes a synced task once, more than 1 hour after its end, and only if the scan has no backlog.
A made task can freeze after more than 1 hour without a new row. It also needs a complete scan of the Claude and Codex logs.
If that scan has no backlog but is not complete, the task waits up to 24 hours after it closes. Then it freezes with the tokens that tokenmeter could read.
Rows that become readable after that can start a new task. Kimi and Cursor logs never delay a made task.
A made task that has not frozen stays until its last row is before the UTC month that holds the start of the horizon.
The history keeps the raw totals, model counts that fit, and features of the task at that time.
Invalid model data is ignored. Invalid raw totals still make the file unreadable.
Each read uses the current price table. It does not change the raw totals.
If a late session shares a slot with a frozen session, its saved cost cannot include tokens that already froze.
The freeze waits until the one-time re-read is complete.
A feature that you send after the freeze does not reach the frozen task. There is no command to unfreeze it.

#### Price conversion of old tasks

When the scan permits conversion, `collect` uses the mix of models from the local days of each task.
It updates a Claude or Codex route only if it lacks a valid split and the saved days give a named model.
It adds `models_from: "days"` to that task. The day mix is an estimate, not the models known to have run for the task.
Tasks outside the 400-day store, or without a usable day mix, keep the reference rates until a split is available.
If `collect` can freeze tasks, a complete scan can convert any eligible task.
If logs remain in the queue or the Claude or Codex log scan is incomplete, conversion has a date limit.
Only tasks that end before the local day of the scan horizon can convert.
If the pass cannot freeze tasks, no task converts.
While tasks wait because the scan is incomplete, the `note` in `collect` shows why and how many wait for a price update.
A damaged `made-tasks.json` also stops the conversion if tokenmeter makes the tasks from sessions. A complete scan then gives no `note`,
but `made_store_refused` is above 0. For the repair, see [Error and empty states](#error-and-empty-states).
An unreadable archive stays unchanged.

Before conversion writes either history file, `collect` makes a mode 0600 copy of each existing history file it will write.
It does not replace a copy. The data folder must support hard links.
If it cannot make or use the copies, it skips the conversion and adds a `note`. An ordinary freeze can still proceed.
A failed conversion write can add a `note` that the pass used the history on disk.
If a pass stops after a partial write, the next eligible pass tries the routes that still lack a split.
Tokenmeter does not read the contents of the copies. You can move or delete them.

### Task history limits

If a freeze would put more than 5,000 tasks in `tasks.jsonl`, `collect` moves older tasks to `tasks-archive.jsonl`.
It leaves up to 4,000 tasks in `tasks.jsonl`. Tasks with the same label and start can move together.
It writes the archive first. If the pass stops before the second write, a moved task can be in both files but counts once.

Only the newest 20,000 tasks across both files count. The newest 5,000 stay at any age.
`collect` removes tasks outside the newest 5,000 if they ended more than 400 whole UTC days ago.
This age rule applies only when `collect` can freeze tasks. A read alone does not remove old tasks.
If the clock is far ahead, `collect` can remove tasks too soon.
Between archive writes, the files can hold about 21,000 tasks. Only the newest 20,000 count.

`doctor` shows the total in `tasks.finished`. It shows the number of lines read from the archive in `tasks.archive.finished`.
`tasks.archive.error` is `store_corrupt` or `store_newer` if tokenmeter cannot read the archive, and `null` otherwise.
A missing archive looks like an empty one. tokenmeter has no record that a missing archive existed.
A restored file can keep a mode other than 0600 until tokenmeter writes that file again.

- **If the archive cannot be read:** tokenmeter leaves it unchanged and adds no tasks to it. Stop scheduled `collect` runs before a repair. Follow [Repair the archive](#repair-the-archive). After a repair, both files count again. If either file then has a synced task, no new session tasks can start. Session tasks that already froze stay.
- **If an unseen synced task and a session task cover the same work:** both can count the same tokens after a repair. This can occur if about 4,000 newer tasks fit in the store horizon. It can also occur if two synced tasks with the same label and start moved together and sync then stopped.
- **If a session gets its first repo name during an archive outage:** a late log line can change the task label. If the task freezes again, it can count twice after a repair.
- **If just one of two tasks freezes again during an archive outage:** it can hide the other task after a repair. This can occur if the two tasks have the same label and start and only the other task remains in the archive.
- **If two tasks in the archive have the same label, start and end:** one can be lost after an archive repair. This can occur if one froze again with a different cost while tokenmeter could not read the archive. At the next archive write, the wrong task can be removed. The count stays correct, but one estimate sample has the wrong cost.
- **If an archived task freezes again after its bucket month leaves the store horizon:** its new cost can be too low. After an archive repair, the new copy counts once and its cost is used. This can occur if about 4,000 newer tasks finish in about eight days.
- **If a pass stops between history writes:** the history can have one fewer task than the 5,000 it would usually keep. This can occur at the age limit if sync withdraws the new task before the next pass.
- **If a pass pauses for at least 120 seconds after its last checks and before the archive write:** another pass can write a newer archive. When the older pass resumes, it can replace that archive and lose moved tasks. This is very improbable, but can occur if the Mac sleeps at that moment.
- **If you change a history file after the last check and before the write:** the same small gap applies. Stop scheduled `collect` runs before you repair the archive.
- **If two tasks with the same label and start end at the same time:** a move to the archive can change their order. A tie can then give a different example task.

### Repair the archive

If `doctor` shows `tasks.archive.error: store_newer`, update tokenmeter. Do not repair the archive.

1. Stop scheduled `collect` runs. For cron, comment out the `collect` line with `crontab -e`. For a launchd job, run `launchctl unload` with the path of its file. Wait until the data folder has no `collect.lock`, or until that file is more than 2 minutes old. Do not start another pass. Status line commands do not run `collect`.
2. Move the archive out. If you use `--data-dir`, set `data` to that path instead. On Linux, use the path from [The data folder](#the-data-folder). Use the same terminal for all steps. The last line shows the folder with the backups.

   ```sh
   data=${TOKENMETER_DATA_DIR:-"$HOME/Library/Application Support/tokenmeter"}
   work=$(mktemp -d "$HOME/tokenmeter-repair.XXXXXX") &&
     mv "$data/tasks-archive.jsonl" "$work/original.jsonl"
   echo "$work"
   ```

3. Edit a copy. Each line must contain one JSON object. Restore each damaged line from a backup or remove it. You can use `tasks-archive-old-prices.jsonl` as a source for those lines. Do not put it over the current archive. If you do not know which line is damaged, save the copy unchanged. Step 4 shows its number.

   ```sh
   cp "$work/original.jsonl" "$work/repaired.jsonl"
   vi "$work/repaired.jsonl"
   ```

4. Always run this command. A `collect` can make a new archive while the old one is out of the folder. Do not put the old file over it. The command makes a backup of a new archive and joins both files. If both hold a task with the same `label` and `start`, it keeps the new line. If the result exceeds 20,000 lines or 48 MiB, it removes the oldest tasks first. If it shows the number of a damaged line, open that file again with `vi "$work/repaired.jsonl"` and correct the line. Then run the command again.

   ```sh
   node --input-type=module - "$data" "$work" <<'NODE'
   import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
   const [, , data, work] = process.argv;
   const parse = line => { try { return JSON.parse(line) ?? {}; } catch { return {}; } };
   const read = path => readFileSync(path, 'utf8').split('\n').flatMap((line, i) => {
     if (line === '') return [];
     const { label, start, end } = parse(line);
     if (typeof label !== 'string' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
       console.error(`Damaged line ${i + 1} in ${path}`);
       process.exit(1);
     }
     return [{ line, id: JSON.stringify([label, start]), end }];
   });
   const current = `${data}/tasks-archive.jsonl`;
   const backup = `${work}/new.jsonl`;
   let fresh = [];
   if (existsSync(current)) {
     copyFileSync(current, backup);
     fresh = read(backup);
   }
   const ids = new Set(fresh.map(task => task.id));
   const tasks = [...read(`${work}/repaired.jsonl`).filter(task => !ids.has(task.id)), ...fresh]
     .sort((a, b) => a.end - b.end).slice(-20_000);
   let size = 0;
   let first = tasks.length;
   for (; first > 0; first--) {
     size += Buffer.byteLength(tasks[first - 1].line) + 1;
     if (size > 48 * 1024 * 1024) break;
   }
   writeFileSync(`${work}/merged.jsonl`, tasks.slice(first).map(task => `${task.line}\n`).join(''));
   NODE
   ```

5. If the command succeeds, put the joined archive back. Keep the backups until you check the result.

   ```sh
   install -m 600 "$work/merged.jsonl" "$data/tasks-archive.jsonl" &&
     tokenmeter collect --data-dir "$data"
   ```

6. Check that `collect` succeeds and has no `note`. If it has an unrelated note, use `tokenmeter doctor --data-dir "$data"` to check that `tasks.archive.error` is `null`. Restart the schedule only after the check passes.

### The estimate log and the self-check

`collect` keeps a log of the ranges that it showed. The self-check compares eligible ranges with the cost of the finished tasks at current prices.

The log has one file for each month in the data folder: `estimates-YYYY-MM.jsonl`. The month is the UTC month of the line time.
A line has these fields:

- `at`: the time, in milliseconds.
- `key`, `basis` and `basis_name`: as in the estimate.
- `features`: the names of the features of the item, at most 16. It holds no values.
- `stage`: the `stage` tag of the item, or `null` when the item has none. A line with the basis name `spent` has the stage `run`.
- `basis_project`: the project value for a project range, or `null` for a shared range or no basis. An older line without this field reads it as `null`.
- `low` and `high`: the range in weighted tokens. Both are `null` with no basis.
- `estimator`: the rule version. The walk-forward update wrote `2`. The feature range rules of 0.8.0 wrote `3`.
  The per-repo shift wrote `4`. Model prices use `5`. An absent or `null` value means version 1.
- `typical`: the typical cost in weighted tokens, at least as high as `low`.
  This field is `null` for an open range, no basis, or an invalid typical cost. An absent field reads as `null`.

`collect` checks the latest line for the key. It writes one line if there is no match for the key.
It also writes one if the basis, basis name, feature names, stage, `basis_project` or rule version differs.
A repeat with the same values writes none. A change to the range or typical cost alone writes no line.

A new rule version adds one line per open item, even if its basis stays the same. This happens once per version change.
If the month file is at its cap, `collect` refuses these lines and tries them again on the next pass.

The first use of a project range writes one extra line per affected open item, even if the basis name stays the same.
Each later gate change that moves an item to or from a project range writes one more line.

A change of stage with the same basis writes one new line.
While an item is on the `spent` basis, its stage is `run` whatever its tag says. So a change of its `stage` tag writes no line.
An item that loses its `stage` tag writes a line with `stage` `null`.
An item with no basis gets a line too.
`collect` writes the snapshot first, then it appends the new lines.
A crash between the two steps loses the new lines of that pass. The next `collect` writes them again.

A month file takes no new line when it holds 1 MiB.
tokenmeter checks the size before each append, so a file can pass the cap by one line.
`collect` appends the lines after it releases its lock. So each `collect` that runs at the same time can pass the cap by one line.
`collect` reads at most the 24 newest month files.
It does not read a file that is a link, that belongs to another user, that the group or others can access, or that is too large.
It counts such a file in `estimate_log_damaged`. A line that is not valid is skipped. It is not damage.
A line is not valid when it has more than 16 feature names, or when a feature name is not valid, for example the reserved name `spent`.
It is not valid either when its basis name is a pair that holds a name which is not valid, for example `spent+size`, or when its `stage` is neither `null` nor a label.
This is true for the lines that an older tokenmeter wrote too.
A line with no `stage` reads as `stage` `null`.
A line is not valid if `basis_project` is neither `null` nor a label. It is also not valid if it has a project value but no basis.
If `estimator` is not `null`, it must be a positive safe integer.
If `typical` is not `null`, it must be finite, at least `low` and at most `high`.
`collect` refuses a line that cannot read back as written. It counts that line in `append_failed` and leaves the file unchanged.
It counts a data folder with more than 1000 names, or a data folder that it cannot list, in `estimate_log_damaged` too.
The append follows the read. `collect` writes no line to a month file that it did not read.
It writes no line at all when it could not list the data folder in full.
It counts each such line in `append_failed`, and the file does not change.
The next `collect` writes the line when the file can be read again.
`estimate_log_at_cap` counts the month files at or above the cap.
Both counters are in `counters` of `collect` and `doctor`.
The result of `collect` also has an `estimate_log` object:
`{"appended":0,"refused_at_cap":0,"append_failed":0,"pruned":0,"prune_failed":0}`.
These are the lines written, the lines refused at the cap, the lines that failed, the month files deleted and the deletes that failed.
The snapshot and `doctor` do not hold this object.

To clear `estimate_log_damaged`, find the cause and run `collect` again:

- A month file that the group or others can access: run `chmod 600` on it.
- A month file that is a link, or that belongs to another user: move it out of the data folder.
  The lines in a file that you move are lost for the self-check. `collect` writes a new line for each open item.
- A month file that is too large (more than 1 MiB plus 64 KiB): move it out of the data folder.
- A data folder with more than 1000 names, or that you cannot list: remove the names that do not belong to tokenmeter, or correct the permissions of the folder.

The count goes to 0 in the first `collect` that reads all the files.
Until then, all fields of `self_check` are `null`.
`collect` deletes no month file and writes no line to a month file that it did not read.

After the append, `collect` deletes the month files that it does not need.
For each of the 30 most recent finished tasks, it keeps the month of the latest line that links to the task, and the month of the latest line of each stage that links to it.
For each open item, it keeps the month of the latest line, and the month of the latest line of each of its stages.
It also keeps these months for each stored window that has ended but is not in task history.
It keeps the latest line before the end and the latest line of each stage before the end.
Each of these also keeps the month of the latest line that has not the basis name `spent`, because the top level of the self-check reads that line.
The freeze runs more than 1 hour after the end, and only when the scan has no backlog. After the freeze, those lines score the task.
It deletes only month files that are older than the oldest month that it keeps. A month between two kept months stays, also when no line needs it.
It deletes only regular files with the exact name `estimates-YYYY-MM.jsonl`. It never deletes a link, a folder or another name.
With fewer than 30 finished tasks, it deletes nothing. It deletes nothing, too, when the log is damaged or when there is no line to keep.

For a recent finished task, an open item and an ended window, the prune keeps the month of the latest line of each stage, not only the month of the latest line.
So an old line of an early stage can keep an old month file.
Two limits bound the growth: the 1 MiB cap of a month file, and the 24 month files that `collect` reads.
The Claude and Codex self-checks use only ranges from estimator version 5 or later.
The Claude log prune uses the same version rule.
A price table correction does not reset the check. It can change a task's score because the check uses current prices.

`status` shows `self_check` in `data`:
`{"n":10,"hit_rate":0.8,"error_factor":1.4,"bias":1.2,"band_low":0.5,"band_high":1,"width":2.5,"useful_rate":0.5,"under_floor":2,"stages":{"issue":{"n":5,"hit_rate":0.6,"error_factor":1.6,"bias":1.3,"band_low":0.4,"band_high":1,"width":3,"useful_rate":0.4}},"projects":{}}`.

- `n`: the tasks, among the 30 most recent finished tasks, that had a range in the log before they ended and cost at least the floor.
  The floor is 0.1 percent of the current week (see "The estimate"). With no ready calibration there is no floor.
  A line belongs to the first finished task of its label that ended after the line time. A task uses the latest line that belongs to it and has not the basis name `spent`.
  A task with only `spent` lines is not counted in `n`.
  If a label is used again and its basis does not change, `collect` writes no new line, so the second task is not scored.
- `hit_rate`: the part of these tasks, from 0 to 1, whose cost fell inside the logged range. An honest 80% range gives about 0.8.
- `error_factor`: the median of the larger of cost over middle and middle over cost. It is 1 or more.
  The middle is the geometric middle of the logged range.
- `bias`: the median of middle over cost. With an even number of tasks, it is the geometric mean of the two middle values.
  Above 1, the ranges sit above the cost: the estimates are high. Below 1, they sit below the cost: the estimates are low.
  It is `null` when it is not a finite number above 0.
  Both `error_factor` and `bias` still use the geometric middle, not the logged `typical`. New ranges can change both values.
- `band_low` and `band_high`: the normal range of `hit_rate`, from 0 to 1.
  If the ranges are honest 80% ranges, `hit_rate` lands inside this band 95 times in 100.
  A `hit_rate` inside the band is what chance looks like. It is noise, not a fault.
  A `hit_rate` outside the band is a sign of a fault: the ranges do not hold what they claim.
  For example, with 5 tasks the band is 40 to 100 percent. So 3 hits in 5 tasks (60 percent) is normal.
  For 10 tasks the band is 50 to 100 percent. For 30 tasks it is 19/30 to 28/30, which is 63 to 93 percent.
  The exact rule: the band is the 2.5% and the 97.5% quantile of the hits of `n` tasks that each hit with the chance 0.8, divided by `n`.
  The values are exact, not an approximation.
- `width`: the median of the high end over the low end of the logged ranges of these tasks. It is 1 or more.
  A smaller width means a tighter range. An open range is logged with equal ends, so it counts as 1.
- `useful_rate`: the part of these tasks, from 0 to 1, whose cost fell inside the logged range and whose high end was at most 4 times its low end.
  A range that is wider than that hits, but it does not help a week plan. So `useful_rate` is never more than `hit_rate`.
- `under_floor`: the tasks, among the same 30, that had such a range but cost less than the floor.
  A shared range does not aim at these tasks. So they are not in `n`, and not in any other value, at the top level or in a stage or a project.
  `n` plus `under_floor` is at most 30. The field is only at the top level.
- `stages`: the same eight values for each stage that a line of these 30 tasks names. A stage object has `n`, `hit_rate`, `error_factor`, `bias`, `band_low`, `band_high`, `width` and `useful_rate`.
  A stage uses the latest line of that stage that belongs to the task, over the same 30 most recent finished tasks.
  A line that names a project different from the task's project can count only at the top level, not in `stages` or `projects`.
  A line with no stage does not count in `stages`. The top level uses the latest line, with or without a stage, but skips `spent` lines.
  A `spent` line has the stage `run`, so it counts in that stage only.
  An item with the stage tag `run` and an item on the `spent` basis count in the same `run` row. The row is one of the 8 places, like any stage.
  The `run` row measures the spent range at the start of the rule: the log keeps one line for each basis and stage, so a larger cost so far writes no new line.
  A task can count in several stages, so the `n` of the stages can add up to more than the `n` above.
  A stage whose lines all have no basis shows `n` 0 and `null` values. So does a stage whose tasks all cost less than the floor.
  `stages` shows at most 8 stages: the ones with the most scored tasks, and the ties go by name. They are in name order.
  A name of only digits, such as `2`, comes before the other names, in number order.
  A stage past the eighth is not shown. Its lines stay in the log.
- `projects`: the same eight fields for each project, from the top-level scores of the same 30 recent tasks.
  A shared line can count for the project of its task.
  A task with no project can count at the top level but not in `projects`. Its shared lines can still count in `stages`.
  The rule still links lines by label. It does not look for a different line when the project does not match.
  The map keeps at most 8 projects with the most scored tasks, with ties by name.
  It is `{}` when no scored task has a project that meets these rules.

`hit_rate`, `error_factor`, `bias`, `band_low`, `band_high`, `width` and `useful_rate` are `null` under 5 scored tasks.
This applies at the top level and in each stage and project.
`width` is `null` too when it is not a finite number. The other values stay.
`stages` is `{}` when `collect` read the log and no line with a stage belongs to one of these tasks, for example before the first item with a `stage` tag finishes.
When `collect` cannot read the log in full, all fields are `null`. This includes `stages` and `projects`.
In a snapshot that an older tokenmeter wrote, `self_check` is `null`.
A snapshot of an older version can lack the newer values of `self_check`, at the top level and in the stages.
One version has only `n`, `hit_rate` and `error_factor`. A later one has no `width` and no `useful_rate`.
A snapshot from before 0.8.0 has no `under_floor`, and its `n` also counts the tasks under the floor.
A value that is not there reads as `null`, and the other values stay.
A wrong value in `self_check` makes the whole `self_check` `null`, except for `stages` and `projects`.
A bad or absent map reads as `null`. The other fields stay.
A band that is not the band of its `n` is a wrong value. So is a number, or a `stages` object, when `n` is `null`.
So is a `width` under 1, a `useful_rate` outside 0 to 1, and a `useful_rate` above `hit_rate`.
So is an `under_floor` that is not a whole number from 0, that makes more than 30 with `n`, or that comes with an `n` of `null`.
When `n` is `null`, `projects` reads as `null` without a change to the other fields.
`tokenmeter estimate` does not read or write the log.

### How to use an older tokenmeter

#### Go back to 0.15.1

1. Stop scheduled `collect` runs as in [Repair the archive](#repair-the-archive). Wait for any active pass to finish.
2. Install 0.15.1. A normal downgrade does not need a restore.

   ```sh
   npm install --global @dean0x/tokenmeter@0.15.1
   ```

3. Run `tokenmeter collect` without `--min-age` before you use `estimate` or restart the schedule.
   If you use a custom data folder, run `tokenmeter collect --data-dir "$data"` with `data` set to that folder.
   Use the same source root flags as usual, if any. Before this pass, the old estimate can mix old and new units.

0.15.1 reads the history but drops model detail from any task line it writes again. It does not use the price copies.
If you update again, run `collect` to refresh the snapshot. An exact split lost in the downgrade can become a day estimate.
If both files hold a task, the `tasks.jsonl` line counts, even if the archive line has more detail.

#### Restore the history from before conversion

Restore only if you need the old history, not for a normal downgrade.
Tasks saved after the copies are absent from them. To keep those tasks, join the files instead of replacing them.
For the archive, use the join procedure in [Repair the archive](#repair-the-archive).

1. Stop scheduled `collect` runs. Wait for any active pass to finish. Install 0.15.1 as above.
2. Set `data` to the absolute path of the data folder you want to restore. See [The data folder](#the-data-folder).
3. Make a separate backup of the current data folder. Keep it until you check the result.
4. For each copy that exists, run its command below. If a copy is absent, leave its target alone.

   ```sh
   install -m 600 "$data/tasks-old-prices.jsonl" "$data/tasks.jsonl"
   install -m 600 "$data/tasks-archive-old-prices.jsonl" "$data/tasks-archive.jsonl"
   ```

5. Run `tokenmeter collect --data-dir "$data"` without `--min-age`. Use the same source root flags as usual, if any.
6. Check that `collect` succeeds. Check the task history in `tokenmeter doctor --data-dir "$data"`. Restart the schedule only after these checks.

#### Other older versions

Version 0.13.0 can read `tasks.jsonl` after a move to the archive. It and earlier versions never read `tasks-archive.jsonl`.
If an older version can read your data folder, these history limits apply:

- It keeps at most 5,000 tasks in `tasks.jsonl`. After a move to the archive, there is room for about 1,000 tasks. Version 0.13.0 can save archived tasks again, and those copies use the same room. Thus it can remove a task sooner. If it removes a task that is only in `tasks.jsonl`, that task is lost.
- It can freeze a task again if only the archive holds it. When you switch back, the copy in `tasks.jsonl` counts. The next archive write removes the archive copy.
- Version 0.13.0 drops provider estimate rows based on more than 5,000 tasks. Its next `collect` calculates new rows from the history it can read.
- Version 0.13.0 can make session tasks when only the archive has synced tasks. Updates keep those session tasks. The two types of task can count the same tokens.
- Versions 0.4.0 through 0.8.0 drop Kimi counts from task lines that they write again.
- Use the current file list in [The saved repo folder name](#the-saved-repo-folder-name) to remove old repo names. Older instructions can omit the archive or price copies.
- Versions up to 0.14.0 do not know Devin. They count Devin replies in Claude logs as `proxy` use, also replies that a newer version already counted.

The store uses version 2. The current build can read version 1.
If you update a version 1 store, back up the data folder before the first `collect`.
An older build that supports only version 1 reports `store_newer` for version 2. It leaves the status snapshot unchanged.
To use that build again, restore a version 1 copy from before the upgrade.

A build without tasks from sessions does not read `made-tasks.json`.
If `collect` stops in the middle of a save that includes this file, an older build can report `store_corrupt`.
Run `collect` with the newer build to finish recovery before you switch back.

If you use a version 1 copy with an older build, these limits still apply:

- It skips a log line with more than 6 feature names.
- It keeps 6 features for each task in the task history. Its freeze writes the history again, so the features 7 to 16 of a task are lost.
- It reads a task history of more than 8 MiB as `store_corrupt`. The current limit is 16 MiB.
- It does not know `days.json`. If a `collect` of the newer tokenmeter stopped in the middle of its write, the older one reports `store_corrupt`. Run the newer one again first.
- It does not update `days.json`, so the days of the file are out of date after it ran. Delete `days.json` after a run of an older tokenmeter.
  The next `collect` of the newer tokenmeter builds the file again with the backfill. See "The backfill" for what the backfill can find.
- It accepts a feature named `spent` and the stage `run`. Do not send a feature `spent`: the newer tokenmeter refuses it.
- It reads each field of an estimate and of the self-check by name. So it drops `typical_pct` and `budget_pct`, and `width`, `useful_rate` and `under_floor`.
- A build before 0.2.0 drops `basis_project` from estimate rows and `projects` from `self_check`. It ignores `basis_project` in the log.
- It does not know `queue`. It passes `queue` through unchecked, as it finds it in the snapshot, until its next `collect` writes a snapshot without it.
- A build before 0.3.0 ignores `account-usage.json`. It shows the label `Codex` and uses only the log totals.
- Build 0.3.0 skips proxy replies in Claude logs. Its `doctor` can include stored proxy keys in `cross_day_claude_keys`.
  When it writes a version 1 ledger, it drops `rev`. The current build then reads the Claude files again within the normal scan budget.

`tokenmeter tasks sync` refuses a window or an open item with a `stage` tag that is not a label, and counts it.
Such an item has no estimate and writes no line to the log.

## Week shares and the pool

Each entry of `tasks[].shares[]` in `status` and `tasks` has these fields:

- `weighted` and `raw`: the tokens since the start of the task.
  `raw` adds the five columns without weights. `weighted` applies [model prices](#model-prices) to the columns.
  Codex rollout events have no 1-hour cache write. A Claude-format Codex reply can have one, at its model input price.
- `today_weighted`, `week_weighted` and `month_weighted`: the weighted tokens inside today, the current week and the month.
  These are the periods of `subscriptions[].tokens`. Hours that two tasks share are split evenly.
  The history of a finished task keeps its totals, not its tokens inside the periods.
  If a finished task has no window in use, each value is `null` for a period in which the task ended.
  The value is `0` for a period that began after the task ended.
- `week_pct`: `week_weighted`, divided by the weighted tokens of the week of the subscription, times its `seven_day` percent.
  It is never more than that percent. It is `null` when:
  - the percent is unknown, or its week has ended (a Codex percent that was read before the reset time);
  - the percent is of another week than the tokens. For example, a Claude reading of the next week came after the last `collect`. The next `collect` fixes this;
  - the week has no tokens, or `week_weighted` is `null`.

A finished task also has `price_from`. It is `days` if the task has a conversion mark.
Otherwise it is `guess` if any Claude or Codex use lacks a listed price or model. It is `list` otherwise.
Open tasks omit the field. A finished task in an older snapshot can show `null` until the next `collect`.

`tasks[].routes.proxy` has `today_weighted`, `week_weighted` and `month_weighted` for proxy use.
These fields use the local day and month and the last seven days. Tasks split time that they share in the same way.
If a finished task used the proxy but has no window, a period that can overlap the task has `null`.
A period that starts after the task ends has 0. Older snapshots can have `null` until the next `collect`.
Proxy route totals do not affect quota, `week_pct`, calibration or the Claude and Codex estimates.
A folder-attributed Kimi relay row also counts for Kimi task estimates. Direct Kimi rows do not count for any task.

`provider_estimates` has up to five rows per open item: `claude`, `codex`, `cursor`, `gemini` and `kimi`.
`spent` is the cost so far in the open window for the item. Rows with unit `pct` have `spent: null`.
The row with the largest `spent` has `main: true` and comes first. For this choice, `null` counts as zero.

Claude and Codex use transcript tokens. Cursor has no task estimate basis.
Read `unit` on every estimate and queue row. Kimi can change units between reads.
Kimi uses percent if it has a current, usable `main`/`week` limit and fewer than five finished relay tasks with costs.
Then its estimates use `pct` and its queue uses `pct_window`. Otherwise both use `weighted_tokens`.
For a Gemini or Kimi percent estimate, a finished task must last at least five minutes.
It needs a sample on each side, at most 15 minutes away.
A bracket that crosses a reset or overlaps another known task gives no delta.
Gemini and Kimi use the 25th, 50th and 90th percentiles of five or more finished tasks for `low`, `typical` and `high`.
They use tasks with the same `type` tag first. If fewer than five match, they use all tasks with usable costs.
For unit `pct`, each of `low`, `typical` and `high` is a percent of the provider's pool window.
For Gemini, this is pool `gemini`, window `week`. For Kimi, it is pool `main`, window `week`.

`provider_queue` names its `unit` and `stat`. Codex gives the mean in percent of its week.
Other non-Claude rows give the sum of medians when all items have a range.
Their unit is `weighted_tokens` for a token basis and `pct_window` otherwise, even if the queue is empty.
`collect` records non-Claude predictions in private `provider-estimates-YYYY-MM.jsonl` files, separate from the Claude log.
`self_check_by_provider` reports scores by provider and unit. The provider log adds `estimator` to each Codex line.
Only Codex ranges from version 5 or later count. Gemini and Kimi keep their own scoring rules.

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

## Days, weeks and months

`collect` keeps the totals of each local day in the file `days.json`.
A day is a calendar day in the time zone of the `collect` process. A 15 minute row belongs to the day that holds its start time.
A day of 23 or 25 hours (a clock change) is one day. A day with no tokens has no row in the file.
The file keeps the last 400 days, today included. `collect` deletes the older days. The 15 minute rows keep their shorter horizon.

A day row holds the five raw columns for each route and up to 40 route and model pairs.
The pairs with the most weighted tokens stay. Claude and Codex use model prices for this order.
The route totals include all models. Claude or Codex use outside the saved pairs takes its route reference price.
Inside the horizon of the 15 minute rows, a day row is the sum of its 15 minute rows. `collect` changes both together.
The normal scan does not change a day older than that horizon. A route's first backfill can add older totals.
If you change the time zone, the days already stored keep their dates. New rows use the new zone.
Damage to `days.json` gives `store_corrupt` in `collect`, a newer version gives `store_newer`, as for every other store file.
If only `days.json` is damaged, delete that one file. The next `collect` builds it again with the backfill. The other store files stay as they are.
Old Devin prompts can be lost. See [Devin through Subswitch](#devin-through-subswitch).

### The backfill

`collect` runs the backfill once for each route that has a reader and no mark in `days.json`.
A completed version 1 backfill supplies the marks for Claude and Codex. The `proxy`, `cursor`, `kimi` and `devin` routes get their own marks.
A new route gets history only from logs that still exist. The normal scan handles rows inside the store horizon.

- If `days.json` is absent, the store first rebuilds day totals from saved bucket months, even months before the store horizon.
  For a month before the horizon, an unreadable bucket file cuts the backfill. Inside the horizon, it stops `collect`.
- The backfill adds older log rows from the last 400 days. It reads the logs for routes that have no mark.
  If only Kimi has no mark, it reads only Kimi usage logs.
  It uses each route's saved bucket rows to avoid double counts. It skips proxy replies on a date with bucket rows for that route.
  It counts a native Claude message once per UTC day. It skips a Codex key that the recent dedupe files already hold.

The backfill reads files with only old lines first. It updates day totals, not the 15-minute bucket rows.
It reads at most 1 GiB, with at most 200 MiB from one file, and keeps at most 500,000 message keys.
The default time budget is 30 seconds. The time check between files lets one file read go past the budget.
To set the budget for one run, use `tokenmeter collect --backfill-ms <n>` with a decimal integer from 1000 to 600000.
This flag does not change the normal scan budget.

If tokenmeter refuses a log folder (`unsafe`), the backfill is cut too.
A cut backfill still sets a route mark and does not resume. Days it did not reach stay as they are.
Each mark has `cutThrough`: `null` after a complete backfill, or the last date that can have incomplete data.
Periods use the latest non-null date from any route. A period that starts on or before that date has `full: false`.
The result of `collect` has `days_backfill`: `{"ran":true,"files":12,"rows":3400,"cut":false}`.
It reports whether the backfill ran, how many files it read and rows it added, and whether it ended early.

### The periods of status and usage

`status` and `usage` read `days.json` once for `periods` and `rolling`. These fields are not in the snapshot.
A folder with no `days.json` gives empty period lists and zero rolling totals.
A damaged or oversize `days.json` gives `store_corrupt`. A file from a newer store version gives `store_newer`.
See [Error and empty states](#error-and-empty-states) for the output on a days file fault. An `internal_error` still fails the command.
`periods_error` is `null` when `periods` is there.

```json
{"week_start":"sun","days":[],"weeks":[],"months":[],"cut":{"days":0,"weeks":0,"months":0}}
```

Each list is oldest first and starts at the first day with data. It has no hole after that day: a day with no tokens is a row of zeros.
A row has these fields:

- `start`: the first local day, as `YYYY-MM-DD`. A month row uses its first day.
- `start_ms` and `end_ms`: the local midnight of the start, and of the next period.
- `full`: `true` when the store covers every day of the row. All of these must hold:
  - The row ended before the end of the last `collect` (`collect.at`). A row that ended after it may miss tokens.
  - The last `collect` read every line (`collect.state` is `ok`). With a scan backlog, no row is full.
  - The row starts after the first day with data, because the logs or the horizon may have cut its start.
    So the week and the month of that day are not full.
  - The row starts after `cutThrough` of `days.json`, when the backfill was cut. A week or month that holds such a day is not full.
- `current`: `true` when now is inside the row. A current row is never full. Its totals are the totals so far.
- `subs`: `claude`, `codex`, any other route with use, and `total`. The total adds all routes from the logs.
  The `devin` entry also has `estimated`, the prompt counts and a `note`. Its token fields can be `null`. See [Devin through Subswitch](#devin-through-subswitch).
  If a route name is `total`, its own entry uses `route:total`.
- `models`: the totals by family name, largest first. A family can combine models from more than one route.
  A day row has at most 40 families. A week or month row has at most 16. `subs` totals include all models.
  Each family has `route`, the route with the most weighted tokens in the row, and `routes`, the `[in, out]` pairs by route.

Each log total has `raw`, `in` and `out`.
`raw` has the five token columns and `weighted`. Both Codex cache write columns show numbers.
`in` is the sum of the input and cache columns without weights. `out` is the output. Both are whole numbers.

Each day, week and month row also has `subs.codex.account`. It is the raw account sum alone, or `null`.
A date with no account row counts as zero in that sum if it lies inside the account date span.
The account sum does not change `raw`, `in`, `out`, `subs.total`, model totals or `full`.
For the Codex week and month total, use `subscriptions[].tokens`. Do not add `subs.codex.account` to the Codex log columns.

A week and a month add their log totals from the days.
The week starts on the day of `week_start`. `status --week-start sun|mon|tue|wed|thu|fri|sat` sets it.
Without the flag it is the first weekday of the locale of the process (`Intl.Locale` week info), and Sunday when the locale has none.
Any other value of the flag gives `usage_error`.

The lists have caps: 410 days, 60 weeks and 15 months, the newest rows.
The reader of the status caps its input at 1 MiB. So the whole output of `status` and `usage` stays within 950 KiB.
The snapshot and the reply can omit the least active families from `models` to fit their byte limits.
This cut does not change totals, estimates or guides. `periods.cut` does not count these families.
The reply reserves space for the period lists and their cut counts first. Period rows get the bytes that are left.
If the newest day row fits, the reply keeps it first.
If space is short, the reply omits older day rows first, then week rows, then month rows.
Each list loses its oldest rows first.
`periods.cut` gives the number of rows that the byte budget left out of each list: `days`, `weeks` and `months`.
Each count is 0 when the budget leaves out no rows. Rows outside the fixed count caps do not count.
In the largest cases, the 950 KiB limit can also omit old weeks. `periods.cut.weeks` counts those rows.
A week or month row omits extra family names after the first 16. `periods.cut` does not count those names.

## Time

Every time in the JSON is in milliseconds since 1970.
Today and the month follow the time zone of the process. `rolling.today` uses the zone of `status` or `usage`.
The days of `days.json` follow the zone of the `collect` process. The commands do not shift those dates.
Each rolling window includes stored day rows up to two days after `rolling.today` to allow for a clock or zone change.
`TZ` sets the zone, for example on a remote server: `TZ=Europe/Berlin tokenmeter collect`.

Codex reports account totals by UTC date. A period row matches those date names without a time zone shift.
The Codex subscription month uses the date names of the local month to select UTC dates.
The Codex subscription week selects whole UTC dates for both sources. Noon must be at or after the week start and before the week end.
After a scheduled reset, that sum advances by whole weeks from the saved reset time. The saved `week` and log columns stay the same until the next `collect`.
The noon rule applies only if the week has a reset time. Without a reset time, the sum uses the current UTC date and the six UTC dates before it.
The account-only sum for period rows uses the dates between the oldest and newest stored dates. A gap in that span counts as zero.
A period that overlaps only part of that span can show a partial account sum. A period outside the span has no account sum.

## Three ways to use it

### 1. Alone, as the Claude Code status line

Set the status line command in the settings of Claude Code:

```json
{
  "statusLine": { "type": "command", "command": "/path/to/tokenmeter/bin/tokenmeter.js statusline" }
}
```

Claude Code runs the command and gives it a JSON text on stdin.
`tokenmeter statusline` stores the Claude rate limits. Then it prints one line for Claude only:

```
Claude wk 40% | 70% by reset | today 2.7k, 3m ago
Claude wk 80% | 140% by reset, runs out in 24h | today 2.7k, 3m ago
```

- `wk` is the Claude week percent. It shows `?` when the value is unknown or old.
- `by reset` is the forecast percent at the reset time, at the burn of this week so far.
- `runs out in` shows only when the week limit runs out before the reset.
- `today` is the weighted Claude count for today, at the price rule of the last `collect`. The age is the age of that result.
  A count that rounds to 1000 of a unit uses the next unit, for example `1M` instead of `1000k`. The largest text is `>999B`.

With no result of `collect`, the line has the week and the forecast only.
With no data folder, or an unsafe one, the line is `tokenmeter: no data`.
The line is plain ASCII and has at most 80 characters before the newline.
The command prints nothing on stderr and always exits 0.
It does not run `collect`. Schedule `collect` as shown at the end of this section.

To try it, run: `echo '{}' | tokenmeter statusline`.

To undo, remove the `statusLine` key, or put your old value back.

### 2. In front of any other status line command

You can keep your own status line command and add tokenmeter in front of it.
Set the command to this, with your own command in place of the placeholder:

```sh
{ tokenmeter record 2>/dev/null || cat; } | { <your status line command>; }
```

`record` copies stdin to stdout at once, byte for byte, and ends stdout at the end of stdin.
Your command sees the same input as before. The pipe closes when `record` exits.
Then `record` stores the rate limits. It prints nothing of its own and always exits 0.
The `|| cat` part runs only when the shell cannot start `record`. Then `cat` passes the input on.
Use the full path of the script if `tokenmeter` is not on the PATH of Claude Code.

To undo, set the command back to your old value.
To check, run `tokenmeter status`.
The Claude quota should show an age of a few minutes.

### 3. The JSON commands, for other tools

Other tools can call the commands and read the JSON.
Start the command with an argument list, not through a shell.
Set `TOKENMETER_DATA_DIR` if the tool needs its own folder.

```sh
tokenmeter status
tokenmeter usage
tokenmeter tasks sync < tasks.json
tokenmeter estimate < items.json
```

`status` answers from the last result in well under 3 seconds. It never reads the logs.
Check `ok` and `schema` before you use `data`.
The names of the fields are in snake_case. Times are in milliseconds since 1970.

Match subscriptions by `id`, not by `label`.
Each subscription token period has `total` in raw tokens and `source` as `logs`, `account` or `mixed`.
Today always uses the logs. Claude uses the logs for all periods.
A new Codex quota reset does not change the saved `week` or its log tokens. Task week shares can be `null` until the next `collect`.

For the Codex week and month, use the account value for each UTC date it reports.
For other dates, use the Codex log total for that UTC date. A `mixed` total adds no date twice.
The account can report a date about one day late. If a date has a partial account value, it still takes precedence over the logs.
If a date has no account row and is outside the store horizon, it adds no tokens.

- `logs`: No account date is in the period, or the account file is absent, damaged or old. Use the exact log total for the period.
  A Codex `logs` total includes all five raw columns, including cache writes.
- `account`: The period has account dates and no log-only date adds tokens.
- `mixed`: The period has account dates and at least one log-only date adds tokens.

The label is `Codex (account)` if the week or month is `account` or `mixed`. Otherwise it is `Codex`.
Treat any `source` other than `logs` as a total that includes account data.
When account dates are available, `subscriptions[].account` gives the fetch time (`at`) and the newest date (`through`).
Otherwise it is `null`.
If `codex_raw` is absent or damaged, the Codex week and month use `logs`, but `account` can still have a value.
Codex log totals equal the sum of the five visible columns. Older snapshots can show `null` for cache writes until the next `collect`.

`weighted` applies [model prices](#model-prices) to the five local log columns on Claude and Codex. It does not use the account total.
Model families, shares, calibration and forecasts do not use the account total.
The account total and the raw log sum can count different tokens.

`models` has one row per family. Family names use lowercase and omit vendor prefixes and date suffixes.
Each row has `route`, the route with the most weighted tokens for the week.
Its `routes` map gives the raw token sum for today, the week and the month for each route.
`models[].subscription` can now be `claude`, `codex` or `null`. It is `null` if the row's `route` has no subscription.
The schema stays `tokenmeter.v1`.

`prices` in `status`, `usage` and `tasks` has these fields:

- `rule`: the price rule of this build. `read_at` is the earlier date of the two source checks.
- `snapshot_rule`: the rule of the saved counts, task marks and estimates, or `null` for a snapshot without a rule.
- `converted_tasks`: the count of finished tasks with the `days` mark in the saved history totals, or `null` if absent.
- `unlisted_count`: the number of unlisted model and route pairs with week use among the saved families.
- `unlisted`: up to 8 of these pairs, largest first by raw `week_tokens`. Each also has `model`, `route` and `priced_as`.
  `priced_as` is the substitute model, or `null` for the route reference. `tasks` omits the list but gives its count.

If `snapshot_rule` differs from `rule`, `status` still shows the saved estimates and marks.
`periods`, `rolling` and `unlisted` already use the new table. Claude and Codex `estimate` show basis `none` until `collect` saves a new snapshot.
Use one version per data folder. Two versions can cause repeated collects.

The top-level `routes` list has totals for `proxy`, `cursor` and direct `kimi` use, separate from `subscriptions`.
It includes all families, not only those in `models`. Each `root` shows the state at the last `collect`.
Proxy uses the Claude log root. Cursor uses the subswitch usage root. Kimi uses the Kimi sessions root.
In `status.json`, `routes` contains only Proxy and Cursor. `routes_extra` contains Kimi.
Devin is in neither list, because older versions refuse a snapshot with a route that they do not know. Its use is in `periods`, `rolling` and `limits`.
An older snapshot can have an empty `routes` list until the next `collect`.
Proxy, Cursor and Kimi use the last seven days for their status week. Claude and Codex use their quota weeks when available.
The status family week adds each route's own week.
The `periods` lists use the same local calendar week for all routes.

### Rolling windows, providers and limits

Both `status` and `usage` return `rolling`, `rolling_error` and `limits`.
`rolling.today` is a local date in `YYYY-MM-DD` format. `d1` starts today, `d7` starts 6 days before today, and `d30` starts 29 days before today.
Each window has `start` and `end` in the same format. `end` is today, even if the window includes future rows as described under [Time](#time).
`complete` is `true` only if `collect.state` is `ok` and `start` is after the first day with data in the store horizon.
If the backfill was cut, `start` must also be after `cutThrough` in `days.json`.
Check `collect.at` for the age of the data. `complete` does not tell you how recently `collect` ran.

`d7` uses whole local dates. `routes[].tokens.week` uses a seven-day span of time slots from the last `collect`.
`subscriptions[].tokens.week` uses the saved subscription period and can include Codex account totals.
All `rolling` totals come from log day rows only, including Codex totals.
The `kimi` provider row adds direct Kimi use and Kimi relay use. The total counts each source once.

- `providers` lists `claude`, `codex`, `cursor`, `gemini`, `kimi`, `together` and `proxy_other` in that order, even when they have no use.
  If tokenmeter knows a Devin folder or Devin use, `devin` comes after `kimi`. Its entry also has `estimated`, `uncounted`, the prompt counts and a `note`. Its token fields can be `null`.
  Each entry has `id`, `raw`, `in` and `out`. The counts use the same fields as the period totals.
- `total` has `raw`, `in` and `out` across all known routes. It includes use even when a model name does not appear in `models`.
- `models` lists up to 16 families by weighted tokens, largest first. Claude and Codex use model prices for this order. Ties go in name order.
  Each row has `model` (the family name), `raw`, `in` and `out`. `models_other.count` counts the available families that did not fit.
- `rolling_error` is `null` when `rolling` is present. On a days file fault, see [Error and empty states](#error-and-empty-states).

The split of the `proxy` route is a guess by model name. It ignores case and uses the first match:

| Model name | Provider ID |
|---|---|
| Contains `gemini` | `gemini` |
| Has no `/` and starts with `kimi`, `k3` or `moonshot` | `kimi` |
| Contains `/` | `together` |
| Any other name | `proxy_other` |

The other routes keep their own provider IDs. This includes Codex replies from Claude-format logs that count as Codex.
The named proxy totals are lower bounds for this split. The store folds names past 32 per route per month, and each day keeps at most 40 models.
For each day and token column, `proxy_other` is the proxy route total minus the named parts, with a minimum of zero.
Each provider's `cache_hit_rate` is `raw.cache_read / in`, or `null` if `in` is zero.
For Devin, it is also `null` if a counted record in the window does not give its cache reads for sure. Then the rate is not known.
If a proxy reports cache reads as input, those reads do not count toward the hit rate.

`limits` lists providers in the same order as `providers`. `use_d30` is the provider's `{in, out}` from `d30`, or `null` if `rolling` is `null`.

- Claude and Codex have `has_limit: true`. They appear if they have nonzero `d30` use or at least one known quota window.
  Each known window (`five_hour` or `seven_day`) has `pct`, `resets_at`, `at` and `source` (`record`, `rollouts` or `appserver`).
  An unknown window is `null`. `unknown` gives its reason code, or `null` for a known window.
  `forecast` has `five_hour` and `seven_day` entries. Each forecast is `null` or has the same fields as the subscription forecast.
  `windows` lists their known windows with `pool: "main"`, `window`, `unit: "percent"`, `over: false`, the same quota fields, and the matching forecast.
- If its limit switch is off or absent, Cursor, Gemini or Kimi appears only with nonzero `d30` use, even if a saved value exists.
  Its row has only `id`, `has_limit: false` and `use_d30`.
- If its limit switch is on, Cursor, Gemini or Kimi has `has_limit: true`.
  The row does not appear if the last outcome is `missing` and the provider has no use or saved value.
  Its row has `state`, `reason`, `last_good_at`, `plan` and `windows`. It has no legacy window fields.
  The Gemini pools `gemini` and `claude_gpt` can each have `five_hour` and `week` windows. Other Gemini groups map to `other`.
  A Kimi reply can omit any window. The other windows can still be known. A reply with no known window is `shape`.
  If a Kimi five-hour or week ratio is 0, tokenmeter reads the count fields of the same reset period.
  Each window has `pool`, `window`, `unit`, `pct` from 0 to 100, `over`, `resets_at`, `at`, `source: "provider"` and `forecast`.
  A `percent` window has `over: false`. For Cursor's `usd` window, see below.
  The last attempt must succeed and match the saved value. A value at least ten minutes old is stale.
  `windows` omits expired windows. If the last attempt failed, the list is empty.
  A delta forecast has `basis: "two samples"`. A null forecast can have `forecast_reason: "few_samples"`, `"reset_between"` or `"negative"`.
  The reason is `"negative"` if the used percent falls in the same reset period.
- Devin appears if tokenmeter knows a Devin folder or Devin use. Its row has `has_limit: true`, `state: "unknown"`, `reason: "no_percent"`, `last_good_at: null` and an empty `windows` list.
  It also has `scope: "subswitch_only"`, `root`, `last_limit` and `last_uncounted_at`. Its `use_d30` also has `uncounted`, `estimated`, the prompt counts and the `note`.
  See [Devin through Subswitch](#devin-through-subswitch).
- Together and other proxy use have no limit source. They appear only with nonzero `d30` use.
  Their entries have only `id`, `has_limit: false` and `use_d30`.

### Provider limits and refresh

Run `tokenmeter hud` with no flags or stdin. From a source checkout, run `npm run build` first.
The command returns the stored limits at once. It does not write to the data folder or wait for a provider.

Read `data.hud` for the format version (1). `data.codex` keeps the same format and is `null` if no usable Codex reading exists.
The `data.codex.windows` list can contain 300-minute and 10080-minute windows. Each window reports a used percent (`pct`), reset time, and reading time.
Its `source` is `rollouts` for session logs or `appserver` for a Codex reply. The quota also reports the newest reading time and `limit_reached`.

Read `data.providers` for the current Codex, Cursor, Gemini and Kimi limits, in that order.
This list excludes Claude and omits expired windows. If the HUD refuses the data folder, the list is empty.
Each provider gives its `state`, `reason`, `last_good_at`, `stale_after_s`, `plan` and `windows`. The `stale_after_s` value is in seconds.
Each window adds `window_minutes`. This value is `null` for a `month` window.
Kimi uses the pools `main` and `code`. HUD windows have no `source` or `forecast` field.
`doctor` gives `switch`, `last_attempt_at`, `outcome` and `state` in `data.limits.cursor`, `data.limits.gemini` and `data.limits.kimi`.
`outcome` is the result of the last attempt. `state` tells you if the saved value is current.

Cursor limits have two pools:

- `included` shows the used percent. It has a `month` window that resets at the end of the billing cycle. For a weekly plan it has a `week` window with the included usage reset.
- `spend` shows an individual on-demand spend limit. It has a `month` window with `unit: "usd"`, `used_cents`, `limit_cents`, `pct` and `over`. `pct` stops at 100. `over` is true only above the limit.

No `spend` window means the spend limit is unknown. It does not mean on-demand spend is off.
For example, the window can be absent when spend is off, unlimited or part of a team pool.
Cursor reports `plan: "other"` and has no `five_hour` window. Accounts with no plan usage give `unsupported`.
Cursor limits do not supply task estimates or a weight in the combined pool.
When `cursor_limits` is off, its HUD row has `reason: "off"` and no windows. `last_good_at` keeps the last valid snapshot time, if one exists.

If the newest Codex sample is absent or at least 60 seconds old, `hud` can start a detached `refresh`.
The first refresh creates the data folder if necessary. The Codex log read uses only the tails of recent session logs.
If a Cursor, Gemini or Kimi attempt is due and its switch is on, `hud` can also start a refresh.
After a Cursor `auth` or `bad_token` outcome, the next attempt waits six hours. A new sign-in does not end the wait.
Gemini needs `agy` 1.5.22 or later on `PATH`. It has no prompt mode fallback.
If the version check fails, the Gemini outcome is `old`. A failed attempt does not replace the last valid windows.
A full disk or simultaneous calls before the first refresh takes its lock can cause extra refresh starts.

The Codex account requests need Codex 0.56.0 or newer on `PATH`.
The Codex and `agy` child processes do not run on Windows.
The executable lookup and child `PATH` use only absolute folders that you or root own.
You or root must also own each executable and its folder.
Group and other users must not have write access to these paths.
The refresher checks `codex --version` when necessary. It runs `codex app-server` to request account rate limits over stdin and stdout.
It tries the limits read at most once per minute per data folder. Some failures extend the wait before another attempt.
After a limits reply, it can request daily account totals in the same process.
It tries the account totals at most once every 15 minutes per data folder. Some failures extend that wait to 24 hours.
An account request can fail without a change to the limits result.

```sh
tokenmeter config
tokenmeter config app_server off
tokenmeter config cursor_limits on
tokenmeter config gemini_limits on
tokenmeter config kimi_limits on
```

`app_server off` prevents new Codex processes. The refresh still reads local Codex logs.
Saved account totals stay available until they expire.
Run `tokenmeter config app_server on` to enable both account requests again.
Run `tokenmeter config cursor_limits off` to stop new Cursor attempts.
Run `tokenmeter config gemini_limits off` to stop new Gemini attempts.
Run `tokenmeter config kimi_limits off` to stop new Kimi attempts.

For current provider limits, call `tokenmeter hud` on each poll. A call can start a refresh, and a later poll can read its result.
`status` and `usage` read the saved values. These commands and `sessions` start no process.

### Keep the numbers fresh

The status line commands do not run `collect`.
Run it every 5 minutes. This is a line for `crontab -e`:

```
*/5 * * * * PATH=/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin /path/to/tokenmeter/bin/tokenmeter.js collect >/dev/null 2>&1
```

On macOS you can use a launchd job with `StartInterval` set to 300 instead.

## Tests

Build the command before you run a test that calls it.

```sh
npm run build
node --test test/cli.test.ts
npm run typecheck
```

The tests keep every write inside a folder of their own, `state-test/`.
They never use your home folder or your real data folder.
