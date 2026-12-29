// The count of one session, for `cost`. It reads the files that the finder gave, counts each
// reply one time, and then prices each one. It saves nothing. Its result holds no path, no
// full ID and no working folder.

import {
  TOKEN_BUCKETS, asRow, compareText, familyOf, routeOfClaudeKey, sanitizeTime, type TokenRecord,
} from "./core.ts";
import type { CostAgent, SessionLog } from "./cost-files.ts";
import type { CostSession } from "./cost-session.ts";
import { defaultDeps, type FsDeps } from "./fsafe.ts";
import { readRows, type Row } from "./lines.ts";
import { familyCost, isPriceRoute, tokensFromColumns, usdOf } from "./prices.ts";
import {
  claudeCallParser, parseClaudeRow, readClaudeSide, type ClaudeEntry, type SkipReason,
} from "./sources.ts";
import { decideDuplicate, type DedupeEntry } from "./store.ts";

// One budget for the whole answer.
export const COUNT_LIMITS = { bytes: 4 * 1024 ** 3, ms: 30_000, replies: 500_000 } as const;
export type CountLimits = Readonly<Record<keyof typeof COUNT_LIMITS, number>>;

// The closed list, in the order of the answer.
export const REASON_CODES = [
  "web_calls", "compact_without_usage", "unknown_price", "extra_price", "relayed_replies", "bad_rows", "unreadable_file",
  "search_limit", "read_limit", "compressed_log", "old_log_format", "other_session_rows", "lower_price",
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];
// These say that the number can be too high. All other codes say that a part is missing.
const TOO_HIGH: ReadonlySet<ReasonCode> = new Set(["other_session_rows", "lower_price"]);

const MODEL_ROWS = 16;
const OTHER_MODELS = "other models";

export interface Reason {
  readonly code: ReasonCode;
  // Null: there is no number for it.
  readonly count: number | null;
}

export interface CostGroup {
  readonly requests: number;
  readonly tokens: TokenRecord;
  // Dollars with no rounding, of the requests that have a price. Null: not known.
  readonly usd: number | null;
  // Requests with no list price.
  readonly unpriced: number;
}

export interface SessionCost
  extends Pick<CostSession, "agent" | "id" | "folder" | "root" | "selectedBy" | "otherSession" | "idle" | "archiveNotSearched" | "searchCut"> {
  readonly startedAt: number | null;
  readonly lastReplyAt: number | null;
  readonly total: CostGroup;
  // The main session, with its requests that shorten the conversation.
  readonly lead: CostGroup & { readonly compact: CostGroup | null };
  readonly subagents: CostGroup & { readonly count: number };
  readonly models: readonly (CostGroup & { readonly model: string })[];
  readonly reasons: readonly Reason[];
  // A part of the use is missing.
  readonly partial: boolean;
  readonly canBeTooHigh: boolean;
  readonly copiedReplies: number;
  // The weighted units of each subscription that has use, for its share of the week.
  readonly weighted: readonly { readonly agent: CostAgent; readonly units: number }[];
}

type Part = "lead" | "compact" | "subagent";

// One request after the duplicate decision.
interface Counted {
  readonly part: Part;
  // The subscription of the key, or "proxy".
  readonly route: string;
  readonly model: string;
  readonly tokens: TokenRecord;
  // It had a higher price that no table here holds.
  readonly extra: boolean;
}

interface ClaudeReply {
  readonly entry: DedupeEntry;
  readonly part: Part;
  readonly extra: boolean;
}

// What the count has read so far.
interface Tally {
  readonly deps: FsDeps;
  readonly limits: CountLimits;
  readonly nowMs: number;
  readonly stopAtMs: number;
  bytes: number;
  // The reply limit stopped the count.
  full: boolean;
  readonly claude: Map<string, ClaudeReply>;
  readonly copied: Set<string>;
  readonly relayed: Set<string>;
  readonly webCalls: Set<string>;
  webCallUnread: boolean;
  startedAt: number | null;
  lastReplyAt: number | null;
  readonly reasons: Map<ReasonCode, number | null>;
}

