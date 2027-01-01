# Security policy

## Supported versions

Only the latest published version of `@dean0x/tokenmeter` gets fixes.

## What tokenmeter reads and contacts

By default, tokenmeter needs no credentials and makes no direct network requests.

### Local sources

| Source | Files or input |
|---|---|
| Claude | `.jsonl` transcripts and the `calls.jsonl.record` file of each session under `~/.claude/projects`, or under `--claude-root`. `record` and `statusline` read the rate limits, the session ID and the API time from stdin. `record` also copies stdin to stdout. [`cost`](#the-cost-of-one-session) can read other folders. |
| Codex | `rollout-*.jsonl` files under `~/.codex/sessions`, or under `--codex-root` for `collect` or `sessions`. `refresh` uses only the tails of recent logs at the default root. [`cost`](#the-cost-of-one-session) can read other folders. |
| Direct Kimi use | `~/.kimi-code/sessions/wd_<dirname>_<12 hex>/session_<uuid>/agents/main/wire.jsonl`. The reader skips lines without the literal `"usage.record"` before it parses JSON. It keeps timestamps, token counts and fixed model IDs, not session text. |
| Kimi limits | If `kimi_limits` is on, `refresh` reads the contents of at most one slot file. It can check metadata for both `~/.kimi-code/credentials/kimi-code.json` and `~/.kimi-code/credentials/kimi-code-env-0e4f99c69cc27850.json`. |
| Gemini | No local Gemini or `agy` files. `refresh` reads the reply from `agy usage --json` and keeps numbers and fixed IDs, not reply text. |
| Grok Build use | `usage.json` and `summary.json` of each session, in `sessions/<group>/<id>/` and `agent-host/sessions/<id>/` of the Grok home. The home is `GROK_HOME` if it is absolute, else `~/.grok`. See [Grok Build files](#grok-build-files). |
| Grok limits | It checks the path, owner, mode, size and time of the program file, which can be in `~/.grok`. `refresh` reads the reply from `grok usage --json` and keeps numbers and fixed IDs, not reply text. |
| Devin CLI use | `sessions.db` with its side files, and `sessions/<id>/log.jsonl`, in the Devin folders. See [Devin files](#devin-files). |
| Tasks | `tasks sync` and `estimate` read JSON from stdin. |

The data folder also supplies these tokenmeter files:

- Store: `store.json`, `ledger.json`, `buckets-YYYY-MM.json`, `days.json`, `dedupe-YYYY-MM-DD.json` and the equivalent `codex-`, `kimi-` and `grok-` dedupe files.
- Devin requests: `devindb-dedupe-YYYY-MM-01.json` (the year in the name is the real year plus 1000), with a hash of each request ID, the model name, the time and the token counts.
  Its list `left_out` holds hashes of requests that were left out because they can be counted already.
- From an earlier version: `cursor-` and `devin-` dedupe files, and in `days.json` the Devin prompt counts by day and model, and the times of Devin notes.
- Reports and tasks: `status.json`, `windows.json`, `made-tasks.json`, `tasks.jsonl`, `tasks-archive.jsonl`, `estimates-YYYY-MM.jsonl` and `provider-estimates-YYYY-MM.jsonl`.
- Claude and Codex quotas: `quota-latest.json` and `quota-YYYY-MM.jsonl`.
- Claude sessions of the status line: `quota-sessions.json`, with a part of the SHA-256 digest of the session ID, the API time, the two used percents, and the times of the last change and the last status line. It holds at most 500 sessions, and not the session ID.
- Codex account requests: `refresh-state.json`, `codex-version.json` and `account-usage.json`.
- Gemini, Kimi and Grok: `limits-state.json`, `provider-limits.json`, `limits-gemini-YYYY-MM.jsonl`, `limits-kimi-YYYY-MM.jsonl` and `limits-grok-YYYY-MM.jsonl`.
- Gemini executable check: `agy-version.json`.
- Grok executable check: `grok-version.json`.
- Grok start record: `grok-start.json`, with the time of the last attempt.
- Switches: `config.json`.

`tasks.jsonl` and `tasks-archive.jsonl` store finished task labels, tags, times, token counts and features.
They can store repo names and Claude and Codex model family names, but not log paths or session IDs from session tasks.
The archive has limits of 20,000 lines and 48 MiB. tokenmeter writes both files with mode 0600.
Only the newest 20,000 tasks count across both files. The newest 5,000 stay at any age.
For the rest, `collect` removes tasks that ended more than 400 whole UTC days ago when it can freeze tasks.
Version 0.13.0 reads `tasks.jsonl` but ignores the archive.

Before a price conversion, `collect` can save `tasks-old-prices.jsonl` and `tasks-archive-old-prices.jsonl` with mode 0600.
Tokenmeter does not read the contents of these copies or replace them. They can contain saved repo and model names.
These copies hold saved task labels, tags and times and stay until you remove them, even after the 400-day limit.
To remove saved repo names from the data folder, follow [the steps in the docs](docs/data.md#the-saved-repo-folder-name).

Model prices come only from the package. No command fetches prices or sends model names to look them up.

### Grok Build files

`collect` lists the folder names under `sessions` and `agent-host/sessions` of the Grok home.
It opens two files of a session and no other file there:

- `usage.json`, for the token counts of each turn.
- `summary.json`, of which it uses only the kind of the session, to find a subagent.

It keeps times, token counts, model names and hashed keys.
A model name that could hold an address or a path counts as `other`.
It stores and prints no title, path, ID or text of a Grok session.
It never opens the chat files or the sign-in file of Grok. It creates, changes and deletes nothing in the Grok home.

The home, its parent and each folder that `collect` enters must be real folders that the current user owns.
Those folders must not permit group or world writes.
Each of the two files must be a regular file that the current user owns, with only one hard link.
The two files must not permit group or world write or execute.
`usage.json` must not be empty or exceed 4 MiB. `summary.json` must not exceed 1 MiB.
`doctor` checks the home folder and opens no file in it.

### Devin files

`collect` reads the token counts that Devin CLI saved on this computer. It opens these files and no other file of Devin:

- `sessions.db`, the database, with its side files `sessions.db-wal` and `sessions.db-shm`.
  It looks at `sessions.db-journal`, and reads nothing from it.
- `sessions/<id>/log.jsonl`, the log of a session in the folder store.

[Where Devin keeps its use](docs/limits.md#where-devin-keeps-its-use) names the folders.
It never opens a sign-in file, a settings file, an export or a file of the Devin Desktop app.

tokenmeter creates, changes and deletes nothing in a Devin folder. It reads also while Devin is open.
This has two effects. If Devin closes at the same moment as a read, its two side files can stay next to the database.
An empty side file can also appear. Devin uses or removes these files at its next start.

A helper process of tokenmeter reads the database. It starts with an empty environment, and only it loads SQLite.
SQLite loads chat rows into the memory of the helper to find the numbers.
No chat text, title, path or request ID leaves the helper, and nothing is copied to the disk.
`collect` reads a log of the folder store itself. It takes the checked fields of a reply and drops the text of the line.

tokenmeter keeps a hash of the request ID, the model name, the time and the token counts.
A model name that could hold an address or a path counts as `other`.
To go on at the next run, it also keeps a hash of the path of each database, folder store and log, with numbers about the file.
It stores and prints no title, path, ID or text of a Devin session.

The database and its side files must be regular files that the current user owns, with only one hard link.
Each log must be the same. These files must not permit group or world write or execute.
The two folders above a database, the folder store, its parent and each session folder must be folders that the current user owns.
Those folders must not permit group or world writes, and none of them can be a link.
A log must not exceed 4 GiB. A row or a line over 8 MiB does not count.
`doctor` looks at the names of the Devin places and opens no file there.

### Recent session reads

`sessions` reads bounded tails of recent Claude transcripts, Codex rollouts and Kimi main-agent wire logs.
It does not read or write the tokenmeter data folder. It writes no file and makes no network call.
It reports fixed fields and numbers. It does not report paths, model names or transcript text.
If a source ID has UUID syntax, the command reports a 12-character hexadecimal digest. Otherwise the ID is null.

Claude and Codex root overrides must be absolute as typed. A relative root is `unsafe` and the command does not scan it.
A Claude or Codex root can be a chain of links to a directory. The command does not check root or folder ownership.
It rejects symbolic links below each canonical root. Each folder must resolve inside that root.
When it opens a log, the command uses `O_NOFOLLOW` and requires a regular file that the current user owns.
The device and inode must match the values from the scan. A file swap gives `unreadable` and no content.
Claude and Codex logs can have hard links.

The Kimi root, its parent and each folder below the root must be real folders that the current user owns.
Those folders must not permit group or world writes. The Kimi wire must be private and have only one hard link.
The wire file must not exceed 256 MiB.

### The cost of one session

`tokenmeter cost` and `tokenmeter usage <session>` read only logs and saved data.
They write no file, start no process and open no network connection.

They read these sources:

- The logs of one session and of its subagents. They search the [log folders](docs/commands.md#log-folders) of Claude Code and Codex.
- For Codex, also the logs in the archive folder `archived_sessions`, beside the session folder. With `--codex-root`, they do not read this folder.
- A compressed Codex log, unpacked in memory only. This needs Node 22.15 or newer.
- To choose a session, the names, times and first rows of other Claude Code and Codex logs.
- For an ID that matches no Claude Code or Codex log, the names of the Kimi session files.
- The variables `CLAUDE_CODE_SESSION_ID`, `CODEX_SESSION_ID`, `CODEX_THREAD_ID`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, and the current folder.
- The saved data in the data folder, for the share of the week.

The link and file checks of [`sessions`](#recent-session-reads) also apply to these Claude Code and Codex logs.

An output can hold this data:

- The 12-character ID of the session, of its main session, of another session of the folder and of listed sessions.
- The last part of the folder name of a session. For a session that started in your home folder, this is your account name.
- Model names, times, token counts, dollar amounts and shares of the week.

It holds no full session ID, no path and no session text.
`repo_tags off` does not hide the folder name, because `cost` saves nothing.

### Programs and services

| Program | Switch and default | Service |
|---|---|---|
| `codex --version` and `codex app-server` | `app_server` is on when `config.json` is absent. | The installed Codex CLI can contact OpenAI for account rate limits and daily token totals. |
| `agy --version` and `agy usage --json` | `gemini_limits` is off by default. | The installed `agy` CLI contacts Google with its own sign-in. |
| `grok --version` and `grok usage --json` | `grok_limits` is on by default. | The installed `grok` CLI contacts its own service with its own sign-in. |
| `tokenmeter refresh` | `kimi_limits` is off by default. | HTTPS GET to `https://api.kimi.com/coding/v1/usages` for `kimi-code.json`, or `https://api.kimi.ai/coding/v1/usages` for the global slot. |

If a valid `config.json` omits `grok_limits` or `repo_tags`, that switch is on. All other omitted switches are off.
An invalid file sets all switches off.
tokenmeter does not read the system keychain or contact Cursor.
tokenmeter does not run Kimi, Cursor or Devin programs.

Each Kimi file can send its access token only to its own host, in the authorization header.
A non-private file or two slot files give unknown limits and no request.
tokenmeter does not store, log or refresh the token. It does not read Kimi configuration or use Kimi environment overrides.
The limits store holds fixed IDs, checked numbers, outcome codes and, for a hold, a digest of file metadata only.

`status`, `usage`, `record`, `statusline`, `sessions` and `cost` start no process.
`collect` can start the Node helper of tokenmeter that reads a [Devin database](#devin-files).
`hud` can start one detached Node process for tokenmeter's `refresh` command per call.
Only `refresh` can start any provider CLI, and only when its switch is on.
`refresh` reads tokenmeter's package version from `package.json` for the Codex request.
It attempts `agy usage --json` at most once every five minutes per data folder.
It attempts `grok usage --json` at most once per hour per data folder.

Turn on `gemini_limits` in one data folder per machine.
Each enabled folder has its own schedule, so two folders can make twice as many `agy` calls.
The same applies to `grok` calls, because `grok_limits` is on by default in each data folder.

## Report a problem

Do not open a public issue for a security problem.

1. Go to the **Security** tab of this repository.
2. Select **Report a vulnerability**.
3. Give the version, your platform and the steps that show the problem.

You get an answer in 7 days or less.
A fix goes into a new version.
The release notes state the effect of the fix.
