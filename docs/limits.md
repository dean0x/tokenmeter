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
`grok` contacts its own service with its own sign-in. For the Grok files that `collect` reads, see [Grok Build](#grok-build).
Each data folder has its own hourly schedule, so two folders can make twice as many `grok` calls.
`grok` runs with `/` as its working folder, so tokenmeter does not start it in a repo.
tokenmeter does not give `GROK_HOME` to `grok`, so `grok` reads only its default home.
Thus `GROK_HOME` changes the token count and not the limits.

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
The Kimi reader keeps only timestamps, token counts and fixed model IDs.
The Grok reader keeps only times, token counts, model names and hashed keys.
No Kimi or Grok session text, `agy` reply text or `grok` reply text reaches the output or store.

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
For Grok tokens, see [Grok Build](#grok-build).
`hud` has a Grok row only with a current value. Without one, it shows no row and no error.
Thus `hud` has no Grok row with `reason: "off"`.
`status` and `usage` have a Grok row in `limits` with a current value, or with Grok use in the last 30 days.
With use and no current value, the row has `state: "unknown"`, a `reason` and an empty `windows` list.
With `grok_limits` off, the row of Grok use has `has_limit: false`.
One failure hides the `hud` row until the next good call. It is also away while a call runs.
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

## Token counts by agent

| Agent | Files that `collect` reads | Does its maker document the format? | What is missing |
|---|---|---|---|
| Claude Code | Transcripts under `~/.claude/projects`, or under `--claude-root` | No. Its docs say that the entry format is internal and changes between versions. | Claude Desktop transcripts and use on other machines |
| Codex | `rollout-*.jsonl` under `~/.codex/sessions`, or under `--codex-root` | We found no format document. Its source code is public. | Compressed and archived logs. Use on other machines shows only in the account total. |
| Kimi | `wire.jsonl` of the main agent. See [Direct Kimi use](#direct-kimi-use). | No. Its docs name the file, not its records. | Agents other than `main`, and another `KIMI_CODE_HOME` |
| Grok Build | `usage.json` and `summary.json` of each session. See [Grok Build](#grok-build). | No. The source of 1.x is public. We found none for 2.x. | See [Known limits of Grok](#known-limits-of-grok). |
| Gemini | No file of its own. Replies through a local proxy count from the Claude log. | No file is read. | All use that does not go through a proxy |
| Cursor | None | No file is read. | All new use. See [Cursor](#cursor). |
| Devin CLI | `sessions.db` and `sessions/<id>/log.jsonl`. See [Devin CLI](#devin-cli). | No | See [Known limits of Devin](#known-limits-of-devin). |

## Grok Build

`collect` counts the tokens that Grok Build saved on this computer. It needs no setup and no switch.
`grok_limits` does not change this count.

### What `collect` reads

The Grok home is `GROK_HOME` if it is an absolute path. Otherwise it is `~/.grok`.
Give a scheduled `collect` the same `GROK_HOME` as Grok Build.
A session is a folder in `sessions/<group>/<id>/` or in `agent-host/sessions/<id>/`. Other tools find the sessions of Grok Build 2.x in the second place.
`collect` opens `usage.json` for the counts and `summary.json` for the kind of the session.
[Grok Build files](../SECURITY.md#grok-build-files) gives the file checks.

### What counts

- Each entry of `turns` in `usage.json` counts. The sum in `session` does not count.
- `modelUsage` splits a turn by model. A turn without it counts under `primaryModelId`.
- A model name counts as `other` if it has other characters than letters, digits, `.`, `_` and `-`, does not start with a letter or a digit, or is too long. A turn with no model name does too.
- The input includes the cached input. The output includes the reasoning.
- The time of a turn is its `endedAt`.
- A turn counts one time by model and local day. A forked copy, a second read and one session in both places add nothing.
- If a saved turn grows, the larger count replaces the smaller one.
- `collect` reads a `usage.json` again when its size or time changes.
- Grok tokens have no dollar price, and they do not count toward tasks.

### Subagents

The turns of a session include the use of its subagents.
Thus `collect` skips a session that `summary.json` marks as a subagent (`grok_subagent`).
The kind of a subagent starts with `subagent`.
A session with the kind `fork`, `worktree` or `headless` is your own session. So is a session under `sessions/` with no kind.
If `collect` can not tell the kind of a session, it counts the session and sets the sign `uncounted` (`grok_no_mark`).
If that session is a subagent, its use counts two times.

### One count of Grok use

Grok use can be in two places: the files of Grok Build, and the Claude log, for a run through a proxy.
The two share no ID. In the Claude log, Grok use is a `claude` or `proxy` row whose model name, after a vendor part, starts with `grok`.

For each local day, tokenmeter compares input plus output of the two counts.
The larger count shows as `grok`, and the smaller one is in no total. A tie keeps the count of Grok Build.
With no Grok Build use on a day, the use from the Claude log shows as `grok`.
The rule applies to `rolling`, `periods`, `models`, `subscriptions[].tokens` and each total.

The `grok` entry says what the rule did:

- `left_out` has the tokens of the smaller counts, as `in` and `out`. Both are 0 when nothing is left out.
- `note` is a sentence about the left-out tokens. In `rolling` it can also say that the count can be too low or, in rare cases, too high. Otherwise it is `null`.

Both counts stay stored. Tasks, calibration and forecasts read the rows of the Claude log as they are.

### When the count can be too low

`rolling` has `uncounted: true` on the `grok` entry of each window that holds the time of a sign.
`periods` and `limits` have no `uncounted`.
`collect` and `doctor` show the code in `counters.skipped`.

| Case | Code |
|---|---|
| Grok marks its count as incomplete, or the split by model is less than its turn | `grok_incomplete` |
| A total is above input plus output, or the reasoning is above the output | `grok_incomplete` |
| A total or a reasoning figure has a form that is not known | `grok_incomplete` |
| `usage.json` does not have the known form | `grok_bad_file` |
| A turn can not be read | `bad_field`, `bad_token`, `bad_time` |
| `collect` can not tell the kind of a session. See [Subagents](#subagents) | `grok_no_mark` |
| A turn name comes again with a state that can not be growth, or a model of the turn is gone | `grok_name_reused` |
| A turn from before the store horizon that tokenmeter did not read before | `grok_too_old` |
| One day has too many turns | `grok_day_full` |
| A counted turn comes again with another end, and only one of the two states splits it by model | `grok_other_form` |
| A folder or `usage.json` is refused or can not be read | The counters `unreadable` or `skipped_links` |
| A session has no `usage.json`, and its folder and `summary.json` did not change for 24 hours | None |
| The Grok home is `unsafe`, or the scan of the folders stopped before its end | None |
| The first read of old sessions stopped before its end | None |
| `days.json` is lost, and the store still has Grok rows | None |

For `grok_no_mark` and `grok_name_reused`, the count can also be too high.
A `summary.json` that is refused gives no kind. Then `grok_no_mark` applies, unless the other place of the session gives the kind.
A skipped subagent sets no sign.

The time of a sign selects the windows that show it:

- For a turn, it is the end of the turn. For `grok_no_mark`, it is the last turn end in the file.
- If that end can not be read, it is the time of the file. The incomplete mark of the `session` sum and a regular file `usage.json` that is refused or not known use this time too.
- For a session with no `usage.json`, it is the last change of its folder or `summary.json`.
- For a refused folder, a link, a `usage.json` that is not a regular file, an `unsafe` home or a stopped scan of the folders, it is the time of the `collect`.
- For a lost `days.json` or a cut first read, it is just before the store horizon.

While a folder stays refused, or a folder or `usage.json` stays a link, each `collect` moves the sign forward. The use there does not count.
To stop this, use a real folder that you own, with no group or world write permission.

A normal `collect` that ends on its time or byte budget sets no sign. `collect.state` is then `counting`, and the next `collect` reads the rest.

The sign stays after you repair a damaged file, because the store keeps only its time.
It leaves a window when its time is before the start of the window.

### Check the source

`doctor` shows `roots.grok` as `scanned`, `missing` or `unsafe`.
If it is not `missing`, `grok.files` is the number of `usage.json` files that the store follows.
These are files inside the store horizon. `grok.files` is `null` if the store can not be read.

### Known limits of Grok

- The format of Grok Build 2.x was not checked on real files. Its maker does not document it.
- The format of Grok Build 1.x comes from its public source.
- Turns that were stopped or killed, and calls that shorten a chat, are not saved by Grok.
- A subagent that ends after the turn of its parent can be missing.
- Months before September 2026 can be too low, because older Grok sessions can have no `usage.json`.
- The store horizon is 7 days before the start of the current month, in UTC.
  After the first read, a `usage.json` that is older than the horizon before any `collect` reads it gives no count and no sign.
- An old session that you copy in after the first read gives no count for its old turns.
  If the first read found old turns, those of the copy also give no sign.
- A fork that was made before a turn grew can count that turn two times.
- A turn that grew past midnight can count two times after its first day left the store horizon, in these cases:
  - `collect` first sees the growth after that.
  - The turn ends after the first day of the horizon.
  - A model name of the turn changes after that.
  - `days.json` is lost.
  - The first read finds the session in two places, and only the grown copy is inside the horizon.
- Two turns that end in the same millisecond with the same model count as one.
- The same is true for two turns, or two copies of one turn, if only one is split by model. The form that was read first counts, with no sign.
- Grok can use a turn name again. A new turn with a later end and no smaller count looks like growth. The first turn is then lost, with no sign.
- If a model name changes in a turn that is split by model, the count can be too low, with the sign. A turn with no split keeps its first model name.
- With a session in two places, `collect` can read a middle state of a grown turn after its last state. That state can then count two times, with the sign.
- If a subagent mark comes after the first count of a session, the counted use stays.
- A run through a proxy that goes over midnight counts its first part two times, with no sign. The first day shows the part from the Claude log, and the next day shows the full turn.
- If all Grok use was before the store horizon at the first read, a lost `days.json` gives no sign.
- A change of the time zone can move use to another day.
- A day with more than 40 model names can show Grok use two times.
- The same is true for a Grok name that the store folded into `other`.
- A proxy can write a guess in the Claude log. If it is larger than the count of Grok, the guess shows.
- A proxy that calls the Grok service itself shares a day with Grok Build. Then only the larger count shows.
- Only one Grok home is read. The Grok desktop app and runs in the cloud are not counted.
- Version 0.19.0 adds both Grok counts in `periods`. See [Go back to 0.19.0](data.md#go-back-to-0190).

## Devin CLI

`collect` counts the tokens that Devin CLI saved on this computer. It needs no setup and no switch.
It gives no cost, no ACU units and no limit for Devin. Devin tokens have no dollar price, and they do not count toward tasks.

Devin does not document the format of its files. Tokenmeter was tested on made-up Devin data only.

### Where Devin keeps its use

Devin keeps its sessions in a database, `sessions.db`, or in a folder store, `sessions/<id>/log.jsonl`. `collect` reads both.
The data folder of Devin CLI is `$XDG_DATA_HOME/devin/cli` if `XDG_DATA_HOME` is an absolute path. Otherwise it is `~/.local/share/devin/cli`.

| Store | Places that `collect` reads |
|---|---|
| Database | `sessions.db` in the data folder. With an absolute `DEVIN_SESSIONS_DIR`, also `cli/sessions.db` in that folder, or `sessions.db` if the first is not there. |
| Folder store | `sessions/<id>/log.jsonl` in the data folder. With an absolute `DEVIN_SESSIONS_DIR`, also in that folder and in its `cli` folder. |

Give a scheduled `collect` the same `DEVIN_SESSIONS_DIR` as Devin.
[Devin files](../SECURITY.md#devin-files) says what is opened and what is not.

If `collect` can not open the folder above `devin` (`$XDG_DATA_HOME` or `~/.local/share`), it does not look for Devin there.
Then that data folder gives no `reason` and no new sign.
If `collect` can not open the `devin` folder itself, the `reason` shows.

### The Node version

The database needs Node 22.15 or later, or 23.10 or later in line 23. Use such a Node for your scheduled `collect`.
On an older Node, the folder store still counts, and the `reason` of Devin is `node_old`.

### What counts for Devin

- A reply counts one time, by its request ID, over all sessions and both stores.
  A copy with larger counts replaces the smaller one, on the day of the first copy.
- The day of a reply comes from the time that the reply names, not from the time of the write.
- Input, cache read, cache write and output each have their own column.
- Work of subagents, hidden sessions and calls that shorten a chat count too.
  Thus the total can be higher than the total that Devin shows.
- A reply with no token counts yet waits for 24 hours. Then it is left out, and `uncounted` goes on.
- A session that Devin deletes does not lower a stored day.

### The first read

The first `collect` reads the old Devin use of the last 400 days. Thus totals of past days can go up.
Until all old use is read, a pass gives Devin at most 20 seconds. After that, it gives at most 5 seconds.
If a database is not read to its end, the `reason` is `backlog`, and the next pass goes on.
The days before the store horizon show when a pass reaches the end. In a large database, the newest use comes last.
If three passes can not reach the end, `collect` takes what it read.
Older replies that it reads after that do not count, and `uncounted` goes on.

### Dates with use from an older version

Older versions of tokenmeter counted Devin use from other records. So that no use counts two times:

- On a date with Devin use from an older version, Devin's files add nothing.
  This also applies to a date with replies of a Devin run in the Claude log.
- Older versions saved some Devin replies as `proxy` use.
  On a date with `proxy` use of the same model family, Devin's files add nothing.
- On a date with `proxy` use that has no model name, a reply is left out and `uncounted` goes on.
- All other dates count, also for a user with old Devin data.

`collect` makes the list of dates where Devin's files add nothing one time, at its first read of Devin's files.
If the day of that read is in the list, use after the read is left out, and `uncounted` goes on.
For an older date in the list, there is no sign for what is left out.

Replies in the Claude log with an ID that starts with `msg_devin_` do not count.
`collect` counts them as `devin_route`. `status` shows no sign for them, and `cost` names them.
For Devin replies that versions up to 0.14.0 counted as `proxy` use, see [After an update](data.md#devin).

### The reason

If `collect` can not read all of Devin's data, the Devin entry in `rolling` and `use_d30` has a `reason`.
It is the state at the last `collect`, so it is the same in all windows. It goes away when the state is `ok`.
With more than one reason, the first one in this table shows. `tokenmeter doctor` shows the state of each store.

| `reason` | Meaning | What you can do |
|---|---|---|
| `format` | A database does not have the table or the columns that tokenmeter reads. | Look for a newer tokenmeter. |
| `unsafe` | A Devin file or folder is a link, has a second hard link, belongs to another user, or others can write to it. A log over 4 GiB too. | Check the owner and the mode of the Devin folders. |
| `unreadable` | A log can not be read, a folder store has more than 5,000 sessions, or a database could not be read for 24 hours. | Check the file modes. Start Devin, close it, then run `collect`. |
| `node_old` | This Node can not open the database. | Run `collect` with Node 22.15 or later (23.10 or later in line 23). |
| `backlog` | `collect` has not read all use yet. This also shows after a fault of a database that it did not read to its end before. | Run `collect` again, or wait for the next run. |

With a `reason`, the Devin entry shows in `rolling.providers` and `limits`, also with no use.
With no Devin store, or with all stores `ok`, and no stored use, there is no Devin row.
`periods` show Devin only with use.
`collect.state`, `progress_pct`, `complete` and `full` do not include Devin's data. They can say that all is read while Devin has a `reason`.

### The Devin fields

The Devin entry in `rolling.providers` has `in`, `out`, `raw`, `cache_hit_rate`, `uncounted`, `reason`, `note` and the fields below.
`use_d30` in `limits` has no `raw` and no `cache_hit_rate`. The entry in `periods` has no `uncounted` and no `reason`.

- `uncounted` is `true` if the number of the window can be too low:
  - A `reason` shows.
  - A reply never got its token counts.
  - A row or a line is over 8 MiB, is broken JSON, or does not pass the checks of its numbers.
  - A reply from before the store horizon was not read in time.
  - It is not sure that a reply is new: see [Dates with use from an older version](#dates-with-use-from-an-older-version).
  - `days.json` was lost. The use of that day is left out.
  - A month has more than 200,000 requests.
  - An older version did not read all of its Devin records.
- `note` is one sentence, or `null`. It gives the `reason`, else it speaks of prompts from an older version, else it says that the count can be too low.

Use that an older version saved has these fields too. With no such use, they are `0`, `{}` and `false`:

- `prompts` is the number of prompts. `prompts_by_model` splits it by model family.
  A day keeps up to 16 model names, and each list shows up to 16. If there are more, `other` holds the rest.
- `prompts_without_count` is the number of prompts with no Devin token count. Their tokens are missing or are an estimate.
- `in`, `out` and `raw` are `null` if there are such prompts and no tokens at all. A total of all providers does not include missing tokens.
- `estimated` is `true` if the number includes estimates, or if tokenmeter can not exclude them.
  A model name that ends in `:estimate` holds an estimate.

The Devin row in `limits` has `state: "unknown"` with the reason `no_percent`, because Devin gives no percent.
It also has `last_uncounted_at`: the last known time for which use is possibly not in full in the number, or `null`.

### Known limits of Devin

- The names of the tables and columns were checked on one real Devin database, with schema number 21.
  The replies were tested on made-up data only. If the format is not the expected one, the number can be wrong or `reason` is `format`. Stored use stays.
- A run of Devin through a proxy can count two times if its reply is also in the Claude log under another ID.
  Only `msg_devin_` replies are skipped, and Devin saves no mark of the program that started a run.
- Use from an older version is skipped by date. Devin's files can give a request another date than the older use has.
  This can occur near midnight, or after a change of the time zone.
  If that other date is not skipped, the request counts two times, one time on each date.
- The day of a request is the day of the copy that `collect` read first, also if that copy has a newer time.
  If the first read finds two copies from before the store horizon, the earlier time counts.
- `collect` keeps no key of a request that is older than about 400 days.
  It also keeps none of a request from before the store horizon that it did not read in time.
  A copy of such a request with a new time counts, on the day of the copy.
- `collect` can read a copy on a date with use from an older version before the original, for example from a second store.
  Then the original does not count either, and `uncounted` does not go on for it.
- Devin use that 0.19.0 adds after you go back can count two times. See [Go back to 0.19.0](data.md#go-back-to-0190).
- While Devin writes, or after a crash of Devin, its side files can stop a read for a time.
  After 24 hours the `reason` is `unreadable`.
- A log that others can read is accepted. A log or a folder that others can write to is refused.
- A folder store with more than 5,000 sessions is not read in full.
- The Devin Desktop app, runs in the cloud, `cli-next`, `cli-federal` and old exports are not read.

## Cursor

tokenmeter makes no new counts for Cursor.
Since 2026-11-30, Cursor has the name "Grok Build desktop app". It keeps no usable token counts on the computer.
The `grok` row counts the Grok Build program in the terminal. The `cursor` row holds only the use that older versions stored.
Cursor use that your data folder holds stays. It shows in each window and period that has its date.
With no stored use, there is no Cursor row.
Replies in the Claude log with an ID that starts with `msg_cursor_` do not count.
`collect` counts them as `cursor_route`. `status` shows no sign for them, and `cost` names them.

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
The prices were read on 2027-01-01 from the price pages of Anthropic and OpenAI.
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
| Devin CLI | Tokens and a model for each reply, in a format that the vendor does not document | No clear list price |
