# Tasks and estimates

tokenmeter makes tasks from your Claude and Codex sessions on its own. You can also send your own tasks and open items.
A sync that adds data stops the automatic session tasks. See [Tasks from sessions](#tasks-from-sessions).

An estimate needs at least 3 finished tasks and a ready calibration. The calibration uses the Claude week percent from the status line.
It starts again with each new week. So `estimate` gives no range (`basis: none`) until the Claude week is at 5 percent or more.
The calibration uses the usable steps before and after a reset inside the week. A usable step is at least 5 points in at least one hour. No step crosses the reset.
With fewer than two usable steps, the calibration counts the tokens and the percent from the reset. Then `estimate` gives no range until the week percent is 5 points higher than at the reset.
For Codex, the calibration stays at the use before the reset until the percent passes its old level.
A repo needs at least 9 finished tasks for its own range. The ranges can be wide.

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
Do not use these flag names as source names: `--data-dir`, `--claude-root`, `--codex-root`,
`--week-start`, `--backfill-ms`, `--min-age` and `--format`. `--help` and `-h` print the help there.
A plain sync counts refused entries and stores the rest. A named sync refuses the whole input if any entry or feature is refused.
The combined store accepts at most 500 windows and 500 open items. A sync over a combined limit makes no change.
Both sync commands use the same store lock as `collect`. If the lock is busy, they report `lock_held` and make no change.
Use the same version of tokenmeter for all sync commands.

Give each task a `type` tag, for example `feature`, `bug` or `docs`.
A task can also carry features, which are numbers. See [Features](#features).
An open item can carry a `stage` tag, the work stage of the item, for example `issue`, `plan` or `review`.
`collect` stores the stage in the estimate log, and the self-check shows its numbers for each stage.
See [The estimate log and the self-check](#the-estimate-log-and-the-self-check).
`tokenmeter tasks sync` refuses a window or an open item with a `stage` tag that is not a label, and counts it.
Such an item has no estimate and writes no line to the log.
`tokenmeter estimate` reads `{"items": [{"key": "I-1", "tags": {"type": "feature"}, "features": {"size": 150}}]}` from stdin.
It uses the type and the features to find similar tasks. See [The estimate](#the-estimate).
Set `subscription` to a provider ID to select it. The default is `claude`.
The accepted IDs are `claude`, `codex`, `proxy`, `cursor`, `gemini`, `kimi`, `devin`, `grok`, `together` and `proxy_other`.
Claude and Codex keep the transcript estimate shape. Other IDs return the provider estimate shape in `estimates`.
A provider with no estimate data returns `basis: "none"` and a reason. Devin use from [Devin's own files](limits.md#devin-cli) does not count toward tasks, so `devin` has no estimate basis.
If `estimate` cannot read `tasks-archive.jsonl`, it uses only `tasks.jsonl` and adds a `note` to the result for any provider.

A task or item can have a `project` tag, for example `"tags": {"project": "alpha"}`.
If it has no `project` tag, tokenmeter uses its `repo` tag. If it has both, `project` wins.
Tag names and values are case-sensitive.
For synced tasks and `estimate` items, tokenmeter takes the project only from the tags that you send.
For made tasks, tokenmeter can use the folder name of the main repo as the `repo` tag.
A session in a folder that is not in a Git repo gets no `repo` tag.
An item with neither tag uses only the shared candidates.

Choose a short, neutral value. tokenmeter keeps project values in task history, `status.json` and the estimate log.
No command removes a project value from these records on its own.
For transcript estimates, `estimate` output and `status.json` can show `guide_pct`.
This field has up to 3 past costs of the same project, without task labels.

## Tasks from sessions

`collect` makes tasks from Claude and Codex sessions only.
A Claude session and its subagents share one task. Each Codex session file is separate.
A task needs a row with a folder. A quiet hour ends the task. Later rows start a new task.
If a pass finds rows from more than one hour before a saved span, they make their own task.
A session that changes its folder stays one task. The task keeps each folder that the session used, up to 16.
If two sessions use the same folder in the same 15-minute slot, they split the rows of that folder evenly.
A task shares a folder only from its first row to its last row in that folder.
If the session returns to a folder, the task also shares the time between visits.
While a task is open, the folder of the last row stays open.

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

## Features

A feature is a name and a number.
Send features in the `features` object of a window or an open item.
`tokenmeter estimate` takes them in its items in the same way.
A window, an item and a finished task each keep at most 16 features.

- A name has 1 to 16 characters. It starts with a lower-case letter. The other characters are lower-case letters, digits or `_`.
- The names `elapsed_hours`, `constructor`, `type`, `all`, `none` and `spent` are reserved. tokenmeter refuses them.
  The last four are basis names of the estimate (see "The estimate"), so no feature can take them.
  A stored window, item or task that already has a feature `spent` stays. tokenmeter reads it without that feature and counts it in `features_refused`.
  The freeze drops the feature from the task history.
  A line of the estimate log that holds the feature `spent` is not valid. See [The estimate log and the self-check](#the-estimate-log-and-the-self-check).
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
A window or a task line that has no `features` reads as having none.

## The estimate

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
A tool that maps `basis_name` to its own words shows its default word for `spent` until it learns the name.

An estimate with a basis has these fields, in this order, after `key`, `subscription`, `basis` and `basis_name`:

- `low_pct` and `high_pct`: the range, in percent of the week.
- `raw_low` and `raw_high`: the same range in raw tokens.
  The raw range is the weighted range times the median raw tokens for each weighted token of the finished tasks of the candidate.
  So the two ranges have the same factor between their ends.
  For a project range, the median uses all project tasks with a cost. For `spent`, it uses all finished tasks.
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

## The queue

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
The six sums can be `null`. With no named sources, the list is empty.
The queues reflect the last `collect`.

- With no open item, `count` is 0 and every sum is 0.
- When the size of the week is not known, or fewer than 3 finished tasks have a cost, `count` stays and the six sums are `null`.
- With more than 500 open items, `queue` is `null`.
- A `queue` that is not valid reads as `null`.
  It does not make the store corrupt.

## The folder match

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
  `tokenmeter: warning: 1 folder key comes from 2 or more different paths (windows T-1, T-2). Their rows merge. See https://github.com/dean0x/tokenmeter/blob/main/docs/estimates.md#the-folder-match`
  Version 0.16.0 and older versions name the README there, not this page.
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

## The estimate log and the self-check

`collect` keeps a log of the ranges that it showed. The self-check compares eligible ranges with the cost of the finished tasks at current prices.

The log has one file for each month in the data folder: `estimates-YYYY-MM.jsonl`. The month is the UTC month of the line time.
A line has these fields:

- `at`: the time, in milliseconds.
- `key`, `basis` and `basis_name`: as in the estimate.
- `features`: the names of the features of the item, at most 16. It holds no values.
- `stage`: the `stage` tag of the item, or `null` when the item has none. A line with the basis name `spent` has the stage `run`.
- `basis_project`: the project value for a project range, or `null` for a shared range or no basis. A line without this field reads it as `null`.
- `low` and `high`: the range in weighted tokens. Both are `null` with no basis.
- `estimator`: the rule version. The walk-forward rule is `2`. The feature range rules are `3`.
  The per-repo shift is `4`. Model prices are `5`. An absent or `null` value means version 1.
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
A value that is not there reads as `null`, and the other values stay.
A wrong value in `self_check` makes the whole `self_check` `null`, except for `stages` and `projects`.
A bad or absent map reads as `null`. The other fields stay.
A band that is not the band of its `n` is a wrong value. So is a number, or a `stages` object, when `n` is `null`.
So is a `width` under 1, a `useful_rate` outside 0 to 1, and a `useful_rate` above `hit_rate`.
So is an `under_floor` that is not a whole number from 0, that makes more than 30 with `n`, or that comes with an `n` of `null`.
When `n` is `null`, `projects` reads as `null` without a change to the other fields.
`tokenmeter estimate` does not read or write the log.

