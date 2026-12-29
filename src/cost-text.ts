// The answer of `cost`: the JSON data and the text for a person. It reads and writes no file.
// Both take their values from the count and the finder, which hold no path and no full ID.

import { err, ok, type Result, type TokenRecord } from "./core.ts";
import type { CostGroup, Reason, ReasonCode, SessionCost } from "./cost.ts";
import type { CostAgent } from "./cost-files.ts";
import type { FindFailure, ListedSession, OtherSession } from "./cost-session.ts";
import type { Zone } from "./periods.ts";
import { COST_PRICE_READ_ON, COST_PRICE_RULE } from "./prices.ts";
import { spanText, tokensText } from "./statusline.ts";

// How much higher the total of Claude Code itself was, in percent, when compared with this count.
export const CLAUDE_CODE_TOTAL_HIGHER_PCT = { usual: 4, worst: 68 } as const;

export type ShareReason = "not_collected" | "not_ready" | "other_log_folder" | "data_unreadable";

// The share of one week of one subscription, or why it is not known.
export type WeekShare =
  | { readonly agent: CostAgent; readonly pct: number; readonly reason: null }
  | { readonly agent: CostAgent; readonly pct: null; readonly reason: ShareReason };

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

export interface TokensData {
  readonly input: number;
  readonly cache_write_5m: number;
  readonly cache_write_1h: number;
  readonly cache_read: number;
  readonly output: number;
}

export interface GroupData {
  readonly requests: number;
  readonly tokens: TokensData;
  readonly cost_usd: number | null;
  readonly unpriced: number;
}

export interface CostData extends GroupData {
  readonly session: {
    readonly id: string;
    readonly agent: CostAgent;
    readonly folder: string | null;
    readonly root: string | null;
    readonly started_at: number | null;
    readonly last_reply_at: number | null;
    readonly selected_by: SessionCost["selectedBy"];
  };
  readonly partial: boolean;
  readonly can_be_too_high: boolean;
  readonly reasons: readonly Reason[];
  readonly basis: "logged_requests";
  readonly claude_code_total_higher_pct: typeof CLAUDE_CODE_TOTAL_HIGHER_PCT | null;
  readonly models: readonly (GroupData & { readonly model: string })[];
  readonly lead: GroupData & { readonly compact: GroupData | null };
  readonly subagents: GroupData & { readonly count: number };
  readonly copied_replies: number;
  readonly other_session: OtherSession | null;
  readonly week_shares: readonly WeekShare[];
  readonly prices: { readonly rule: number; readonly read_on: string; readonly unit: "USD" };
}

const SIX_DECIMALS = 1e6;

const tokensData = (tokens: TokenRecord): TokensData => ({
  input: tokens.input,
  cache_write_5m: tokens.cacheWrite5m,
  cache_write_1h: tokens.cacheWrite1h,
  cache_read: tokens.cacheRead,
  output: tokens.output,
});

const groupData = (group: CostGroup): GroupData => ({
  requests: group.requests,
  tokens: tokensData(group.tokens),
  cost_usd: group.usd === null ? null : Math.round(group.usd * SIX_DECIMALS) / SIX_DECIMALS,
  unpriced: group.unpriced,
});

// Each object is built field by field, so a new field of the count does not reach the output.
export function costData(session: SessionCost, shares: readonly WeekShare[]): CostData {
  const { lead, subagents, otherSession } = session;
  return {
    session: {
      id: session.id, agent: session.agent, folder: session.folder, root: session.root,
      started_at: session.startedAt, last_reply_at: session.lastReplyAt, selected_by: session.selectedBy,
    },
    ...groupData(session.total),
    partial: session.partial,
    can_be_too_high: session.canBeTooHigh,
    reasons: session.reasons.map(({ code, count }) => ({ code, count })),
    basis: "logged_requests",
    claude_code_total_higher_pct: session.agent === "claude" ? CLAUDE_CODE_TOTAL_HIGHER_PCT : null,
    models: session.models.map((row) => ({ model: row.model, ...groupData(row) })),
    lead: { ...groupData(lead), compact: lead.compact === null ? null : groupData(lead.compact) },
    subagents: { count: subagents.count, ...groupData(subagents) },
    copied_replies: session.copiedReplies,
    other_session: otherSession === null ? null
      : { id: otherSession.id, agent: otherSession.agent, last_write_at: otherSession.last_write_at },
    week_shares: shares.map((share) => ({ agent: share.agent, pct: share.pct, reason: share.reason }) as WeekShare),
    prices: { rule: COST_PRICE_RULE, read_on: COST_PRICE_READ_ON, unit: "USD" },
  };
}

