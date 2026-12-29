// The count of one session, for `cost`. It reads the files that the finder gave, counts each
// reply one time, and then prices each one. It saves nothing. Its result holds no path, no
// full ID and no working folder.

import { CODEX_PREFILTER } from "./collect.ts";
import {
  TOKEN_BUCKETS, asRow, compareText, familyOf, rawTokens, routeOfClaudeKey, sanitizeTime, type TokenRecord,
} from "./core.ts";
import type { CostAgent, SessionLog } from "./cost-files.ts";
import type { CostSession } from "./cost-session.ts";
import { defaultDeps, type FsDeps } from "./fsafe.ts";
import { readRows, type Row } from "./lines.ts";
import { ZSTD, readPackedRows, type CreateZstd } from "./packed-lines.ts";
import { familyCost, isPriceRoute, tokensFromColumns, usdOf } from "./prices.ts";
import {
  CODEX_INITIAL_STATE, claudeCallParser, parseClaudeRow, parseCodexRecord, readClaudeSide, readCodexThreadId, readCodexTier,
  stepCodexRow, type ClaudeEntry, type SkipReason,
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

// The rows of a Codex log that the count reads.
const CODEX_COUNT_PREFILTER: readonly string[] = [...CODEX_PREFILTER, "thread_settings_applied"];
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
  // It had a higher or a lower price that no table here holds.
  readonly extra: boolean;
  readonly lower: boolean;
}

interface ClaudeReply {
  readonly entry: DedupeEntry;
  readonly part: Part;
  readonly extra: boolean;
}

