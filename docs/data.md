# Your data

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

The folder holds the token counts from 7 days before the start of the current month, in UTC. See "The horizon" in [The folder match](estimates.md#the-folder-match).
It also holds the totals of each local day for the last 400 days (`days.json`). See [Days, weeks and months](json-output.md#days-weeks-and-months).
These files supply the saved quota data:

- `quota-latest.json` and `quota-YYYY-MM.jsonl` hold Claude and Codex quota values and samples.
- `quota-sessions.json` shows which Claude limits are new. It holds at most 500 sessions. Each has a part of the SHA-256 digest of the session ID, the API time, the two used percents, and the times of the last change and the last status line.
- `refresh-state.json` holds the Codex refresh schedule. `codex-version.json` holds the key for a supported Codex executable.
- `limits-state.json` holds the Gemini, Kimi and Grok attempt results and schedules. `provider-limits.json` holds their last valid windows.
- `limits-gemini-YYYY-MM.jsonl`, `limits-kimi-YYYY-MM.jsonl` and `limits-grok-YYYY-MM.jsonl` hold limit samples.
- `agy-version.json` holds the key for a supported `agy` executable. `grok-version.json` holds the key for a supported `grok` executable.
- `grok-start.json` holds the time of the last Grok attempt. It keeps the limit of one attempt per hour.
- `config.json` holds the refresh switches and the `repo_tags` switch.
- `dedupe-`, `codex-dedupe-`, `kimi-dedupe-` and `grok-dedupe-YYYY-MM-DD.json` hold the keys of counted replies, events and turns.
  A `grok-dedupe-` file also holds other names of each turn. Its keys and names are hashes.
- `devindb-dedupe-YYYY-MM-01.json` holds the requests that `collect` counted from [Devin's own files](limits.md#devin-cli), by the UTC month of their first copy.
  In the name, `YYYY` is the year of that month plus 1000: `devindb-dedupe-3026-11-01.json` holds November 2026.
  Each has a hash of the request ID, the model name, the time and the token counts. A file holds at most 200,000 requests.
  Its list `left_out` holds hashes of requests that were left out because they can be counted already.
  `collect` keeps these files as long as the day rows, so that it knows a copy of an old request.
- `cursor-dedupe-` and `devin-dedupe-` files can remain from an earlier version. `collect` removes them by age.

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
For a Codex log that ends between the two rows of a request, `ledger.json` also keeps the digest, time, model and token counts of that request.
`ledger.json` also keeps the position in each log of Devin's folder store, with the name `devinlog`.
In `days.json`, the Devin mark has a `native` part. It holds the state of each Devin store and the place where the next read starts.
It also holds the dates with Devin use of an older version. It holds hashes of paths, not paths.
`status.json` stores Codex raw log totals for today, the week, the month and each UTC date in `codex_raw`.
That field holds only dates and token counts. It does not appear in command output.
`account-usage.json` holds UTC dates and raw Codex account totals, the fetch time, and the last attempt time and result.
It also holds an executable key for the retry schedule, but no account ID.
A reply can have at most 100 rows. The file keeps 62 days through today and can also hold a row for tomorrow.
The folder holds folder keys, but no raw log file path, session ID or text from a session.
Made tasks can also keep a repo folder name. See [Tasks from sessions](estimates.md#tasks-from-sessions).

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
| `status` and `usage` output | 950 KiB | Status fields, rolling windows and limits, plus the period rows that fit. See [The periods of status and usage](json-output.md#the-periods-of-status-and-usage). |

For dedupe and ledger files, the entry width includes the key, value, quotes, colon and comma.
One day of `grok-dedupe-` holds at most 200,000 entries and names. A turn past that does not count, and the sign `uncounted` goes on.
One month of `devindb-dedupe-` holds at most 200,000 requests, with the hashes in `left_out`. A request past that does not count, and the sign `uncounted` goes on.
The size tests use maximum key and model lengths, a 200-character folder key and maximum safe integer sums.
Subtract the JSON wrapper size from the cap, add one byte for the absent final comma, and divide by the entry width.
Round down for the entry count. Shorter entries can fit in greater numbers.

For a bucket month, multiply the slot count by the row count per slot and the average row size.
For each route and slot, count one row per model and folder-key pair. Add the JSON wrapper and omit the final comma.
Each route and month can add 32 model names. Extra names count under `other`.
The size test uses 33 names with `other`, one route and one 200-character folder key in every slot.
With maximum-length model names and maximum sums, it uses 36,063,190 bytes, about 367 bytes per row.

Direct Kimi use and Grok use have one fixed folder key, `unknown`. A Kimi row uses at most `S + M + 25 + 4 × D` bytes.
`S` is the largest slot ID width. `M` is the model name width. `D` is the largest token sum width.
The 25 bytes include the route, folder key, zero 1-hour cache write and separators. The row size includes its final comma.
A UTC day can add 100,000 Kimi entries of at most 100,000,000 tokens per column. Use `D = 14` to bound each column sum.
For `B = S + 25 + 4 × D`, the Kimi rows in a 31-day month use at most `2,976 × (32 × (B + 64) + B + 5) + 22` bytes.
The 5 bytes are for `other`. The 22 bytes are for the JSON wrapper less the last comma.
Even at `S = 9`, the Kimi rows use less than 15 MiB of the 40 MiB bucket cap.

Bucket files stay in the data folder. A typical month adds about 1 MB.
Extra routes or folder keys can put a month over 40 MiB.
If a bucket file in the store horizon exceeds this cap, `collect` stops with `store_too_large` and does not update the store.
The normal scan can resume when that month leaves the horizon. It cannot recover rows from logs that no longer exist.

The store checks at most 1,000 names in the data folder.
`collect` keeps the dedupe files of the store horizon and of the month before it. Then rows do not count twice if the clock shows the next month for one pass.
A Codex row without a running total is an exception.
Ten years of use give about 4 × 70 dedupe files, 12 × 10 bucket files and 17 other names, for 417 names.
The two price copies can add two names. The `devindb-dedupe-` files add at most one name for each month of the last 400 days and the month before them, about 15 names.

## The saved repo folder name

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
- `tasks_archive_refused`: 1 if `collect` could not read `tasks-archive.jsonl`, otherwise 0.
- `tasks_unpriced`: finished tasks that count in history and still lack a model split for some Claude or Codex use.
  An empty split counts as present.
- `repo_found`: lookups that found a name, including cache hits.
- `repo_none`: lookups that found no usable repo.
- `repo_refused`: lookups that did not pass a check.
- `repo_skipped`: lookups that reached a network root, the scan time limit or the lookup cap.

## Task history

### Frozen tasks

`collect` freezes a synced task once, more than 1 hour after its end, and only if the scan has no backlog.
A made task can freeze after more than 1 hour without a new row. It also needs a complete scan of the Claude and Codex logs.
If that scan has no backlog but is not complete, the task waits up to 24 hours after it closes. Then it freezes with the tokens that tokenmeter could read.
Rows that become readable after that can start a new task. Kimi and Grok files never delay a made task.
A made task that has not frozen stays until its last row is before the UTC month that holds the start of the horizon.
The history keeps the raw totals, model counts that fit, and features of the task at that time.
Invalid model data is ignored. Invalid raw totals still make the file unreadable.
Each read uses the current price table. It does not change the raw totals.
If a late session shares a slot with a frozen session, its saved cost cannot include tokens that already froze.
The freeze waits until the one-time re-read is complete.
A feature that you send after the freeze does not reach the frozen task. There is no command to unfreeze it.

### Price conversion of old tasks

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
but `made_store_refused` is above 0. For the repair, see [Error and empty states](commands.md#error-and-empty-states).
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

## The backfill

`collect` runs the backfill once for each route that has a reader and no mark in `days.json`.
The `proxy`, `kimi` and `grok` routes get their own marks.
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
The first read of Devin's files shares this time.
While old Devin use is not all read, a pass gives Devin at most 20 seconds of the time that is left.
If less than 1 second is left, that pass reads no log and no database of Devin.
Thus, with a low value, the `reason` of Devin can stay `backlog`.

For Grok Build, the backfill reads the `usage.json` files of all sessions, but it counts only the turns of the last 400 days. Turns from before the store horizon go to day totals only.
After that, `collect` does not read a file whose time is before the horizon. See [Known limits of Grok](limits.md#known-limits-of-grok).

If tokenmeter refuses a log folder (`unsafe`), the backfill is cut too.
A cut backfill still sets a route mark and does not resume. Days it did not reach stay as they are.
Each mark has `cutThrough`: `null` after a complete backfill, or the last date that can have incomplete data.
Periods use the latest non-null date from any route. A period that starts on or before that date has `full: false`.
The result of `collect` has `days_backfill`: `{"ran":true,"files":12,"rows":3400,"cut":false}`.
It reports whether the backfill ran, how many files it read and rows it added, and whether it ended early.

## Speed

A first `collect` of 100 generated Claude logs with 100,000 replies (148.6 MB) took 1.7 seconds.
`status` took 0.15 seconds. A `collect` with no new line took 0.2 seconds.
The measurements used version 0.14.0 on an Apple M1 Max with Node 22.22.3.

## After an update

Run `collect` once after an update. Then the snapshot has the fields and the price rule of the installed version.

### Claude logs

If the update changes the Claude parser revision, `collect` reads the Claude files it finds again once, within the normal budget.
The re-read lets it make tasks from Claude sessions inside the store horizon.
Only rows inside the horizon can add tokens. A row that already counts does not count twice in the token store.
If the month changes before the re-read ends, unread rows can fall outside the horizon.
A Codex file that `collect` had already read past its first row before the update to session tasks does not make a task.
A Codex row that predates the cache write split keeps its raw columns. tokenmeter does not count it again.
The first `collect` of a version that counts compacts adds the Claude compacts inside the store horizon to their days.
It reads a Codex log on from the place where the older version stopped. A compact before that place counts only if `collect` must read the full log again, for example after a restore from a backup.
A compact makes no new task near a finished task of the same session.
A completed version 1 backfill supplies the marks for Claude and Codex.

### Model prices since 0.16.0

In our data, Claude weighted counts fall by about a third. The latest Opus cache reads get half the previous weight.
Sonnet and Haiku also cost less than Opus. The change depends on which models you use.
Raw counts do not change, but finished tasks can show a different percent of the week.
For the tasks in the history, see [Price conversion of old tasks](#price-conversion-of-old-tasks).

### Grok Build

The first `collect` that counts Grok tokens reads the old Grok sessions. Thus totals of past days can go up.
Grok use that is also in the Claude log counts one time, so a total can go down. See [One count of Grok use](limits.md#one-count-of-grok-use).

### Devin

`collect` counts Devin use from Devin's own files. The first `collect` that does so reads the old use of the last 400 days.
Thus totals of past days can go up. See [The first read](limits.md#the-first-read).
The database needs Node 22.15 or later, or 23.10 or later in line 23.
On a date with Devin use from an older version, nothing is added. See [Dates with use from an older version](limits.md#dates-with-use-from-an-older-version).

Versions up to 0.14.0 count Devin replies in Claude logs as `proxy` use. That use stays there.
Devin is not in the `routes` lists, because older versions refuse a snapshot with a route that they do not know.

### Task sync

Versions before source sync can remove sourced entries with a plain sync.

### Fields in a snapshot from an older version

These fields have other values until the next `collect`:

- `basis_name`, `raw_low`, `raw_high`, `typical_pct` and `budget_pct` of an estimate are `null`.
- `queue` is `null`, and `queue_by_source` is empty.
- `self_check` is `null`, or it lacks some values. One version has only `n`, `hit_rate` and `error_factor`.
  A later one has no `width` and no `useful_rate`. This applies at the top level and in the stages.
  A snapshot from before 0.8.0 has no `under_floor`, and its `n` also counts the tasks under the floor.
  A value that is not there reads as `null`, and the other values stay.
- `price_from` of a finished task can be `null`. The proxy fields of a task can be `null`.
- The cache write columns of Codex totals can be `null`.
- The `routes` list can be empty.
- `tasks_archive_refused` and `tasks_unpriced` read as 0.

A window or a task line from an older version can lack `features`. It reads as having none.
The rules for a valid line of the estimate log apply to lines from older versions too.
The output shows a Cursor model name that an older version stored, with characters other than letters, digits, `.`, `_` and `-`, as `other`.

## How to use an older tokenmeter

### Go back to 0.19.0

0.19.0 opens the data folder, also with an open journal.
After you update again, Grok use and use from the logs do not count two times.
In 0.19.0, `periods` add both Grok counts (the stored Grok use and, under `proxy`, that of the Claude log), but `rolling` has no Grok row and shows only the use of the Claude log.
0.19.0 reads no file of Devin. It shows the Devin use that the data folder holds.
It does not read the `devindb-dedupe-` files, and it keeps them: the year in their names is 1000 years ahead, so they are never old.
Thus, after you update again, a request that `collect` counted before does not count again.
Devin has these limits:

- Devin use that 0.19.0 adds from its own records can count two times, also on dates from before you went back.
- After a long time with 0.19.0, some Devin use can be left out.
  A new request from before the store horizon that no pass read in time does not count, and `uncounted` goes on.

### Go back to 0.15.1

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

### Restore the history from before conversion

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

### Other older versions

Version 0.13.0 can read `tasks.jsonl` after a move to the archive. It and earlier versions never read `tasks-archive.jsonl`.
If an older version can read your data folder, these history limits apply:

- It keeps at most 5,000 tasks in `tasks.jsonl`. After a move to the archive, there is room for about 1,000 tasks. Version 0.13.0 can save archived tasks again, and those copies use the same room. Thus it can remove a task sooner. If it removes a task that is only in `tasks.jsonl`, that task is lost.
- It can freeze a task again if only the archive holds it. When you switch back, the copy in `tasks.jsonl` counts. The next archive write removes the archive copy.
- Version 0.13.0 drops provider estimate rows based on more than 5,000 tasks. Its next `collect` calculates new rows from the history it can read.
- Version 0.13.0 can make session tasks when only the archive has synced tasks. Updates keep those session tasks. The two types of task can count the same tokens.
- Versions 0.4.0 through 0.8.0 drop Kimi counts from task lines that they write again.
- Versions up to 0.8.0 keep only `app_server` when they write `config.json`. A stored `grok_limits: "off"` is then gone, and Grok is on again after an update. An older version that replaces an invalid `config.json` has the same effect.
- An older version drops the Grok entry when it writes `limits-state.json` or `provider-limits.json`. It does not write `grok-start.json`, so the hourly limit stays.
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
  Old Grok use that only `days.json` held does not come back, if its session is gone.
  If the store still has Grok rows, `collect` sets the sign `uncounted` just before the store horizon.
- It accepts a feature named `spent` and the stage `run`. Do not send a feature `spent`: the newer tokenmeter refuses it.
- It reads each field of an estimate and of the self-check by name. So it drops `typical_pct` and `budget_pct`, and `width`, `useful_rate` and `under_floor`.
- A build before 0.2.0 drops `basis_project` from estimate rows and `projects` from `self_check`. It ignores `basis_project` in the log.
- It does not know `queue`. It passes `queue` through unchecked, as it finds it in the snapshot, until its next `collect` writes a snapshot without it.
- A build before 0.3.0 ignores `account-usage.json`. It shows the label `Codex` and uses only the log totals.
- Build 0.3.0 skips proxy replies in Claude logs. Its `doctor` can include stored proxy keys in `cross_day_claude_keys`.
  When it writes a version 1 ledger, it drops `rev`. The current build then reads the Claude files again within the normal scan budget.

