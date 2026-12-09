# Security policy

## Supported versions

Only the latest published version of `@dean0x/tokenmeter` gets fixes.

## What tokenmeter reads and contacts

By default, tokenmeter needs no credentials and makes no direct network requests.

### Local sources

| Source | Files or input |
|---|---|
| Claude | `.jsonl` transcripts under `~/.claude/projects`, or under `--claude-root`. `record` and `statusline` read rate limits from stdin. `record` also copies stdin to stdout. |
| Codex | `rollout-*.jsonl` files under `~/.codex/sessions`, or under `--codex-root` for `collect`. `refresh` uses only the tails of recent logs at the default root. |
| Cursor use through subswitch | Each port folder can have `cursor-usage.jsonl` and `cursor-usage.1.jsonl` through `cursor-usage.7.jsonl`. The root is `--cursor-root`, then `$XDG_CACHE_HOME/subswitch/cursor-usage` if the cache path is absolute, then `~/.cache/subswitch/cursor-usage`. |
| Direct Kimi use | `~/.kimi-code/sessions/wd_<dirname>_<12 hex>/session_<uuid>/agents/main/wire.jsonl`. The reader skips lines without the literal `"usage.record"` before it parses JSON. It keeps timestamps, token counts and fixed model IDs, not session text. |
| Kimi limits | If `kimi_limits` is on, `refresh` reads the contents of at most one slot file. It can check metadata for both `~/.kimi-code/credentials/kimi-code.json` and `~/.kimi-code/credentials/kimi-code-env-0e4f99c69cc27850.json`. |
| Gemini | No local Gemini or `agy` files. `refresh` reads the reply from `agy usage --json` and keeps numbers and fixed IDs, not reply text. |
| Tasks | `tasks sync` and `estimate` read JSON from stdin. |

The data folder also supplies these tokenmeter files:

- Store: `store.json`, `ledger.json`, `buckets-YYYY-MM.json`, `days.json`, `dedupe-YYYY-MM-DD.json` and the equivalent `codex-`, `cursor-` and `kimi-` dedupe files.
- Reports and tasks: `status.json`, `windows.json`, `tasks.jsonl`, `estimates-YYYY-MM.jsonl` and `provider-estimates-YYYY-MM.jsonl`.
- Claude and Codex quotas: `quota-latest.json` and `quota-YYYY-MM.jsonl`.
- Codex account requests: `refresh-state.json`, `codex-version.json` and `account-usage.json`.
- Gemini and Kimi: `limits-state.json`, `provider-limits.json`, `limits-gemini-YYYY-MM.jsonl` and `limits-kimi-YYYY-MM.jsonl`.
- Gemini executable check: `agy-version.json`.
- Switches: `config.json`.

### Programs and services

| Program | Switch and default | Service |
|---|---|---|
| `codex --version` and `codex app-server` | `app_server` is on when `config.json` is absent. | The installed Codex CLI can contact OpenAI for account rate limits and daily token totals. |
| `agy --version` and `agy usage --json` | `gemini_limits` is off by default. | The installed `agy` CLI contacts Google with its own sign-in. |
| `tokenmeter refresh` | `kimi_limits` is off by default. | HTTPS GET to `https://api.kimi.com/coding/v1/usages` for `kimi-code.json`, or `https://api.kimi.ai/coding/v1/usages` for the global slot. |

If a valid `config.json` omits a switch, that switch is off. An invalid file sets all switches off.
Cursor has no account limit switch. tokenmeter does not run Kimi or Cursor programs.

Each Kimi file can send its access token only to its own host, in the authorization header.
A non-private file or two slot files give unknown limits and no request.
tokenmeter does not store, log or refresh the token. It does not read Kimi configuration or use Kimi environment overrides.
The limits store holds fixed IDs, checked numbers, outcome codes and, for a hold, a digest of file metadata only.

`status`, `usage`, `record` and `statusline` start no process.
`hud` can start one detached Node process for tokenmeter's `refresh` command per call.
Only `refresh` can start either provider CLI, and only when its switch is on.
`refresh` reads tokenmeter's package version from `package.json` for the Codex request.
It attempts `agy usage --json` at most once every five minutes per data folder.

Turn on `gemini_limits` in one data folder per machine.
Each enabled folder has its own schedule, so two folders can make twice as many `agy` calls.

## Report a problem

Do not open a public issue for a security problem.

1. Go to the **Security** tab of this repository.
2. Select **Report a vulnerability**.
3. Give the version, your platform and the steps that show the problem.

You get an answer in 7 days or less.
A fix goes into a new version.
The release notes state the effect of the fix.