// A null count stays: a sum with an unknown part is unknown.
function mark(tally: Tally, code: ReasonCode, count: number | null = null): void {
  const before = tally.reasons.get(code);
  tally.reasons.set(code, count === null || before === null ? null : (before ?? 0) + count);
}

// The kinds of rows that the count reads. The same skip is a loss in one kind and not in another.
type RowKind = "reply" | "compact";
type Signs = Readonly<Record<RowKind, "bad_rows" | "relayed_replies" | "compact_without_usage" | null>>;
const NO_SIGN: Signs = { reply: null, compact: null };
const LOST: Signs = { reply: "bad_rows", compact: "bad_rows" };
const RELAYED: Signs = { reply: "relayed_replies", compact: "relayed_replies" };

// Each skip reason has its own line, so a new one does not compile with no decision.
const SKIP_SIGNS: Readonly<Record<SkipReason, Signs>> = {
  not_assistant: NO_SIGN,
  api_error: NO_SIGN,
  synthetic: NO_SIGN,
  // A reply with no usage holds no use. A request that shortens a conversation always has one.
  no_usage: { reply: null, compact: "compact_without_usage" },
  cursor_route: RELAYED,
  devin_route: RELAYED,
  missing_id: LOST,
  bad_model: LOST,
  shared_id: LOST,
  bad_token: LOST,
  bad_time: LOST,
  // These come from the readers of other logs. Here they would be a loss.
  bad_version: LOST,
  bad_field: LOST,
  cursor_error: LOST,
  devin_error: LOST,
  devin_no_scope: LOST,
  ignored_type: NO_SIGN,
  repeat_event: NO_SIGN,
  // The rate limit part of a row holds no token count.
  other_limit: NO_SIGN,
  bad_window: NO_SIGN,
  bad_percent: NO_SIGN,
  bad_reset: NO_SIGN,
};

function skip(tally: Tally, reason: SkipReason, kind: RowKind, row: Row): void {
  const sign = SKIP_SIGNS[reason][kind];
  // A relayed reply can stand on more than one row, so its ID counts.
  if (sign === "relayed_replies") tally.relayed.add(String(asRow(row["message"])?.["id"]));
  else if (sign !== null) mark(tally, sign, 1);
}

// False: the reply limit is reached, so no new reply comes in.
function hasRoom(tally: Tally): boolean {
  if (tally.claude.size + tally.copied.size + tally.relayed.size < tally.limits.replies) return true;
  tally.full = true;
  mark(tally, "read_limit");
  return false;
}

// Reads one file inside the budget of the whole answer. Each part that it cannot read leaves a sign.
function readLog(tally: Tally, file: SessionLog, onRow: (row: Row) => void): void {
  if (tally.full) return;
  const left = tally.limits.bytes - tally.bytes;
  if (left <= 0 || tally.deps.nowMs() >= tally.stopAtMs) {
    mark(tally, "read_limit");
    return;
  }
  const options = { offset: 0, maxBytes: left, stopAtMs: tally.stopAtMs, identity: file };
  const scanned = readRows(file.path, options, (row) => {
    if (!tally.full) onRow(row);
  }, tally.deps);
  if (!scanned.ok) {
    mark(tally, "unreadable_file", 1);
    return;
  }
  const { size, offset, stopped, badJson, notObject, skippedLong } = scanned.value;
  tally.bytes += Math.min(size, left);
  const cut = stopped || size > left;
  if (cut) mark(tally, "read_limit");
  // A last line with no end is a row that is not complete.
  const lost = badJson + notObject + skippedLong + (!cut && offset < size ? 1 : 0);
  if (lost > 0) mark(tally, "bad_rows", lost);
}

