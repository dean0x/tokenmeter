# Setup

## Install

Use Node 22.0 or newer.

```sh
npm install --global @dean0x/tokenmeter
```

To stay on one version, add it to the package name, for example `@dean0x/tokenmeter@0.20.0`.
The pages use the installed command `tokenmeter`.

## Install from source

From a source checkout, install the development dependencies first. The tests need Node 22.18 or newer.
Run `npm run build` before you run the command.

```sh
npm ci
npm run build
./bin/tokenmeter.js status
```

In a source checkout, use the full path of `bin/tokenmeter.js` in place of `tokenmeter`.

## The status line

You can use tokenmeter alone, or in front of your own status line command.
Other tools can read the [JSON commands](json-output.md#the-json-commands-for-other-tools).

### Alone, as the Claude Code status line

Set the status line command in the settings of Claude Code, `~/.claude/settings.json`:

```json
{
  "statusLine": { "type": "command", "command": "tokenmeter statusline" }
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
  If Claude sets the week back before its reset time, the burn counts from that point.
- `forecast not known yet` shows for about 5 hours after such a point.
  The old percent of an idle session does not replace a newer one. For the exceptions, see [the JSON output](json-output.md#what-it-counts).
- `runs out in` shows only when the week limit runs out before the reset.
- `today` is the weighted Claude count for today, at the price rule of the last `collect`. The age is the age of that result.
  A count that rounds to 1000 of a unit uses the next unit, for example `1M` instead of `1000k`. The largest text is `>999B`.

The week percent comes with the first reply of a session. The forecast starts after the first 3 percent of the week.
With no result of `collect`, the line has the week and the forecast only.
With no data folder, or an unsafe one, the line is `tokenmeter: no data`.
The line is plain ASCII and has at most 80 characters before the newline.
The command prints nothing on stderr and always exits 0.
It does not run `collect`. To schedule `collect`, see [Keep the numbers fresh](#keep-the-numbers-fresh).

To try it, run: `echo '{}' | tokenmeter statusline`.

To undo, remove the `statusLine` key, or put your old value back.

### In front of any other status line command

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

## Keep the numbers fresh

The status line commands do not run `collect`.
Run `collect` every 5 minutes. It reads the logs.
Run `hud` every 5 minutes too. It starts the refresh of the Codex account data and of the Gemini, Kimi and Grok limits that are on.
This is a line for `crontab -e`:

```
*/5 * * * * export PATH=/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin; tokenmeter collect >/dev/null 2>&1; tokenmeter hud >/dev/null 2>&1
```

`PATH` must have the folders of `node` and `tokenmeter`. For the refresh, it must also have the folders of `codex`, `agy` and `grok`, if you use them. The refresh uses these three only from folders that your group and other users cannot write to. It skips `/opt/homebrew/bin` if the group can write there, which is the Homebrew default.
On macOS you can use a launchd job with `StartInterval` set to 300 instead.

For Devin CLI, the `node` of the job must be 22.15 or later (23.10 or later in line 23) to read Devin's database.
If Devin uses `DEVIN_SESSIONS_DIR` or `XDG_DATA_HOME`, set the same value in the job. See [Devin CLI](limits.md#devin-cli).

## Time zone

Today and the month follow the time zone of the process.
`TZ` sets the zone, for example on a remote server: `TZ=Europe/Berlin tokenmeter collect`.
For the full rules, see [Time](json-output.md#time).