// What the count has read so far.
interface Tally {
  readonly deps: FsDeps;
  readonly zstd: CreateZstd | null;
  readonly limits: CountLimits;
  readonly nowMs: number;
  readonly stopAtMs: number;
  bytes: number;
  // The reply limit stopped the count.
  full: boolean;
  readonly claude: Map<string, ClaudeReply>;
  // Null: the key of an old event whose request counts through its usage record.
  readonly codex: Map<string, Counted | null>;
  // Old events with no key.
  unkeyed: number;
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
type RowKind = "reply" | "compact" | "record" | "event";
type Sign = "bad_rows" | "relayed_replies" | "compact_without_usage" | null;
type Signs = Readonly<Record<RowKind, Sign>>;
const every = (sign: Sign): Signs => ({ reply: sign, compact: sign, record: sign, event: sign });
const NO_SIGN = every(null);
const LOST = every("bad_rows");
const RELAYED = every("relayed_replies");

// Each skip reason has its own line, so a new one does not compile with no decision.
const SKIP_SIGNS: Readonly<Record<SkipReason, Signs>> = {
  not_assistant: NO_SIGN,
  api_error: NO_SIGN,
  synthetic: NO_SIGN,
  // A reply or an old event with no usage holds no use: such an event often has the rate limits only.
  // A request that shortens a conversation and a usage record always have a usage.
  no_usage: { reply: null, compact: "compact_without_usage", record: "bad_rows", event: null },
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

// False: the reply limit is reached, so no new reply comes in.
function hasRoom(tally: Tally): boolean {
  if (tally.claude.size + tally.codex.size + tally.copied.size + tally.relayed.size < tally.limits.replies) return true;
  tally.full = true;
  mark(tally, "read_limit");
  return false;
}

// A reply can stand on more than one row, so a set holds each one time.
function note(tally: Tally, replies: Set<string>, id: string): void {
  if (!replies.has(id) && hasRoom(tally)) replies.add(id);
}

function skip(tally: Tally, reason: SkipReason, kind: RowKind, row: Row): void {
  const sign = SKIP_SIGNS[reason][kind];
  if (sign === "relayed_replies") note(tally, tally.relayed, String(asRow(row["message"])?.["id"]));
  else if (sign !== null) mark(tally, sign, 1);
}

// Reads one file inside the budget of the whole answer. Each part that it cannot read leaves a sign.
// The budget of a compressed file is its unpacked bytes.
async function readLog(
  tally: Tally, file: SessionLog, onRow: (row: Row) => void, prefilter: readonly string[] = [],
): Promise<void> {
  if (tally.full) return;
  const left = tally.limits.bytes - tally.bytes;
  if (left <= 0 || tally.deps.nowMs() >= tally.stopAtMs) {
    mark(tally, "read_limit");
    return;
  }
  const options = { maxBytes: left, stopAtMs: tally.stopAtMs, identity: file, prefilter };
  const keep = (row: Row): void => {
    if (!tally.full) onRow(row);
  };
  const scanned = file.compressed
    ? await readPackedRows(file.path, options, keep, tally.deps, tally.zstd)
    : readRows(file.path, { offset: 0, ...options }, keep, tally.deps);
  if (!scanned.ok) {
    // The rows before the damage are counted, so their bytes are used.
    if (scanned.error.code === "damaged") tally.bytes += scanned.error.size;
    mark(tally, scanned.error.code === "no_zstd" ? "compressed_log" : "unreadable_file", 1);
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

async function readClaudeFile(tally: Tally, file: SessionLog): Promise<void> {
  const compact = file.kind === "compact_requests";
  const parse = compact ? claudeCallParser() : parseClaudeRow;
  const kind: RowKind = compact ? "compact" : "reply";
  const part: Part = compact ? "compact" : file.role;
  let started = part !== "lead";
  await readLog(tally, file, (row) => {
    // The parser of compact requests learns the model from earlier rows, so it gets each row.
    const parsed = parse(row, tally.nowMs);
    const side = readClaudeSide(row);
    // The ID of a subagent log is the ID of its lead session.
    if ([side.forkedFrom, side.requestSession].some((id) => id !== null && id.toLowerCase() !== file.uuid)) {
      if (parsed.ok) note(tally, tally.copied, parsed.value.key);
      return;
    }
    // The first row with a time gives the start. A fork can have older rows after it: copies with no mark.
    if (!started) {
      const at = sanitizeTime(row["timestamp"], tally.nowMs);
      if (at.ok) tally.startedAt = Math.min(tally.startedAt ?? at.value, at.value);
      started = at.ok;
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

// Codex writes a usage record for each request from 0.153.0. An older log has only its `token_count` events.
function isOldCodex(version: string | null): boolean {
  const [, major, minor, patch, pre] = /^(\d+)\.(\d+)\.(\d+)(-)?/.exec(version ?? "") ?? [];
  if (major === undefined) return true;
  return major === "0" && (Number(minor) < 153 || (minor === "153" && patch === "0" && pre !== undefined));
}

// The first count of a key stays: a response counts once over the thread and its subagents.
function addCodex(tally: Tally, key: string, request: Counted, at: number): boolean {
  if (tally.codex.has(key) || !hasRoom(tally)) return false;
  tally.codex.set(key, request);
  tally.lastReplyAt = Math.max(tally.lastReplyAt ?? at, at);
  return true;
}

const sameTokens = (first: TokenRecord, second: TokenRecord): boolean =>
  TOKEN_BUCKETS.every((bucket) => first[bucket] === second[bucket]);

async function readCodexFile(tally: Tally, file: SessionLog, threads: ReadonlySet<string>): Promise<void> {
  const old = isOldCodex(file.head?.cliVersion ?? null);
  const startedAt = file.role === "lead" ? file.head?.at ?? null : null;
  if (startedAt !== null) tally.startedAt = Math.min(tally.startedAt ?? startedAt, startedAt);
  let state = CODEX_INITIAL_STATE;
  let tier: ReturnType<typeof readCodexTier> = null;
  // A usage record of this thread came. The old part of the file ends there.
  let recorded = false;
  // The last old event waits, because the first record can be of the same request.
  let held: { readonly key: string; readonly request: Counted; readonly at: number } | null = null;
  let addedOld = false;
  const settle = (): void => {
    if (held !== null && addCodex(tally, held.key, held.request, held.at)) addedOld = true;
    held = null;
  };
  const requestOf = (model: string, tokens: TokenRecord): Counted =>
    ({ part: file.role, route: "codex", model, tokens, extra: tier === "priority", lower: tier === "flex" });

  await readLog(tally, file, (row) => {
    if (row["type"] === "token_usage_record") {
      const owner = readCodexThreadId(row)?.toLowerCase();
      if (owner === undefined) return skip(tally, "missing_id", "record", row);
      if (owner !== file.uuid) return;
      const record = parseCodexRecord(row, state.model, tally.nowMs);
      if (!recorded && record.ok && held !== null && sameTokens(held.request.tokens, record.value.tokens)) {
        // The record counts for this request. The key of its event stays, so a copy of the event counts no more.
        if (!tally.codex.has(held.key)) tally.codex.set(held.key, null);
        held = null;
      }
      recorded = true;
      settle();
      if (!record.ok) return skip(tally, record.error, "record", row);
      addCodex(tally, record.value.key, requestOf(record.value.model, record.value.tokens), record.value.at);
      return;
    }
    if (row["type"] === "event_msg" && asRow(row["payload"])?.["type"] === "thread_settings_applied") tier = readCodexTier(row);
    // The step rule gets no record, so it cannot give one a second time.
    const step = stepCodexRow(state, row, tally.nowMs);
    state = step.state;
    if (!old || recorded) return;
    for (const reason of step.skips) skip(tally, reason, "event", row);
    // The estimate after a shortened conversation has no use, and it is not a request.
    if (step.entry === null || rawTokens(step.entry.tokens) === 0) return;
    settle();
    const { key, model, tokens, at } = step.entry;
    held = { key: key ?? `unkeyed:${(tally.unkeyed += 1)}`, request: requestOf(model, tokens), at };
  }, CODEX_COUNT_PREFILTER);
  settle();

  if (!addedOld) return;
  mark(tally, "old_log_format");
  // An old log can hold copied events of the session that it came from.
  const { forkedFromId = null, parentThreadId = null } = file.head ?? {};
  if (forkedFromId !== null || (parentThreadId !== null && !threads.has(parentThreadId.toLowerCase()))) {
    mark(tally, "other_session_rows");
  }
}

function claudeRequests(tally: Tally): Counted[] {
  return [...tally.claude].map(([key, { entry, part, extra }]) => ({
    part, route: routeOfClaudeKey(key), model: entry[1], tokens: tokensFromColumns(entry.slice(3) as number[]), extra, lower: false,
  }));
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
  const lower = requests.filter((request) => request.lower).length;
  if (lower > 0) mark(tally, "lower_price", lower);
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
  const children = files.filter((file) => file.role === "subagent").map((file) => (agent === "claude" ? file.path : file.uuid));
  return {
    agent, id, folder, root, selectedBy, otherSession, idle, archiveNotSearched, searchCut,
    startedAt: tally.startedAt,
    lastReplyAt: tally.lastReplyAt,
    total: known(total),
    lead: { ...known(lead), compact: compacts.length === 0 ? null : groupOf(compacts) },
    subagents: { ...known(subagents), count: new Set(children).size },
    models: modelsOf(requests),
    reasons,
    partial,
    canBeTooHigh: reasons.some((reason) => TOO_HIGH.has(reason.code)),
    copiedReplies: [...tally.copied].filter((key) => !tally.claude.has(key)).length,
    weighted: weightedOf(requests),
  };
}

// One file after the other: all of them share one budget.
export async function countSessionCost(
  session: CostSession, deps: FsDeps = defaultDeps(), limits: CountLimits = COUNT_LIMITS, zstd: CreateZstd | null = ZSTD,
): Promise<SessionCost> {
  const nowMs = deps.nowMs();
  const tally: Tally = {
    deps, zstd, limits, nowMs, stopAtMs: nowMs + limits.ms, bytes: 0, full: false,
    claude: new Map(), codex: new Map(), unkeyed: 0, copied: new Set(), relayed: new Set(), webCalls: new Set(), webCallUnread: false,
    startedAt: null, lastReplyAt: null, reasons: new Map(),
  };
  const threads = new Set(session.files.map((file) => file.uuid));
  for (const file of session.files) {
    if (session.agent === "claude") await readClaudeFile(tally, file);
    else await readCodexFile(tally, file, threads);
  }
  return answerOf(session, tally, [...claudeRequests(tally), ...[...tally.codex.values()].filter((request) => request !== null)]);
}
