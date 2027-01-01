# Changelog

## 0.20.0 (2027-01-01)

- `collect` now counts the tokens of two more agents: Grok Build and Devin CLI. It reads the files that they saved on this computer. You need no setup and no other tool.
- `status` and `usage` show this use by model, day, week and month. It has no dollar price, and it does not count toward tasks.
- **The totals of past days can change one time.** You did not use more tokens on these days.
  - The first `collect` reads your old Grok sessions, and your old Devin use of the last 400 days. So totals can go up.
  - Grok use that was in two places now counts once, so a total can go down.
  - A date with Devin use from an older version stays as it is.
- Grok use in the Grok files and in the Claude log (a run through a proxy) counts once: for each local day, the larger count shows. The Grok entry says how many tokens were left out.
- Devin's database needs Node 22.15 or later (23.10 or later in line 23). If `collect` can not read all of Devin's data, the Devin entry gives the `reason`.
- Some use can be missing or count two times. The token counts of both agents were tested on made-up data only, not on real use. The limits page names each known limit of [Grok](docs/limits.md#known-limits-of-grok) and of [Devin](docs/limits.md#known-limits-of-devin).
- `collect` no longer reads the Cursor and Devin usage files of Subswitch. The Cursor and Devin use that your data folder already holds stays and still shows.
- A Cursor row shows only where there is stored use. A Devin row shows where there is use, or where Devin's data can not be read.
- **Breaking, for scripts:** the flag `--cursor-root` is gone. `collect --cursor-root` and `doctor --cursor-root` are now usage errors, like each unknown flag. Remove the flag from your scripts and schedules.
- **For scripts, what goes:** `doctor` has no `roots.cursor` and `roots.devin`, `provider_estimates` has no `cursor` rows, and `sessions` has no `cursor` provider. The counters have no `cursor_estimates`, `cursor_day_full` and `cursor_ports_capped`.
- **For scripts, changes:** the Grok row in `limits` also shows with use and no current value, with `state: "unknown"`, and its `use_d30` has numbers. The Devin row in `limits` has no `scope`, `root` and `last_limit`.
- **For scripts, new fields:**
  - Grok: `rolling.providers` can have a `grok` entry with `left_out`, `note` and `uncounted`. `periods` gives `left_out` and `note`. `doctor` gives `roots.grok` and `grok.files`.
  - Devin: the `devin` entry of `rolling.providers` and `use_d30` of its `limits` row have `reason`. `doctor` gives `devin` if a Devin store is there.
- If you go back to 0.19.0, its `periods` add both Grok counts, and some Devin use can count two times after the next update. See the [data page](docs/data.md#go-back-to-0190).

## 0.19.0 (2026-12-29)

- New command: `tokenmeter cost [<session>]`. It shows what one Claude Code or Codex session cost at API list prices. This is not a bill. `tokenmeter usage <session>` does the same.
- With no `<session>`, an agent that runs the command gets its own session. If not, you get the newest session of the current folder.
- The answer shows the tokens and the dollars. It shows the main session and the subagents apart, and each model. With the saved data of `collect`, it also shows the share of one week.
- The answer is text for a person. `--format json` gives JSON for a script.
- If tokenmeter sees that a part of the use is missing, the answer says "at least" and gives the reason. Some gaps give no sign: the [limits page](docs/limits.md#the-cost-of-one-session) names them. A model with no list price shows `unknown`, never 0.
- The command reads logs and saved data only. It writes no file and uses no network. It needs no proxy and no key.
- It reads compressed and archived Codex logs too. A compressed log needs Node 22.15 or newer.
- For Claude Code, the total of Claude Code itself is higher: usually by about 4%, in the worst case we saw by 68% (a session with much web research).
- For Codex, 193 threads had a total of their own. The token sum of 192 of them is equal to that total. The other one is a fork that a person made. Also, 200 of 200 threads give the same answer from the compressed logs as from the plain ones.
- **`cost` can show more than `tasks` for the same work.** `cost` counts one session with its subagents, and `tasks` counts a span of time in a folder.
  `collect` and `tasks` do not read compressed or archived Codex logs, and compacts from before 0.18.2 can be missing there. The [limits page](docs/limits.md#the-cost-of-one-session) has the details.
- For scripts: `sessions --format json` gives a new `id` for the second file of a reverted Codex thread. It is now the `id` of the thread, so two files can have the same `id`. All other IDs stay.

## 0.18.2 (2026-12-29)

- `status`, `usage` and `tasks` now count the requests that shorten a long conversation (compacts), for Claude Code and for Codex. Before, they showed too few tokens for a session with a compact.
- **The numbers of saved days can go up one time.** After the update, `collect` adds the older Claude compacts that are still in your logs. It goes back to 7 days before the start of the current month, in UTC.
  You did not use more tokens on these days. The compacts were missing before. Finished tasks in the history keep their totals.
- The older Codex compacts stay out, because `collect` does not read the same part of a Codex log again. New Codex compacts count. The [data page](docs/data.md#claude-logs) has the exact rules.
- In a sample of 141 Claude sessions, the tokens go up by 0.7%, the output by 2.3% and the weighted count by 1.1%.
  In 196 Codex threads, the tokens go up by 1.3%, the output by 7.8% and the weighted count by 1.8%. A session with no compact does not change.
- Claude Code writes these requests to its log from version 2.1.339, and Codex from 0.153.0. The compacts of older versions still do not count.

## 0.18.1 (2026-12-29)

- The forecast is correct after a provider sets the used percent back before the reset time. It counts from that point. Before, it used the whole window, so the burn was too low.
- This applies to the week forecast of Claude, to the week and five-hour forecasts of Codex when its app-server gives the limits, and to all forecasts of Gemini, Kimi and Grok.
- In the first hours after such a point, the forecast is not known yet. The status line then shows `forecast not known yet`, and `status` gives `null`.
- A drop of one or two points is not a reset. An old, lower percent from an idle Claude session is not a reset.
- The old percent of an idle Claude session no longer replaces a newer one. tokenmeter uses the API time of each session to know if its limits are new. Without that time, the percent works as before.
- The data folder has a new file, `quota-sessions.json`. It holds the API time and the used percents of at most 500 sessions, with a digest and not the session ID.
- Shares and estimates are correct after such a point. The calibration counts the tokens and the percent from the same point. Before, the shares could be too low, by half in one test.
- For scripts: no field is new. For Gemini, Kimi and Grok, a drop of more than two points gives the `forecast_reason` `reset_between`. Before, it gave `negative`.

## 0.18.0 (2026-12-27)

- `status`, `usage` and `hud` show the week or month limit of Grok Build, with the used percent and the reset time.
- Grok limits are on by default, also with an existing `config.json` and when `app_server` is off.
  To turn them off, run `tokenmeter config grok_limits off`. An invalid `config.json` still sets all switches off.
- The Grok limit needs a scheduled `tokenmeter hud`, with `grok` 2.0.0 or newer on its `PATH`.
  tokenmeter runs `grok usage --json` at most once per hour per data folder. `grok` contacts its own service with its own sign-in.
- The Grok row shows only with a current value. Without one, there is no row and no error. `doctor` gives the outcome of the last attempt.
- tokenmeter does not count Grok tokens and makes no Grok task estimates.
- The data folder can get three new files: `grok-start.json`, `grok-version.json` and `limits-grok-YYYY-MM.jsonl`.
- Each provider limit is saved when its call finishes. A slow answer of one provider no longer delays the limits of the other providers.
- For scripts: `config` shows `grok_limits`, and `doctor` shows `limits.grok`. `estimate` accepts the subscription `grok` and returns the basis `none`.
- **Breaking:** the Cursor limits are gone. `tokenmeter config cursor_limits on` or `off` gives `usage_error` and exit code 2. Remove these calls from your scripts.
- An existing `config.json` stays valid. A saved `cursor_limits` key has no effect, and the other switches do not change.
- tokenmeter does not contact Cursor or read the Cursor sign-in. Cursor use through Subswitch still counts, and `status` and `usage` show it with no limit.
- The files `limits-cursor-YYYY-MM.jsonl` stay in the data folder. You can delete them.
- For scripts: `hud` has no Cursor row, `doctor` has no `limits.cursor`, and `config` does not show `cursor_limits`.
  The `usd` limit window is gone, with its fields `used_cents` and `limit_cents`.

## 0.17.0 (2026-12-26)

- `tokenmeter --help` shows all commands and flags. `-h` and `help` do the same. `tokenmeter <command> --help` shows the flags of one command.
- `tokenmeter --version` and `-v` print the version.
- Help and version do not open, create or read the data folder.
- The error for an unknown command or flag now names `tokenmeter --help`. The error code and the exit code stay the same.
- The README is shorter. The full manual is in the [docs pages](docs/setup.md).
- The warning for a folder collision links to the page that explains it.

## 0.16.0

- Task shares and estimates now count each model at its official price. Before, a token of each Claude model had the same price, and so did a token of each Codex model.
  For example, a Haiku task no longer takes as much of the week as an Opus task with the same tokens. Shares and estimates stay estimates.
- Run `collect` once after the update. Until then, `estimate` can show the basis `none`.
- Claude weighted counts fall by about a third in our data. The latest Opus cache reads cost half the old weight, and Sonnet and Haiku cost less than Opus.
  The change depends on which models you use. Raw counts stay the same, but finished tasks can show a different percent of the week.
- Old tasks are estimates. They have no saved model list, so `collect` estimates their model mix from the days when they ran.
  A converted Codex task can be wrong by a factor of 2. New tasks save their tokens for each model.
- The Codex prices come from the official rate card. They are not proven to match the week limit.
- The Claude and Codex self-checks start again at zero, because only ranges in the new unit count.
- If you go back to 0.15.1, run `collect` before you use `estimate`. Before that pass, the old estimate can mix old and new units.
  `collect` saves private copies of the history before the conversion.
  See [How to use an older tokenmeter](docs/data.md#how-to-use-an-older-tokenmeter) for downgrade and restore steps.
- Separately, in our own measurements, 1% of the Claude week holds about twice as much use since about 2026-12-21.
- The status line shows `1M` instead of `1000k` when the token count rounds up. The same rule applies at `1k` and `1B`.
- For scripts: the weighted fields keep their names but have a new unit. The new `prices` fields show the rule, unlisted models and conversion count.
  Finished tasks show `price_from` as `list`, `guess` or `days`.

## 0.15.1

- New Codex tokens count again when you continue a session in a later month. Before, `collect` could skip the new tokens of such a session.
  You do not have to do anything. The next `collect` adds the missed tokens from 7 days before the start of the current month.
  Older missed tokens do not come back.
- `status` shows the newest Codex percent also when another command used the quota file at the same time.
- A failed write no longer loses a Claude limit sample.
- If two `collect` passes read the files of one session, the early work of the session is no longer missing from the tasks.
- A session task no longer finishes too early when the session writes during a `collect`.
- `estimate` for Gemini and Kimi leaves out a finished task that an open session overlaps, as `collect` does.
- If the clock is wrong for one `collect` and shows the next month, tokens and session tasks do not count twice.
  A Codex row without a running total is an exception.
  For this, the data folder keeps the dedupe files for one more month.
- If tokenmeter refuses a log folder on the first `collect`, `days_backfill.cut` is `true` and the old periods show `full: false`.
- `record` passes its input on when the user has no home folder.
- For scripts: `made_skipped` counts spans, not rows.

## 0.15.0

- `collect` counts Devin use that goes through Subswitch 0.17.0 or newer. `status` and `usage` show the prompts by model for each day, week and month.
  Devin gives no full token count. The output says this in a `note`, and it shows `null` in place of 0 for tokens that are not known.
  Only use through Subswitch counts. tokenmeter reads no file of Devin itself.
- `limits` shows the last limit that Devin reported and its retry time. The Subswitch record has no percent of the Devin limit.
- The sign `estimated` shows that a Devin number includes estimates or can include them. The sign `uncounted` shows that it can be too low.
  See [Devin through Subswitch](docs/limits.md#devin-through-subswitch).
- A Cursor model name with the shape of an email address or a path shows as `other`.
- Update tokenmeter before you use the Devin route. Versions up to 0.14.0 count Devin replies as `proxy` use.
  That use stays under `proxy`. On a UTC date with such use, the Devin records add no tokens and `uncounted` is `true`.
- If you go back to 0.14.0, it can count Devin replies as `proxy` use that this version already counted.
- For scripts: if the Devin folder does not exist, no earlier `collect` read it and no Devin use is stored, the output has no Devin entry.

## 0.14.0

- `collect` and `estimate` are much faster when the task history is long. The same history gives the same estimates.
- The history can now hold 20,000 finished tasks. Before, the limit was 5,000 and `collect` removed the oldest tasks.
  `tasks.jsonl` holds the recent tasks. The new archive file `tasks-archive.jsonl` holds older tasks in the same format.
  The newest 5,000 tasks stay at any age. `collect` removes an older task when it ended more than 400 whole UTC days ago.
- You do not have to do anything. `collect` uses your current `tasks.jsonl` and makes the archive when that file is full.
- If you go back to 0.13.0, it reads `tasks.jsonl` but does not read or change the archive. Thus its estimates use fewer tasks.
  When `tasks.jsonl` is full, 0.13.0 removes the oldest tasks from it. A removed task that is not in the archive is lost.
  0.13.0 can also save a task again that is only in the archive. After you update again, that task counts once.
  If only the archive has synced tasks, 0.13.0 can make session tasks. These can count the same tokens as the synced tasks.
  See [How to use an older tokenmeter](docs/data.md#how-to-use-an-older-tokenmeter).
- For scripts: `collect` has a new error code, `history_changed`, with exit code 1. It means that a history file changed during the pass.
  `collect` does not replace the changed file. No task is lost and the last snapshot stays. The next `collect` reads the new file.
- For scripts that read `tasks.jsonl`: read `tasks-archive.jsonl` too. If a task is in both files, use the line from `tasks.jsonl`.
  In `doctor`, `tasks.finished` counts both files. The new counter `tasks_archive_refused` is 1 if `collect` cannot read the archive.
- If tokenmeter cannot read the archive, it does not change that file, and only `tasks.jsonl` counts.
  `collect` and `estimate` add a `note`. `doctor` shows `store_corrupt` or `store_newer` in `tasks.archive.error`.
  Until you repair the archive or update tokenmeter, a task that falls out of `tasks.jsonl` is lost. See [Repair the archive](docs/data.md#repair-the-archive).
- To remove saved repo names, use [the current steps](docs/data.md#the-saved-repo-folder-name). They include both history files.

## 0.13.0

- New default: `collect` makes tasks from Claude and Codex sessions when the data folder has no synced task data.
  Use `estimate` to get the cost of one session from finished task history.
- Saved on this machine only: session times, digests of log paths and folder keys, and the cleaned repo folder name.
  Use `tokenmeter config repo_tags off` to stop new repo tags. This does not remove saved names or stop session tasks.
- **Breaking:** the `made:` prefix and the `made` tag are reserved. Both sync commands and `estimate` refuse them in input.
- **Breaking:** the first `collect` runs after the update read Claude logs in the store horizon once more, to make tasks from past sessions.
- Keep a session that changes its folder as one task with all its folders, up to 16.
  Share each folder only from the first row to the last row in that folder.
- If a Claude or Codex log cannot be read, a session task waits up to 24 hours and then finishes.
  `collect` shows a note and `made_incomplete` counts the task.
- Save tokens and available session spans before a damaged `tasks.jsonl` or `windows.json` stops `collect`. No task freezes.
- If `made-tasks.json` cannot be saved, `collect` saves nothing from that pass and names the file. The next pass reads the same rows again.

## 0.12.0

- Adjust shared Claude and Codex ranges with task history from the same repo. The range width stays the same.
- Show up to three past costs from the same repo as a guide in `status.json` and `estimate` output.
- Omit the least active model families when the snapshot or reply needs more space. Keep all estimate rows and guides.

## 0.11.0

- Add `tasks sync-source <name>` to replace one source's tasks. Plain `tasks sync` keeps all named sources.
  While `collect` holds the store lock, plain `tasks sync` reports `lock_held` and makes no change. Retry after `collect` ends.
- Add `collect --min-age <seconds>` to skip a recent collect, and `queue_by_source` to show each source's queue.
- Refuse CLI flag names as task source names.

## 0.10.0

- Add `tokenmeter sessions` to show context use from recent local logs in JSON or table format.
- Add Cursor included usage and individual spend limits to `hud`, `status` and `usage`. Add `limits.cursor` to `doctor`.
  The `cursor_limits` switch is off by default. It uses only the macOS keychain sign-in. Cursor limits do not change task estimates or pool weights.

## 0.9.1

- Show the Kimi windows that a reply has, also when the reply has no month windows.
- If a Kimi five-hour or week ratio is 0, read the count fields of the same reset period.

## 0.9.0

- Add `limits[].windows` to `status` and `usage`. Claude and Codex keep their quota fields. Gemini adds percent windows from `agy`.
- Add `providers` to `hud` for Codex and Gemini. Keep `hud: 1` and the legacy `codex` field. Add `limits.gemini` to `doctor`.
- Add the `gemini_limits` switch, off by default. Keep the `app_server` default when no config file exists.
- Count direct Kimi session use. Add `roots.kimi` to `doctor`. Store the Kimi route in `routes_extra` and show it in `routes` in the reply.
- Add Kimi account limits to `status`, `usage`, `hud` and `doctor`. The `config` output shows `kimi_limits`, off by default.
- Add `provider_estimates`, `provider_queue` and `self_check_by_provider`. Keep non-Claude predictions in `provider-estimates-YYYY-MM.jsonl`.
- Kimi can use `pct` estimates and the `pct_window` queue unit.
- `self_check_by_provider` adds a Kimi `pct` row even when `kimi_limits` is off. Rows are unique by provider and unit (`subscription`, `unit`).
- `TOKENMETER_POOL_WEIGHTS` accepts `gemini` and `kimi` in the combined pool. If Kimi has a weight but no usable limit, the pool lists it in `excluded`. This includes the case when `kimi_limits` is off.
- Add `included_weight` and `excluded` to the combined pool, and `pool_excluded` to tasks with unavailable provider costs.
- Show 100 percent when a Kimi window is over its limit. Accept Kimi sign-ins with no expiry time (`expires_at: 0`).
- Keep the newest day row in `status` and `usage` if it fits. Omit older days first, then weeks, then months.
- If the Gemini used percent falls in one reset period, omit the delta forecast and report `forecast_reason: "negative"`.

## 0.8.0

- A feature fit or a pair fit now needs 50 walk-forward errors for its own range, not 20.
  It gives a range only when that range is narrower than the type or all range of the item.
  Otherwise the item takes the next candidate that gives it a range. This is type or all in most cases.
  An item that showed a wide range under a feature name with the word `similar` now shows the type or all range.
- A finished task below the fit floor gives no walk-forward error. Both ends of a shared range can go up.
  The range now aims at tasks at or over the floor. A task under the floor falls below the low end in most cases.
- The self-check scores only tasks at or over the fit floor. The new `self_check.under_floor` counts the tasks under it.
  So `n` can be smaller than before, and each other value of the check can change, the band included.
  The same rule applies in `stages` and `projects`. A project with no scored task is not shown.
- Estimate log lines now write `estimator` 3. The version change adds one line per open item once.

## 0.7.0

- Add `rolling`, `rolling_error` and `limits` to `status` and `usage`. See log totals for 1, 7 and 30 local days, with provider totals, top models and cache hit rates.
- Read the Codex subscription quota and weekly forecast from the latest saved quota, not from the snapshot. `quota.source` can now be `appserver`.
  The Codex `week` period and `tokens.week` stay from the last `collect`, so they can be older than a new quota reset.
- Show the source of each quota window and a Codex five-hour forecast in `limits`. Call `hud` to refresh Codex readings; `status` and `usage` start no process.

## 0.6.0

- Use walk-forward errors to set shared task ranges. The new ranges can change `error_factor` and `bias`. Both still use the geometric middle of the range.
- Add `estimator` and `typical` to estimate log lines. The version change adds one line per open item once.

## 0.5.0

- Count Cursor runs through subswitch from local usage logs. Show the totals by model family and local day, not by task.
- Add a one-time Cursor backfill for logs still on disk. `doctor` shows the Cursor root state and the last collect's Cursor counters.

## 0.4.0

- The store now uses version 2. Before the first `collect` with the new build, make a copy of the data folder.
  An older build reports `store_newer` and leaves the status snapshot unchanged. To use it again, restore the copy from before the upgrade.
- Count valid Claude log replies without `requestId` from other models, such as Kimi, under `proxy`.
  Replies with an ID that starts with `resp_` and a model that starts with `gpt-` still count as Codex.
  Skip shared IDs and IDs that start with `msg_cursor_`. This version does not count Cursor runs.
- Backfill the new route once from transcripts that still exist. The default budget is 30 seconds.
  Use `collect --backfill-ms <n>` with a decimal integer from 1000 to 600000 to set the budget for one run.
  A cut backfill does not resume. Days it did not reach stay as they are.
- Show model families and their route totals in `status`, `usage` and `periods`. The top-level `routes` list covers routes without a subscription.
  `models[].subscription` can now be `claude`, `codex` or `null`. A family whose main route has no subscription uses `null`.
- Show the task's weighted proxy totals for today, the week and the month in `tasks[].routes.proxy`.
  Proxy route totals stay out of quota shares, calibration, estimates, the pool and the queue.
- Show numeric Codex cache writes. Codex log totals equal the sum of the visible columns.
- Limit bucket files to 40 MiB per month and day totals to 8 MiB. Extra model names count under `other` after 32 names per route and month.
  Limit each dedupe file to 64 MiB and the ledger to 32 MiB. The data folder can have at most 1,000 names.
  Limit store metadata to 4 KiB, task windows to 4 MiB and task history to 16 MiB.
  Limit the snapshot to 1 MiB and `status` and `usage` output to 900 KiB. Week and month rows show up to 16 families.
- Count use from a local proxy that sends Claude Code requests to Codex. Task shares and calibration include this use. If the proxy reports cache reads as input, the weighted counts can be too high.
- Run a one-time re-read of Claude log files after the update, within the normal scan budget. The ledger field `rev` records the parser revision. Rows outside the store horizon stay out, and frozen tasks keep their totals.
- For the Codex week and month, use the account for each UTC date it reports and the logs for the other dates. The account can report a date about one day late, so `source` can be `mixed`. With no account date in the period, use the log total. Codex log totals include cache writes.

## 0.3.0

- Show Codex account token totals in `status` and `usage`, with use from other machines and clients. Use local log totals when account data is absent or too old.

## 0.2.0

- The Claude week and 5 h percentages can now drop within one reset period after about 10 minutes without confirmation of the higher value.

- Estimate task costs by project when the project range beats the shared candidates. Shared feature fits can still apply.
- Show `basis_project` in estimate rows and log lines. Report `self_check.projects` for the same recent tasks as the top-level check.
- Add `periods.cut` to `status` and `usage`. It counts the rows that the byte budget leaves out of each list.
