# Commands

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
| `tokenmeter status` | Prints `limits[].windows` for Claude, Codex, Gemini, Kimi and Grok when available. It also shows use for `kimi`, `cursor`, `devin`, `together` and `proxy_other`. The data fields include `provider_estimates`, `provider_queue` and `self_check_by_provider`. It reads no session log and starts no process. |
| `tokenmeter usage` | Gives the same fields as `status`, with up to 200 families in `models`. `status` shows up to 8. The byte limits can leave fewer families. |
| `tokenmeter sessions` | Shows [recent session context](#recent-session-context) from local logs. Use `--format table` for a text table. |
| `tokenmeter tasks sync` | Replaces unsourced task windows and open items from stdin. |
| `tokenmeter tasks sync-source <name>` | Replaces task windows and open items of one named source from stdin. |
| `tokenmeter tasks` | Prints the tasks of the last result, with their shares of the week. It shows at most the 8 newest finished tasks and the 20 newest running tasks. |
| `tokenmeter estimate` | Reads open items from stdin and prints estimates for the selected provider. |
| `tokenmeter doctor` | Prints counters, `roots.kimi`, `roots.devin` if the Devin folder exists, `limits.gemini`, `limits.kimi` and `limits.grok`. The `cross_day_claude_keys` counter excludes proxy replies. |
| `tokenmeter record` | Copies stdin to stdout and stores Claude rate limits. |
| `tokenmeter statusline` | Stores Claude rate limits and prints a Claude-only line of at most 80 characters. |
| `tokenmeter hud` | Prints `hud: 1`, the legacy `codex` field and a `providers` list for `codex`, `gemini`, `kimi` and `grok`. The list has `grok` only with a current value. It can start one detached refresh. |
| `tokenmeter config` | Prints the effective `app_server`, `gemini_limits`, `kimi_limits`, `grok_limits` and `repo_tags` values. Use `tokenmeter config <key> on\|off` to set one. |

The table lists public commands. `refresh` is an internal command with no output. The help shows it as internal.
With no `config.json`, `app_server`, `grok_limits` and `repo_tags` are on by default. The other switches are off.
If a valid file omits `grok_limits` or `repo_tags`, that switch is on. All other omitted switches are off.
If the file is invalid, all switches are off.
A config write keeps the other switch values. It keeps the first 16 unknown keys that meet both conditions:

- The name matches `^[a-z][a-z0-9_]{0,31}$`.
- The value is `on` or `off`.

The write drops all other unknown keys. It replaces an invalid private config file, including one with an unsupported version.
If another process holds `config.lock`, the command reports `lock_held` and makes no change.

`collect` and `doctor` take `--claude-root`, `--codex-root` and `--cursor-root`.
The Claude and Codex defaults are `~/.claude/projects` and `~/.codex/sessions`.
See [Cursor through subswitch](limits.md#cursor-through-subswitch) for the Cursor root rule.
The Devin root has no flag. See [Devin through Subswitch](limits.md#devin-through-subswitch).
Every public command except `record`, `statusline`, `hud` and `sessions` takes `--data-dir`.
`status` and `usage` also take `--week-start`. See [Days, weeks and months](json-output.md#days-weeks-and-months).
An unknown command or flag gives `usage_error`. Its hint names `tokenmeter --help`.
A task sync can also write one warning line to stderr for a folder collision. See [The folder match](estimates.md#the-folder-match).

Use `collect --min-age <seconds>` to skip a recent collect. Specify a nonnegative whole number of seconds.
`collect` checks the last collect time after it takes the store lock.
It runs if the last collect is too old, its time is missing or invalid, the snapshot is stopped, or its price rule differs.
Otherwise it exits 0 with `data.skipped: true` and does not change the stored data.
If another process holds the store lock, `collect` reports `lock_held` instead.

`collect` stops after a fixed amount of bytes and time.
A large backlog takes several passes.
To estimate the number of passes, divide the Claude bytes found by the byte limit per pass and round up.
Multiply the result by the interval between passes. The time limit or new log data can increase the wait.
While a backlog remains, `status` shows `collect.state: counting` and a `progress_pct`.

## Recent session context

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
| `tasks-archive.jsonl` cannot be read | ok, with a `note` in `collect` and `estimate` | If a newer tokenmeter wrote it, update tokenmeter. For a repair, stop scheduled `collect` runs first. Follow [Repair the archive](data.md#repair-the-archive). Until repair, only `tasks.jsonl` counts. It keeps up to 5,000 tasks. A task that falls out of that file is lost. `collect` makes session tasks only if `tasks.jsonl` and `windows.json` have no synced data. |
| Other damaged store file | `store_corrupt` | `collect` stops. Move the data folder away and run `collect` again. The counts come back from the logs. The task history does not. |
| Store newer than the program, except the archive | `store_newer` | A newer tokenmeter wrote the data. Update tokenmeter. If `windows.json` or `tasks.jsonl` is newer, `collect` can save tokens and session spans first. |
| Store file too large | `store_too_large` | A store file would pass its size limit. `collect` stops and writes nothing. Move the data folder away and run `collect` again. The counts come back from the logs. The task history does not. |
| Damaged, newer or oversize days file | ok, `periods: null`, `rolling: null` | `periods_error` and `rolling_error` show the same code. `limits` keeps subscriptions with a known quota window. With `gemini_limits` on, it also keeps Gemini, unless the last outcome is `missing` and there is no saved value. It keeps Grok only with a current value. These rows have `use_d30: null`. The other fields stay. `collect` stops with the same code. Delete `days.json` to clear it. See [The periods of status and usage](json-output.md#the-periods-of-status-and-usage). |
| Data folder unsafe | `data_dir_unsafe` | The folder is refused. See [The data folder](data.md#the-data-folder). |
| No usable Claude quota | ok, `quota.source: none` | Neither saved window has a usable value. Run `record` or `statusline` from the Claude Code status line. |
| No usable Codex quota window | ok, `quota.unknown` | The window is `null`. `missing` means no saved window. `bad_shape` means invalid data. A window whose reset time has passed is `stale`. An invalid time or percent gives `out_of_range`. |
| Codex folder missing | ok, `root: root_missing` | No local Codex logs are available. |
| Codex account data absent, damaged or at least 24 hours old | ok, `source: logs` | `status` and `usage` use log totals. `account` and `subs.codex.account` are `null`. |
| No calibration | ok, `calibration: null` | Shares of the week are not ready yet. |
| Rough calibration | ok, `confidence: rough` | Shares are shown, with a low confidence. |
| Estimate fall-back | ok, `basis: wide` | No feature fit or pair fit beats the finished tasks of the same type, or all finished tasks. The range is wide and has a low confidence. |
| No estimate basis | ok, `basis: none` | Fewer than 3 finished tasks have a cost, the calibration is not ready, or the costs are too equal to score a range. |
| Estimate log damaged | ok, `estimate_log_damaged` above 0 | `collect` did not read a month file of the estimate log, or did not list the data folder in full. For the steps that clear it, see [The estimate log and the self-check](estimates.md#the-estimate-log-and-the-self-check). |
| Estimate log at the cap | ok, `estimate_log_at_cap` above 0 | A month file of the estimate log holds 1 MiB and takes no new line. See [The estimate log and the self-check](estimates.md#the-estimate-log-and-the-self-check). |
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