function countReply(tally: Tally, reply: ClaudeEntry, part: Part, extra: boolean): void {
  const { key, at, model, tokens } = reply;
  const incoming: DedupeEntry = [at, model, "", tokens.input, tokens.cacheWrite5m, tokens.cacheWrite1h, tokens.cacheRead, tokens.output];
  const known = tally.claude.get(key);
  if (known === undefined && !hasRoom(tally)) return;
  // The lead is read first, so it keeps a reply that a subagent log also has.
  tally.claude.set(key, known === undefined
    ? { entry: incoming, part, extra }
    : { entry: decideDuplicate(known.entry, incoming).entry, part: known.part, extra: known.extra || extra });
  tally.lastReplyAt = Math.max(tally.lastReplyAt ?? at, at);
}

function readClaudeFile(tally: Tally, file: SessionLog): void {
  const compact = file.kind === "compact_requests";
  const parse = compact ? claudeCallParser() : parseClaudeRow;
  const kind: RowKind = compact ? "compact" : "reply";
  const part: Part = compact ? "compact" : file.role;
  readLog(tally, file, (row) => {
    // The parser of compact requests learns the model from earlier rows, so it gets each row.
    const parsed = parse(row, tally.nowMs);
    const side = readClaudeSide(row);
    if (side.forkedFrom !== null && side.forkedFrom.toLowerCase() !== file.uuid) {
      if (parsed.ok && hasRoom(tally)) tally.copied.add(parsed.value.key);
      return;
    }
    if (part === "lead") {
      const at = sanitizeTime(row["timestamp"], tally.nowMs);
      if (at.ok) tally.startedAt = Math.min(tally.startedAt ?? at.value, at.value);
    }
    for (const id of side.webCallIds) tally.webCalls.add(id);
    tally.webCallUnread ||= side.webCallUnread;
    if (!parsed.ok) {
      skip(tally, parsed.error, kind, row);
      return;
    }
    // The answer of a compact request holds its usage, and with it the speed and the region.
    const price = compact ? readClaudeSide({ message: asRow(row["attachment"])?.["came"] }) : side;
    countReply(tally, parsed.value, part, price.fast || price.usGeo);
  });
}

function claudeRequests(tally: Tally): Counted[] {
  return [...tally.claude].map(([key, { entry, part, extra }]) =>
    ({ part, route: routeOfClaudeKey(key), model: entry[1], tokens: tokensFromColumns(entry.slice(3) as number[]), extra }));
}

type Priced = Counted & { readonly usd: number | null };

// A group with requests and no price at all has no number, never 0.
function group(requests: number, tokens: TokenRecord, usd: number, unpriced: number): CostGroup {
  return { requests, tokens, usd: requests > 0 && unpriced === requests ? null : usd, unpriced };
}

function groupOf(requests: readonly Priced[]): CostGroup {
  const columns = TOKEN_BUCKETS.map(() => 0);
  let usd = 0;
  let unpriced = 0;
  for (const request of requests) {
    TOKEN_BUCKETS.forEach((bucket, index) => { columns[index]! += request.tokens[bucket]; });
    if (request.usd === null) unpriced += 1;
    else usd += request.usd;
  }
  return group(requests.length, tokensFromColumns(columns), usd, unpriced);
}

// The total is the sum of its two parts, so they agree to the last digit.
function joined(first: CostGroup, second: CostGroup): CostGroup {
  const tokens = tokensFromColumns(TOKEN_BUCKETS.map((bucket) => first.tokens[bucket] + second.tokens[bucket]));
  return group(first.requests + second.requests, tokens, (first.usd ?? 0) + (second.usd ?? 0), first.unpriced + second.unpriced);
}

// The highest cost first, and a model with no price last. Above the row limit, one row has the rest.
function modelsOf(requests: readonly Priced[]): SessionCost["models"] {
  const byName = new Map<string, Priced[]>();
  for (const request of requests) {
    const name = familyOf(request.route, request.model);
    const list = byName.get(name);
    if (list === undefined) byName.set(name, [request]);
    else list.push(request);
  }
  const sorted = [...byName]
    .map(([model, list]) => ({ model, list, ...groupOf(list) }))
    .sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1) || compareText(a.model, b.model));
  const rest = sorted.slice(MODEL_ROWS).flatMap((entry) => entry.list);
  const shown = sorted.slice(0, MODEL_ROWS).map(({ list: _list, ...row }) => row);
  return rest.length === 0 ? shown : [...shown, { model: OTHER_MODELS, ...groupOf(rest) }];
}