// ---------------------------------------------------------------------------
// Text: shared parts
// ---------------------------------------------------------------------------

const COLUMNS = 80;
const PRINTABLE = /^[\x20-\x7E]*$/;
const FOLDER_CHARS = 40;
// The width of the first column of the two tables. The other widths add up to the rest of 80.
const LABEL_WIDTH = 22;
const COLUMN_WIDTHS = [8, 8, 12, 11, 8, 11] as const;

const AGENT_NAMES: Readonly<Record<CostAgent, string>> = { claude: "Claude Code", codex: "Codex" };
const WEEK_NAMES: Readonly<Record<CostAgent, string>> = { claude: "Claude", codex: "Codex" };

// The last step of each text: a value that got through with a control character, a line break
// included, or that is too wide is an error, never an output.
function checked(lines: readonly string[]): Result<string, "unsafe_text"> {
  const safe = lines.every((line) => line.length <= COLUMNS && PRINTABLE.test(line));
  return safe ? ok(lines.join("\n")) : err("unsafe_text");
}

// A cut text ends in three dots.
const cut = (text: string, width: number): string => (text.length <= width ? text : `${text.slice(0, width - 3)}...`);

function wrapped(sentence: string): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of sentence.split(" ")) {
    if (line === "") line = word;
    else if (line.length + 1 + word.length <= COLUMNS) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  return [...lines, line];
}

// An amount above 0 must not look like no cost. A very large one takes the short form to fit its column.
function money(usd: number | null): string {
  if (usd === null) return "unknown";
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return usd < 999_999 ? `$${usd.toFixed(2)}` : `$${tokensText(usd)}`;
}

// "YYYY-MM-DD HH:MM" on the local clock.
const localMinute = (zone: Zone, ms: number): string => new Date(ms + zone.offsetMs(ms)).toISOString().slice(0, 16).replace("T", " ");

// ---------------------------------------------------------------------------
// Text: the answer
// ---------------------------------------------------------------------------

function headline(session: SessionCost): string {
  const { selectedBy, total } = session;
  const subject = {
    environment: "the session of this agent",
    folder: "the newest session of this folder",
    argument: `session ${session.id}`,
  }[selectedBy];
  if (total.usd === null) return `The cost of ${subject} is not known.`;
  const start = `${subject.charAt(0).toUpperCase()}${subject.slice(1)}`;
  if (total.requests === 0) return `${start} has no reply yet. Its cost is ${money(total.usd)}.`;
  const word = session.canBeTooHigh ? "about " : session.partial ? "at least " : "";
  return `${start} cost ${word}${money(total.usd)}.`;
}

function headerLines(session: SessionCost, zone: Zone): string[] {
  const folder = session.folder === null ? "" : `, folder ${cut(session.folder, FOLDER_CHARS)}`;
  const times = [
    ...(session.startedAt === null ? [] : [`Started ${localMinute(zone, session.startedAt)}.`]),
    ...(session.lastReplyAt === null ? [] : [`Last reply ${localMinute(zone, session.lastReplyAt)}.`]),
  ];
  return [
    headline(session),
    `${AGENT_NAMES[session.agent]} ${session.id}${folder}.`,
    ...(times.length === 0 ? [] : [times.join(" ")]),
    `API list prices of ${COST_PRICE_READ_ON}. This is not a bill.`,
  ];
}

const subagentNote = (root: string): string => `This is one subagent. Its main session is ${root}.`;
const copiedNote = (count: number): string =>
  count === 1 ? "1 copied reply of another session is not counted." : `${count} copied replies of another session are not counted.`;

function otherNote({ agent, id }: OtherSession, idle: boolean): string[] {
  const name = `${AGENT_NAMES[agent]} ${id}.`;
  return idle
    ? ["This session had no new row for 30 minutes.", `The newest session of this folder is ${name}`]
    : ["Another session of this folder was active in the last 30 minutes:", name];
}

function noteLines(session: SessionCost): string[] {
  return [
    ...(session.root === null ? [] : [subagentNote(session.root)]),
    ...(session.copiedReplies === 0 ? [] : [copiedNote(session.copiedReplies)]),
    ...(session.otherSession === null ? [] : otherNote(session.otherSession, session.idle)),
  ];
}

const tableLine = (label: string, cells: readonly string[]): string =>
  label.padEnd(LABEL_WIDTH) + COLUMN_WIDTHS.map((width, column) => (cells[column] ?? "").padStart(width)).join("");

const groupLine = (label: string, { requests, tokens, usd }: CostGroup): string => tableLine(label, [
  String(requests),
  tokensText(tokens.input),
  tokensText(tokens.cacheWrite5m + tokens.cacheWrite1h),
  tokensText(tokens.cacheRead),
  tokensText(tokens.output),
  money(usd),
]);

