# JSON output

## What it counts

Only the `five_hour` and `seven_day` windows of the status line count.
Model-scoped weekly limits (Opus, Sonnet) and Claude Desktop transcripts do not.

The Claude quota comes from the status line, with `record` or `statusline`.
`collect` reads Claude `.jsonl` transcripts and Codex `rollout-*.jsonl` session logs at the roots in [Commands](commands.md).
It also reads `<session>/subagents/model-calls/calls.jsonl.record`, where Claude Code from 2.1.339 writes the requests that shorten a conversation (compacts).
For the files of Kimi, Grok Build and Devin CLI, see [Token counts by agent](limits.md#token-counts-by-agent).
A compact counts one time, as a request of its session. Only a compact with a Claude model and a token count in the log counts.
A Codex compact counts from Codex 0.153.0. Older logs do not show the use of a compact.
It gets Codex quota from the session logs. The [refresh](limits.md#provider-limits-and-refresh) can also read current limits from Codex.
`status` and `usage` read the quotas for both subscriptions from `quota-latest.json` when they run. They do not use the quotas in the snapshot.
The Codex subscription's `quota.source` is `appserver` if at least one known window came from the app-server.
If all known windows came from the logs, the source is `rollouts`. If neither window is known, it is `none`.
Use `limits` for the source of each window.

The subscription forecast uses the latest usable seven-day reading. `limits` also has a five-hour forecast for Codex, but not for Claude.
`burn_pct_per_h` is the percent used, divided by the hours from the window start to the sample time.
A provider can set the used percent back before the reset time. The burn then counts from the first sample after that drop. Earlier samples do not count.
A drop of one or two points is not a reset.

For Claude, only a new sample can show a reset. A sample is new when the API time of its session went up since the last status line of that session.
An idle session repeats the limits of its last response, also hours later. Such a repeat does not replace a newer percent. If it is higher and there was no reset, it shows.
A sample is in doubt in these cases:

- It comes with the first status line of a session, for example after `/clear`.
- It has no session ID or no API time, or the API time went down.
- The session showed another percent at the same API time.
- Its response can be from before the last new sample or the last reset.

A sample in doubt can not show a reset. If it is lower, it replaces the percent only when nothing confirmed that percent for 10 minutes.
If it is higher and there was a reset, it waits at most 10 minutes. So an old percent can show again for some time, until the next response or the next status line with the last new percent.
After a reset on another device, the old percent shows until a session on this device gets a response, or until a sample in doubt replaces it.

For Codex, only the app-server shows a drop with the same reset time. The session logs can hold copies of old samples, so tokenmeter keeps their highest percent.
`runs_out_at` and `at_reset_pct` use the same burn and sample. `basis` is `latest sample`.
`forecast.at` is the sample time, in milliseconds. It is the last time tokenmeter saw the percent.
If the sample is in the first 3 percent of the window, the forecast is `null`. After such a drop, it is `null` until the count covers 3 percent of the window: about 5 hours of a week, or 9 minutes of five hours.
`runs_out_at` is `null` if the forecast does not reach the limit by the reset.

A token count has five columns: input, cache write (5 minutes), cache write (1 hour), cache read and output.
A raw total adds these columns without weights. A message that appears twice in the logs counts once.

### Model prices

For Claude and Codex, `weighted` applies the listed price of each model to each token column.
One million weighted tokens represent 4 USD on Claude or 50 credits on Codex. These units do not change with the price table.
Claude cache writes cost 1.25 times the model input price for 5 minutes and 2 times that price for 1 hour.
Codex cache writes use the model input price. Other routes keep the five weights 1, 1.25, 2, 0.1 and 5.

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
It skips IDs that start with `msg_cursor_` as `cursor_route`, and with `msg_devin_` as `devin_route`. These replies do not count.
A row with a model name that starts with `grok`, after a vendor part, is Grok use. See [One count of Grok use](limits.md#one-count-of-grok-use).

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

## The JSON commands, for other tools

Other tools can call the commands and read the JSON.
Start the command with an argument list, not through a shell.
Set `TOKENMETER_DATA_DIR` if the tool needs its own folder.

```sh
tokenmeter status
tokenmeter usage
tokenmeter tasks sync < tasks.json
tokenmeter estimate < items.json
tokenmeter cost --format json
```

`status` answers from the last result in well under 3 seconds. It never reads the logs.
Check `ok` and `schema` before you use `data`.
A failure of [the cost of one session](#the-cost-of-one-session) has one of these codes in `error.code`, or `usage_error` or `internal_error`:
`session_not_found`, `session_ambiguous`, `search_incomplete`, `log_root_unusable`, `session_unreadable` and `agent_not_supported`.
The exit code is 2 for `usage_error` and 1 for every other code.
`session_ambiguous`, `search_incomplete`, and `session_not_found` for the current folder also have `error.sessions`.
It is a list of at most 10 of `{id, agent, folder, last_write_at}`. `folder` and `last_write_at` can be `null`.
[Errors and empty states](commands.md#errors-and-empty-states) tells what each code means.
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
Codex log totals equal the sum of the five visible columns.

`weighted` applies [model prices](#model-prices) to the five local log columns on Claude and Codex. It does not use the account total.
Model families, shares, calibration and forecasts do not use the account total.
The account total and the raw log sum can count different tokens.

`models` has one row per family. Family names use lowercase and omit vendor prefixes and date suffixes.
Each row has `route`, the route with the most weighted tokens for the week.
Its `routes` map gives the raw token sum for today, the week and the month for each route.
`models[].subscription` can be `claude`, `codex` or `null`. It is `null` if the row's `route` has no subscription.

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

The top-level `routes` list has totals for `proxy` and direct `kimi` use, separate from `subscriptions`.
It has `cursor` only with stored Cursor use.
It includes all families, not only those in `models`. Each `root` shows the state at the last `collect`.
Proxy uses the Claude log root. Kimi uses the Kimi sessions root. The `root` of Cursor is `skipped`.
In `status.json`, `routes` contains only Proxy and Cursor. `routes_extra` contains Kimi.
Devin and Grok are in neither list. Their use is in `periods`, `rolling` and `limits`.
Proxy, Cursor and Kimi use the last seven days for their status week. Claude and Codex use their quota weeks when available.
The status family week adds each route's own week.
The `periods` lists use the same local calendar week for all routes.

## Rolling windows, providers and limits

Both `status` and `usage` return `rolling`, `rolling_error` and `limits`.
`rolling.today` is a local date in `YYYY-MM-DD` format. `d1` starts today, `d7` starts 6 days before today, and `d30` starts 29 days before today.
Each window has `start` and `end` in the same format. `end` is today, even if the window includes future rows as described under [Time](#time).
`complete` is `true` only if `collect.state` is `ok` and `start` is after the first day with data in the store horizon.
`collect.state` and `complete` do not include Devin's data. For Devin, check `reason` and `uncounted`.
If the backfill was cut, `start` must also be after `cutThrough` in `days.json`.
Check `collect.at` for the age of the data. `complete` does not tell you how recently `collect` ran.

`d7` uses whole local dates. `routes[].tokens.week` uses a seven-day span of time slots from the last `collect`.
`subscriptions[].tokens.week` uses the saved subscription period and can include Codex account totals.
All `rolling` totals come from log day rows only, including Codex totals.
The `kimi` provider row adds direct Kimi use and Kimi relay use. The total counts each source once.

- `providers` lists `claude`, `codex`, `gemini`, `kimi`, `together` and `proxy_other` in that order, even when they have no use.
  With stored use in the window, `cursor` comes after `codex`, and `devin` comes after `kimi`. With a `reason`, `devin` shows also with no use.
  `grok` comes before `together`, with Grok use or a Grok sign in the window.
  Each entry has `id`, `raw`, `in` and `out`. The counts use the same fields as the period totals.
- The `devin` entry also has `estimated`, `uncounted`, `reason`, the prompt counts and a `note`. Its token fields can be `null`.
  `reason` is `format`, `unsafe`, `unreadable`, `node_old`, `backlog` or `null`. See [The reason](limits.md#the-reason).
- The `grok` entry also has `left_out`, `note` and `uncounted`:
  - `left_out` is `{in, out}`: the Grok tokens of the smaller counts, which are in no total. See [One count of Grok use](limits.md#one-count-of-grok-use).
  - `note` is `"For each day, the larger Grok count shows and the smaller one is left out."` if `left_out` is not zero.
    Otherwise it is `"The Grok count can be too low. In rare cases, it can be too high."` if `uncounted` is `true`, else `null`.
  - `uncounted` is `true` if the count of the window can be too low. In rare cases, it can be too high.
    See [When the count can be too low](limits.md#when-the-count-can-be-too-low).
- `total` has `raw`, `in` and `out` across all known routes. It includes use even when a model name does not appear in `models`.
- `models` lists up to 16 families by weighted tokens, largest first. Claude and Codex use model prices for this order. Ties go in name order.
  Each row has `model` (the family name), `raw`, `in` and `out`. `models_other.count` counts the available families that did not fit.
- `rolling_error` is `null` when `rolling` is present. On a days file fault, see [Error and empty states](commands.md#error-and-empty-states).

The split of the `proxy` route is a guess by model name. Grok use is not in it: it counts under `grok`.
The split ignores case and uses the first match:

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

`limits` lists providers in the same order as `providers`. `use_d30` is the provider's `{in, out}` from `d30`.
It is `null` if `rolling` is `null` or has no entry for the provider.

- Claude and Codex have `has_limit: true`. They appear if they have nonzero `d30` use or at least one known quota window.
  Each known window (`five_hour` or `seven_day`) has `pct`, `resets_at`, `at` and `source` (`record`, `rollouts` or `appserver`).
  An unknown window is `null`. `unknown` gives its reason code, or `null` for a known window.
  `forecast` has `five_hour` and `seven_day` entries. Each forecast is `null` or has the same fields as the subscription forecast.
  `windows` lists their known windows with `pool: "main"`, `window`, `unit: "percent"`, `over: false`, the same quota fields, and the matching forecast.
- If its limit switch is off or absent, Gemini or Kimi appears only with nonzero `d30` use, even if a saved value exists.
  Its row has only `id`, `has_limit: false` and `use_d30`.
- If its limit switch is on, Gemini or Kimi has `has_limit: true`.
  The row does not appear if the last outcome is `missing` and the provider has no use or saved value.
  Its row has `state`, `reason`, `last_good_at`, `plan` and `windows`. It has no legacy window fields.
  The Gemini pools `gemini` and `claude_gpt` can each have `five_hour` and `week` windows. Other Gemini groups map to `other`.
  A Kimi reply can omit any window. The other windows can still be known. A reply with no known window is `shape`.
  If a Kimi five-hour or week ratio is 0, tokenmeter reads the count fields of the same reset period.
  Each window has `pool`, `window`, `unit: "percent"`, `pct` from 0 to 100, `over: false`, `resets_at`, `at`, `source: "provider"` and `forecast`.
  The last attempt must succeed and match the saved value.
  A value is stale after two refresh intervals: ten minutes, or two hours for Grok.
  `windows` omits expired windows. If the last attempt failed, the list is empty.
  A delta forecast has `basis: "two samples"`. A null forecast can have `forecast_reason: "few_samples"`, `"reset_between"` or `"negative"`.
  The reason is `"reset_between"` after a reset, also if the used percent falls by more than two points before the reset time. The forecast comes back with the second sample after the reset, at least 10 minutes later.
  The reason is `"negative"` if the used percent falls by one or two points in the same reset period.
- Devin appears with stored use in `d30`, or with a `reason` for its data. Its row has `has_limit: true`, `state: "unknown"`, `reason: "no_percent"`, `last_good_at: null` and an empty `windows` list.
  It also has `last_uncounted_at`. Its `use_d30` also has `uncounted`, `reason`, `estimated`, the prompt counts and the `note`.
  See [Devin CLI](limits.md#devin-cli).
- Grok appears with a current value or with use in `d30`. Its switch `grok_limits` is on by default.
  With a current value, its row has `has_limit: true`, `state: "known"`, `reason: null`, `last_good_at`, `plan` and `windows`.
  It has one pool, `main`, with a `week` or `month` window. The window fields and forecasts are those of the other provider windows.
  With use and no current value, its row has `has_limit: true`, `state: "unknown"`, a `reason` and `windows: []`.
  With the switch off, a row with use has only `id`, `has_limit: false` and `use_d30`.
  See [Provider limits and refresh](limits.md#provider-limits-and-refresh).
- Cursor, Together and other proxy use have no limit source. They appear only with nonzero `d30` use.
  Their entries have only `id`, `has_limit: false` and `use_d30`.

## Week shares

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
Open tasks omit the field.

`tasks[].routes.proxy` has `today_weighted`, `week_weighted` and `month_weighted` for proxy use.
These fields use the local day and month and the last seven days. Tasks split time that they share in the same way.
If a finished task used the proxy but has no window, a period that can overlap the task has `null`.
A period that starts after the task ends has 0.
Proxy route totals do not affect quota, `week_pct`, calibration or the Claude and Codex estimates.
A folder-attributed Kimi relay row also counts for Kimi task estimates. Direct Kimi rows do not count for any task.

### Provider estimates

`provider_estimates` has up to four rows per open item: `claude`, `codex`, `gemini` and `kimi`.
`spent` is the cost so far in the open window for the item. Rows with unit `pct` have `spent: null`.
The row with the largest `spent` has `main: true` and comes first. For this choice, `null` counts as zero.

Claude and Codex use transcript tokens. Cursor, Devin and Grok have no task estimate basis.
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
Devin prompts that an older version saved can be lost, because `collect` reads no record of them. See [Devin CLI](limits.md#devin-cli).
Old Grok use of sessions that are gone can be lost too. See [When the count can be too low](limits.md#when-the-count-can-be-too-low).

### The periods of status and usage

`status` and `usage` read `days.json` once for `periods` and `rolling`. These fields are not in the snapshot.
A folder with no `days.json` gives empty period lists and zero rolling totals.
A damaged or oversize `days.json` gives `store_corrupt`. A file from a newer store version gives `store_newer`.
See [Error and empty states](commands.md#error-and-empty-states) for the output on a days file fault. An `internal_error` still fails the command.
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
  - The last `collect` read every line of the Claude, Codex, Kimi and Grok files (`collect.state` is `ok`). With a scan backlog of these files, no row is full.
    Devin's data is not included: a row can be full while `collect` has not read all Devin use. Check `reason` of the `devin` entry in `rolling`.
  - The row starts after the first day with data, because the logs or the horizon may have cut its start.
    So the week and the month of that day are not full.
  - The row starts after `cutThrough` of `days.json`, when the backfill was cut. A week or month that holds such a day is not full.
- `current`: `true` when now is inside the row. A current row is never full. Its totals are the totals so far.
- `subs`: `claude`, `codex`, any other route with use, and `total`. The total adds all routes from the logs.
  The `grok` entry also has `left_out` and `note`. `note` is the sentence about the left-out tokens, else `null`.
  A period has no `uncounted`, and its `note` does not say that the count can be too low. See [`rolling`](#rolling-windows-providers-and-limits) for that.
  The `devin` entry also has `estimated`, the prompt counts and a `note`. Its token fields can be `null`. It has no `uncounted` and no `reason`.
  See [Devin CLI](limits.md#devin-cli).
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

## The cost of one session

`tokenmeter cost [<session>] --format json` and `tokenmeter usage <session> --format json` give this `data`.
See [the command](commands.md#the-cost-of-one-session) and [its limits](limits.md#the-cost-of-one-session).

A group has these fields:

- `requests`: the number of requests, as an integer.
- `tokens`: the integers `input`, `cache_write_5m`, `cache_write_1h`, `cache_read` and `output`.
- `cost_usd`: dollars with at most 6 decimals, or `null` if the cost is not known. A cost that is not known is never 0.
- `unpriced`: the number of requests with no list price.

`data` has the group fields for the total of the session, and these fields:

| Field of `data` | Value |
|---|---|
| `session.id`, `session.agent` | A 12-character hexadecimal ID. `claude` or `codex`. |
| `session.folder` | The last part of the folder name, or `null`. |
| `session.root` | For a Codex subagent, the short ID of its main session. Otherwise `null`. |
| `session.started_at`, `session.last_reply_at` | The start and the last counted request, or `null`. |
| `session.selected_by` | `argument`, `environment` or `folder`. |
| `partial` | `true` if tokenmeter sees that a part of the use is missing. Some gaps give no sign: the [limits page](limits.md#the-cost-of-one-session) names them. |
| `can_be_too_high` | `true` if the number can be too high. |
| `reasons` | A list of `{code, count}`. `count` is an integer, or `null` if there is no number. |
| `basis` | `logged_requests`. |
| `claude_code_total_higher_pct` | `{usual, worst}` for Claude Code, or `null` for Codex. |
| `models` | A list of `{model}` with the group fields, highest cost first. It names at most 16 models. One more row, `other models`, has the rest. |
| `lead` | The group of the main session, with `compact`. `compact` is the group of its compacts, or `null`. |
| `subagents` | The group of the subagents, with their `count`. |
| `copied_replies` | The number of replies copied from another session. They do not count. |
| `other_session` | `{id, agent, last_write_at}` of another session of the folder, or `null`. |
| `week_shares` | A list of `{agent, pct, reason}`, one for each subscription with use. `pct` or `reason` is `null`. |
| `prices` | `{rule, read_on, unit}`: the price rule, the date of the prices and `USD`. |

`week_shares[].reason` is `not_collected`, `not_ready`, `other_log_folder` or `data_unreadable`.
`not_ready` means that there is not enough data yet. `other_log_folder` means that the log folder is not the default one.

`reasons` has these codes, in this order. The codes `other_session_rows` and `lower_price` set `can_be_too_high`.
All other codes set `partial`.

| Code | Meaning |
|---|---|
| `web_calls` | `WebSearch` and `WebFetch` calls of Claude Code. The log has no token count for them. |
| `compact_without_usage` | Compact requests with no token count. |
| `unknown_price` | Requests with no list price. |
| `extra_price` | Requests in fast mode or with US residency (Claude Code), or in the Priority tier (Codex). |
| `relayed_replies` | Replies with an ID that starts with `msg_cursor_` or `msg_devin_`. They do not count. |
| `bad_rows` | Log rows that could not be used, for example damaged rows or rows above 1 MiB. |
| `unreadable_file` | Log files or folders that could not be read, for example a link or a file of another user. |
| `search_limit` | Not all folders were searched. With `--codex-root`, each Codex answer has this code. |
| `read_limit` | A byte, time or reply limit stopped the count. |
| `compressed_log` | Compressed Codex logs that could not be read, because the Node version is older than 22.15. |
| `old_log_format` | An old Codex log that does not show the compacts. |
| `other_session_rows` | An old Codex log that can include use of the session that it came from. |
| `lower_price` | Requests in the Flex tier. |

An example, formatted on more than one line:

```json
{"schema":"tokenmeter.v1","ok":true,"data":{
  "session":{"id":"5f2c9a7d01be","agent":"claude","folder":"webapp","root":null,
    "started_at":1798535520000,"last_reply_at":1798544820000,"selected_by":"environment"},
  "requests":236,
  "tokens":{"input":110000,"cache_write_5m":800000,"cache_write_1h":500000,"cache_read":30000000,"output":120000},
  "cost_usd":13.2,"unpriced":0,"partial":true,"can_be_too_high":false,
  "reasons":[{"code":"web_calls","count":2}],"basis":"logged_requests",
  "claude_code_total_higher_pct":{"usual":4,"worst":68},
  "models":[
    {"model":"claude-opus-5-6","requests":96,
      "tokens":{"input":50000,"cache_write_5m":0,"cache_write_1h":500000,"cache_read":20300000,"output":65000},
      "cost_usd":9.56,"unpriced":0},
    {"model":"claude-sonnet-5-6","requests":140,
      "tokens":{"input":60000,"cache_write_5m":800000,"cache_write_1h":0,"cache_read":9700000,"output":55000},
      "cost_usd":3.64,"unpriced":0}],
  "lead":{"requests":96,
    "tokens":{"input":50000,"cache_write_5m":0,"cache_write_1h":500000,"cache_read":20300000,"output":65000},
    "cost_usd":9.56,"unpriced":0,
    "compact":{"requests":2,
      "tokens":{"input":10000,"cache_write_5m":0,"cache_write_1h":0,"cache_read":300000,"output":5000},
      "cost_usd":0.2,"unpriced":0}},
  "subagents":{"count":3,"requests":140,
    "tokens":{"input":60000,"cache_write_5m":800000,"cache_write_1h":0,"cache_read":9700000,"output":55000},
    "cost_usd":3.64,"unpriced":0},
  "copied_replies":0,"other_session":null,
  "week_shares":[{"agent":"claude","pct":1.5,"reason":null}],
  "prices":{"rule":1,"read_on":"2027-01-01","unit":"USD"}}}
```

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