// The share rule is the one of the other commands: no long price, and a rate for each model.
function weightedOf(requests: readonly Priced[]): SessionCost["weighted"] {
  const units = new Map<CostAgent, number>();
  for (const { route, model, tokens } of requests) {
    if (!isPriceRoute(route)) continue;
    units.set(route, (units.get(route) ?? 0) + familyCost(route, familyOf(route, model))(tokens));
  }
  return (["claude", "codex"] as const).flatMap((agent) => {
    const value = units.get(agent);
    return value === undefined ? [] : [{ agent, units: value }];
  });
}

function answerOf(session: CostSession, tally: Tally, counted: readonly Counted[]): SessionCost {
  const requests = counted.map((request): Priced => ({ ...request, usd: usdOf(request.model, request.tokens) }));
  const lead = groupOf(requests.filter((request) => request.part !== "subagent"));
  const compacts = requests.filter((request) => request.part === "compact");
  const subagents = groupOf(requests.filter((request) => request.part === "subagent"));
  const total = joined(lead, subagents);

  for (const { code, count } of session.reasons) mark(tally, code, count);
  if (tally.webCallUnread) mark(tally, "web_calls");
  else if (tally.webCalls.size > 0) mark(tally, "web_calls", tally.webCalls.size);
  if (total.unpriced > 0) mark(tally, "unknown_price", total.unpriced);
  const extra = requests.filter((request) => request.extra).length;
  if (extra > 0) mark(tally, "extra_price", extra);
  if (tally.relayed.size > 0) mark(tally, "relayed_replies", tally.relayed.size);
  const reasons = REASON_CODES.flatMap((code): Reason[] => {
    const count = tally.reasons.get(code);
    return count === undefined ? [] : [{ code, count }];
  });
  const partial = reasons.some((reason) => !TOO_HIGH.has(reason.code));

  // With no request and a loss, 0 dollars would be false.
  const known = <T extends CostGroup>(part: T): T => (total.requests === 0 && partial ? { ...part, usd: null } : part);
  const { agent, id, folder, root, selectedBy, otherSession, idle, archiveNotSearched, searchCut, files } = session;
  // A thread can have two files, and all Claude files have the ID of their session.
  const agents = files.filter((file) => file.role === "subagent").map((file) => (agent === "claude" ? file.path : file.uuid));
  return {
    agent, id, folder, root, selectedBy, otherSession, idle, archiveNotSearched, searchCut,
    startedAt: tally.startedAt,
    lastReplyAt: tally.lastReplyAt,
    total: known(total),
    lead: { ...known(lead), compact: compacts.length === 0 ? null : groupOf(compacts) },
    subagents: { ...known(subagents), count: new Set(agents).size },
    models: modelsOf(requests),
    reasons,
    partial,
    canBeTooHigh: reasons.some((reason) => TOO_HIGH.has(reason.code)),
    copiedReplies: [...tally.copied].filter((key) => !tally.claude.has(key)).length,
    weighted: weightedOf(requests),
  };
}

// Async, so a reader of compressed logs changes no caller.
export async function countSessionCost(session: CostSession, deps: FsDeps = defaultDeps(), limits: CountLimits = COUNT_LIMITS): Promise<SessionCost> {
  const nowMs = deps.nowMs();
  const tally: Tally = {
    deps, limits, nowMs, stopAtMs: nowMs + limits.ms, bytes: 0, full: false,
    claude: new Map(), copied: new Set(), relayed: new Set(), webCalls: new Set(), webCallUnread: false,
    startedAt: null, lastReplyAt: null, reasons: new Map(),
  };
  for (const file of session.files) readClaudeFile(tally, file);
  return answerOf(session, tally, claudeRequests(tally));
}