// A session with no request has no table: each cell would be 0 or unknown.
function tableLines({ total, lead, subagents }: SessionCost): string[] {
  if (total.requests === 0) return [];
  return [
    tableLine("", ["Requests", "Input", "Cache write", "Cache read", "Output", "Cost"]),
    groupLine("Main session", lead),
    ...(lead.compact === null ? [] : [groupLine("  of that, compacts", lead.compact)]),
    groupLine(`Subagents (${subagents.count})`, subagents),
    groupLine("Total", total),
  ];
}

const modelName = (model: string): string => cut(model, LABEL_WIDTH);

const modelLines = ({ models }: SessionCost): string[] => models.map((row) => groupLine(modelName(row.model), row));

const NOT_KNOWN: Readonly<Record<ShareReason, string>> = {
  not_collected: "Run tokenmeter collect first.",
  not_ready: "There is not enough data yet.",
  other_log_folder: "The log folder is not the default one.",
  data_unreadable: "The saved data could not be read.",
};

// One decimal below 10%. A share above 0 must not look like none.
function percentText(pct: number): string {
  if (pct > 0 && pct < 0.05) return "Less than 0.1%";
  const oneDecimal = Number(pct.toFixed(1));
  return `About ${oneDecimal < 10 ? oneDecimal : Math.round(pct)}%`;
}

function shareLines(shares: readonly WeekShare[]): string[] {
  return shares.map((share) => {
    if (share.reason === null) return `${percentText(share.pct)} of one ${WEEK_NAMES[share.agent]} week, at the rate of this week.`;
    // With two shares, each line says which week it is.
    const name = shares.length > 1 ? `${WEEK_NAMES[share.agent]} ` : "";
    return `Share of the ${name}week: not known. ${NOT_KNOWN[share.reason]}`;
  });
}

// The count gives a number for each of these. The type also permits none, which reads "Some".
const counted = (count: number | null, one: string, many: string): string[] =>
  [count === 1 ? `- 1 ${one}` : `- ${count ?? "Some"} ${many}`];

type ReasonLines = (count: number | null, session: SessionCost) => readonly string[];

const REASON_LINES: Readonly<Record<ReasonCode, ReasonLines>> = {
  web_calls: (count) => count === null
    ? ["- Web calls: the log does not show the tokens that they used."]
    : counted(count, "web call: the log does not show the tokens that it used.",
      "web calls: the log does not show the tokens that they used."),
  compact_without_usage: (count) => counted(count, "compact request has no token count.", "compact requests have no token count."),
  // One line for each model with no price, from the model rows.
  unknown_price: (_count, { models }) => models.filter((row) => row.unpriced > 0).flatMap((row) => counted(row.unpriced,
    `request of ${modelName(row.model)} has no list price.`, `requests of ${modelName(row.model)} have no list price.`)),
  extra_price: (count) => counted(count, "request has a higher price that tokenmeter does not know.",
    "requests have a higher price that tokenmeter does not know."),
  relayed_replies: (count) => counted(count, "reply of Cursor or Devin is not counted.", "replies of Cursor or Devin are not counted."),
  bad_rows: (count) => counted(count, "log row could not be used.", "log rows could not be used."),
  unreadable_file: (count) => counted(count, "log file or folder could not be read.", "log files or folders could not be read."),
  search_limit: (_count, { archiveNotSearched, searchCut }) => [
    ...(archiveNotSearched ? ["- Archived Codex logs were not searched, because --codex-root is set."] : []),
    // The general line also stands for a limit with no named cause.
    ...(searchCut || !archiveNotSearched ? ["- Not all folders were searched."] : []),
  ],
  read_limit: () => ["- A read limit stopped the count, so a part of the use is missing."],
  compressed_log: (count) => counted(count, "compressed or archived log could not be read.",
    "compressed or archived logs could not be read."),
  old_log_format: () => ["- The log has an old format that does not show the compact requests."],
  other_session_rows: () => ["- The number can include use of the session that this one came from."],
  lower_price: (count) => counted(count, "request has a lower price (Flex) that tokenmeter does not know.",
    "requests have a lower price (Flex) that tokenmeter does not know."),
};

function reasonBlock(session: SessionCost): string[] {
  if (session.reasons.length === 0) return [];
  return [
    session.canBeTooHigh ? "Not exact, because:" : "At least, because:",
    ...session.reasons.flatMap(({ code, count }) => REASON_LINES[code](count, session)),
  ];
}

const CLAUDE_CODE_NOTE = `Claude Code's own total is higher: usually by about ${CLAUDE_CODE_TOTAL_HIGHER_PCT.usual}%, `
  + `in the worst case we saw by ${CLAUDE_CODE_TOTAL_HIGHER_PCT.worst}% (a session with much web research).`;

