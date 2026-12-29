// The commands and flags of tokenmeter. The argument parser and the help both
// read these tables, so a new command or flag is in the help from the start.

import { configKeys } from "./config.ts";

interface FlagInfo {
  readonly value: string;
  readonly text: string;
}

const FLAGS = {
  "--data-dir": { value: "<folder>", text: "Use this data folder." },
  "--claude-root": { value: "<folder>", text: "Read the Claude logs from this folder." },
  "--codex-root": { value: "<folder>", text: "Read the Codex logs from this folder." },
  "--cursor-root": { value: "<folder>", text: "Read the Cursor records of Subswitch from this folder." },
  "--week-start": { value: "<day>", text: "First day of the week: sun, mon, tue, wed, thu, fri or sat." },
  "--backfill-ms": { value: "<ms>", text: "Time budget of the backfill, from 1000 to 600000 milliseconds." },
  "--min-age": { value: "<seconds>", text: "Skip the pass if the last good collect is not older than this." },
  "--format": { value: "<format>", text: "Output format. sessions: json (default) or table. cost: text (default) or json." },
} as const satisfies Readonly<Record<`--${string}`, FlagInfo>>;

export type FlagName = keyof typeof FLAGS;

interface CommandInfo {
  // The words after the command, as the help shows them.
  readonly args?: string;
  readonly text: string;
  readonly flags: readonly FlagName[];
}

const ROOT_FLAGS = ["--data-dir", "--claude-root", "--codex-root", "--cursor-root"] as const;

export const COMMANDS = {
  collect: { text: "Read new log lines and update the data folder.", flags: [...ROOT_FLAGS, "--backfill-ms", "--min-age"] },
  status: { text: "Print limits, use and estimates from the last collect.", flags: ["--data-dir", "--week-start"] },
  usage: {
    args: "[<session>]",
    text: "Print the same as status, with more models. With <session>, it is the same as cost <session>.",
    flags: ["--data-dir", "--week-start"],
  },
  sessions: { text: "Show the context use of recent sessions.", flags: ["--claude-root", "--codex-root", "--format"] },
  cost: {
    args: "[<session>]",
    text: "Show what one session cost at API list prices. With no <session>: the session that runs it, or the newest of this folder.",
    flags: ["--data-dir", "--claude-root", "--codex-root", "--format"],
  },
  tasks: { text: "Print the tasks with their shares of the week.", flags: ["--data-dir"] },
  "tasks sync": { text: "Replace the task windows and open items that have no source. Reads JSON from stdin.", flags: ["--data-dir"] },
  "tasks sync-source": {
    args: "<name>",
    text: "Replace the task windows and open items of one source. Reads JSON from stdin.",
    flags: ["--data-dir"],
  },
  estimate: { text: "Print estimates for open items. Reads JSON from stdin.", flags: ["--data-dir"] },
  doctor: { text: "Print counters and the state of the data folder and log folders.", flags: ROOT_FLAGS },
  config: { args: "[<key> on|off]", text: `Print the switches, or set one: ${configKeys.join(", ")}.`, flags: ["--data-dir"] },
  record: { text: "Copy stdin to stdout and store the Claude rate limits.", flags: [] },
  statusline: { text: "Store the Claude rate limits from stdin and print one status line.", flags: [] },
  hud: { text: "Print the provider limits. Can start one refresh.", flags: [] },
  refresh: { text: "Internal: update the provider limits without output. hud starts it.", flags: [] },
} as const satisfies Readonly<Record<string, CommandInfo>>;

export type CommandName = keyof typeof COMMANDS;

export function isFlagName(value: string): value is FlagName {
  return Object.hasOwn(FLAGS, value);
}

export function isCommandName(value: string): value is CommandName {
  return Object.hasOwn(COMMANDS, value);
}

export const HELP_FLAGS: readonly string[] = ["--help", "-h"];
export const VERSION_FLAGS: readonly string[] = ["--version", "-v"];

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

type HelpRow = readonly [name: string, text: string];

const COMMAND_NAMES = Object.keys(COMMANDS).filter(isCommandName);
const FLAG_NAMES = Object.keys(FLAGS).filter(isFlagName);
const HELP_ROW: HelpRow = [HELP_FLAGS.join(", "), "Print this help."];

function section(title: string, rows: readonly HelpRow[]): string {
  const width = Math.max(...rows.map(([name]) => name.length));
  return [`${title}:`, ...rows.map(([name, text]) => `  ${name.padEnd(width)}  ${text}`)].join("\n");
}

function usageOf(name: CommandName): string {
  const { args }: CommandInfo = COMMANDS[name];
  return args === undefined ? name : `${name} ${args}`;
}

function commandRow(name: CommandName): HelpRow {
  return [usageOf(name), COMMANDS[name].text];
}

function flagRow(name: FlagName): HelpRow {
  return [`${name} ${FLAGS[name].value}`, FLAGS[name].text];
}

function generalHelp(): readonly string[] {
  return [
    "tokenmeter counts Claude Code and Codex tokens on your own machine.",
    "Usage: tokenmeter <command> [flags]",
    section("Commands", COMMAND_NAMES.map(commandRow)),
    section("Flags", [...FLAG_NAMES.map(flagRow), HELP_ROW, [VERSION_FLAGS.join(", "), "Print the version."]]),
    "To see the flags of one command, run: tokenmeter <command> --help",
  ];
}

function commandHelp(topic: CommandName): readonly string[] {
  const { text, flags }: CommandInfo = COMMANDS[topic];
  const children = COMMAND_NAMES.filter((name) => name.startsWith(`${topic} `));
  return [
    `Usage: tokenmeter ${usageOf(topic)}${flags.length === 0 ? "" : " [flags]"}`,
    text,
    ...(children.length === 0 ? [] : [section("Related commands", children.map(commandRow))]),
    section("Flags", [...flags.map(flagRow), HELP_ROW]),
  ];
}

// The help of one command, or of the program when `topic` is null.
export function renderHelp(topic: CommandName | null): string {
  return (topic === null ? generalHelp() : commandHelp(topic)).join("\n\n");
}