// The total comes first. An empty block takes no place.
export function costText(session: SessionCost, shares: readonly WeekShare[], zone: Zone): Result<string, "unsafe_text"> {
  const blocks = [
    headerLines(session, zone),
    noteLines(session),
    tableLines(session),
    modelLines(session),
    shareLines(shares),
    reasonBlock(session),
    session.agent === "claude" ? wrapped(CLAUDE_CODE_NOTE) : [],
  ];
  return checked(blocks.filter((block) => block.length > 0).flatMap((block, at) => (at === 0 ? block : ["", ...block])));
}

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

export interface CostError {
  readonly code: FindFailure["code"];
  readonly hint: string;
  readonly sessions?: readonly ListedSession[];
}

const BAD_ID = "Give a full session ID, or the 12 characters that tokenmeter sessions shows.";
const BAD_VARIABLE = "A session variable of Claude Code or Codex does not hold a session ID. Give the ID of the session.";
const NOT_FOUND_BY_ID = "No log of this session is in the log folders. The agent can have deleted it, or the ID is wrong.";
const SET_FOLDER = "A flag, CLAUDE_CONFIG_DIR or CODEX_HOME sets the folder, so tokenmeter searched only that folder.";
const NOT_FOUND_HERE = "No session of this folder was found. Give the ID of a session.";
const AMBIGUOUS = "Claude Code and Codex both give a session ID here, so tokenmeter chooses none. Give the ID of one session.";
const INCOMPLETE = "tokenmeter could not search all logs, so it can not name the session. The session can still exist.";
const BAD_ROOT = "A log folder from a flag, CLAUDE_CONFIG_DIR or CODEX_HOME is not an absolute path to a folder. "
  + "tokenmeter used no other folder.";
const UNREADABLE = "The log of this session exists, but tokenmeter could not read it or refused it as not safe.";
const COMPRESSED = "The cost of this session is not known. Its log is compressed or archived, "
  + "and this version of tokenmeter can not read it yet.";
const KIMI = "This is a Kimi session. tokenmeter can not calculate the cost of a Kimi session yet.";

function hintOf({ code, selectedBy, setFolder, compressed }: FindFailure): string {
  switch (code) {
    case "usage_error":
      return selectedBy === "environment" ? BAD_VARIABLE : BAD_ID;
    case "session_not_found":
      if (selectedBy === "folder") return NOT_FOUND_HERE;
      return setFolder ? `${NOT_FOUND_BY_ID} ${SET_FOLDER}` : NOT_FOUND_BY_ID;
    case "session_ambiguous":
      return AMBIGUOUS;
    case "search_incomplete":
      return INCOMPLETE;
    case "log_root_unusable":
      return BAD_ROOT;
    case "session_unreadable":
      return compressed ? COMPRESSED : UNREADABLE;
    case "agent_not_supported":
      return KIMI;
  }
}

// The failures that let the person choose a session.
const hasList = ({ code, selectedBy }: FindFailure): boolean =>
  code === "session_ambiguous" || code === "search_incomplete" || (code === "session_not_found" && selectedBy === "folder");

export function costError(failure: FindFailure): CostError {
  const error = { code: failure.code, hint: hintOf(failure) };
  if (!hasList(failure)) return error;
  const sessions = failure.sessions.map(({ id, agent, folder, last_write_at }) => ({ id, agent, folder, last_write_at }));
  return { ...error, sessions };
}

const listLine = (agent: string, id: string, folder: string, written: string): string =>
  `${agent.padEnd(13)}${id.padEnd(14)}${folder.padEnd(FOLDER_CHARS + 1)}${written}`;

function listLines({ code, sessions = [] }: CostError, nowMs: number): string[] {
  if (sessions.length === 0) return [];
  return [
    "",
    // The sessions of an ambiguous ID are the ones that match it, not the last ones.
    code === "session_ambiguous" ? "The sessions that match:" : "The last sessions on this computer:",
    listLine("Agent", "ID", "Folder", "Last write"),
    ...sessions.map((row) => listLine(AGENT_NAMES[row.agent], row.id, cut(row.folder ?? "unknown", FOLDER_CHARS),
      row.last_write_at === null ? "unknown" : `${spanText(nowMs - row.last_write_at)} ago`)),
    "",
    "Run: tokenmeter cost ID",
  ];
}

export function costErrorText(failure: FindFailure, nowMs: number): Result<string, "unsafe_text"> {
  const error = costError(failure);
  return checked([...wrapped(error.hint), ...listLines(error, nowMs)]);
}
