// Row parsers for Claude transcripts, Codex rollouts and local usage, and the
// readers of the first rows of a log.
//
// Each parser takes one parsed row and returns a fixed record, or a skip reason
// code. Only named fields are copied into new records. The parsed row, and every
// text field in it, is dropped: no record holds a reference to it. Only a log head
// keeps a path, the folder that the log names. Field names
// are the ones in the schema note and are unverified until the first real-data check.

import { createHash } from "node:crypto";
import {
  CLAUDE_KEY_SEPARATOR,
  CODEX_PROXY_KEY_TAG,
  CURSOR_ROUTE_ID_PREFIX,
  DEVIN_ROUTE_ID_PREFIX,
  KIMI_MODEL_IDS,
  MODEL_NAME_MAX,
  RESERVED_KEY_TAGS,
  type Result,
  type TokenRecord,
  asRow,
  err,
  folderKey as toFolderKey,
  isPlainModel,
  ok,
  parseJson,
  quotaPoint,
  sanitizeEpochMs,
  sanitizeModel,
  sanitizeTime,
  sanitizeTokens,
} from "./core.ts";
import { type FsDeps, type FsError, defaultDeps } from "./fsafe.ts";
import { type LineOptions, type Row, readRows } from "./lines.ts";
import { type CreateZstd, type PackedError, readPackedRows } from "./packed-lines.ts";

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

// Codes only. The caller counts them; they never hold input text.
export const SKIP_REASONS = [
  "not_assistant",
  "api_error",
  "synthetic",
  "no_usage",
  "cursor_route",
  "devin_route",
  "missing_id",
  "bad_model",
  "shared_id",
  "bad_token",
  "bad_time",
  "bad_field",
  "ignored_type",
  "repeat_event",
  "other_limit",
  "bad_window",
  "bad_percent",
  "bad_reset",
] as const;

export type SkipReason = (typeof SKIP_REASONS)[number];

// Folder key for a row with no usable folder path. Real keys start with "-".
export const UNKNOWN_FOLDER = "unknown";

// Ids come from the log but are opaque. A safe id has no separator or space.
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

type CountReader = (value: unknown) => Result<number, "bad_token">;

function readId(value: unknown): string | null {
  return typeof value === "string" && ID_PATTERN.test(value) ? value : null;
}

function folderOf(cwd: unknown): string {
  return typeof cwd === "string" && cwd.length > 0 ? toFolderKey(cwd) : UNKNOWN_FOLDER;
}

// An absent or null optional field counts as 0.
function optionalCount(value: unknown, read: CountReader): Result<number, "bad_token"> {
  return value === undefined || value === null ? ok(0) : read(value);
}

// ---------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------

export interface ClaudeEntry {
  // Join message.id and the request id or reserved proxy tag with "|".
  readonly key: string;
  // Epoch milliseconds.
  readonly at: number;
  readonly model: string;
  readonly folderKey: string;
  readonly tokens: TokenRecord;
}

// Each bump re-reads the Claude data in the horizon once.
export const CLAUDE_PARSER_REV = 3;

const SHARED_PROXY_ID = /^msg_[a-z]+$/;

function claudeKeySuffix(messageId: string, rawRequestId: unknown, model: string): Result<string, SkipReason> {
  if (rawRequestId !== undefined) {
    const requestId = readId(rawRequestId);
    if (requestId === null || RESERVED_KEY_TAGS.some((tag) => tag === requestId)) return err("missing_id");
    return ok(requestId);
  }
  if (messageId.startsWith("resp_") && model.startsWith("gpt-")) return ok(CODEX_PROXY_KEY_TAG);
  if (model === "other") return err("bad_model");
  if (model.startsWith("claude-") || model.startsWith("gpt-")) return err("missing_id");
  if (SHARED_PROXY_ID.test(messageId)) return err("shared_id");
  return ok("proxy");
}

// Earlier builds counted these replies from a record of their own, so the copy in a
// transcript must not count: that would add the stored use a second time.
function relayRouteOf(messageId: unknown): "cursor_route" | "devin_route" | null {
  if (typeof messageId !== "string") return null;
  if (messageId.startsWith(CURSOR_ROUTE_ID_PREFIX)) return "cursor_route";
  return messageId.startsWith(DEVIN_ROUTE_ID_PREFIX) ? "devin_route" : null;
}

function readOneHourWrite(creation: unknown): Result<number, "bad_token"> {
  if (creation === undefined || creation === null) return ok(0);
  const nested = asRow(creation);
  if (nested === null) return err("bad_token");
  return optionalCount(nested["ephemeral_1h_input_tokens"], sanitizeTokens);
}

function readClaudeTokens(usage: Row): Result<TokenRecord, "bad_token"> {
  const input = sanitizeTokens(usage["input_tokens"]);
  if (!input.ok) return input;
  const output = sanitizeTokens(usage["output_tokens"]);
  if (!output.ok) return output;
  const created = optionalCount(usage["cache_creation_input_tokens"], sanitizeTokens);
  if (!created.ok) return created;
  const cacheRead = optionalCount(usage["cache_read_input_tokens"], sanitizeTokens);
  if (!cacheRead.ok) return cacheRead;
  const oneHour = readOneHourWrite(usage["cache_creation"]);
  if (!oneHour.ok) return oneHour;
  return ok({
    input: input.value,
    cacheWrite5m: Math.max(0, created.value - oneHour.value),
    cacheWrite1h: oneHour.value,
    cacheRead: cacheRead.value,
    output: output.value,
  });
}

// `nowMs` is injected so tests control the clock.
export function parseClaudeRow(row: Row, nowMs: number): Result<ClaudeEntry, SkipReason> {
  if (row["type"] !== "assistant") return err("not_assistant");
  if (row["isApiErrorMessage"] === true) return err("api_error");
  const message = asRow(row["message"]);
  if (message === null) return err("no_usage");
  if (message["model"] === "<synthetic>") return err("synthetic");
  const usage = asRow(message["usage"]);
  if (usage === null) return err("no_usage");

  const rawId = message["id"];
  const relayed = relayRouteOf(rawId);
  if (relayed !== null) return err(relayed);
  const messageId = readId(rawId);
  if (messageId === null) return err("missing_id");
  const model = sanitizeModel(message["model"]);
  const suffix = claudeKeySuffix(messageId, row["requestId"], model);
  if (!suffix.ok) return suffix;
  const at = sanitizeTime(row["timestamp"], nowMs);
  if (!at.ok) return at;
  const tokens = readClaudeTokens(usage);
  if (!tokens.ok) return tokens;

  return ok({
    key: `${messageId}${CLAUDE_KEY_SEPARATOR}${suffix.value}`,
    at: at.value,
    model,
    folderKey: folderOf(row["cwd"]),
    tokens: tokens.value,
  });
}

const CLAUDE_CALL_KEY_PREFIX = "compact";

// Claude Code keeps the requests that shorten a conversation in a file of their own.
// The answer row has the usage, and the request row before it has the model. A row
// between them passes the model on. Make one parser for each file, and give it the
// rows in file order.
export function claudeCallParser(): typeof parseClaudeRow {
  const models = new Map<string, string>();
  return (row, nowMs) => {
    const call = asRow(row["attachment"]);
    const { uuid, parentUuid } = row;
    const model = typeof parentUuid === "string" ? models.get(parentUuid) : undefined;
    const answer = asRow(call?.["came"]);
    if (call?.["source"] !== "compact" || answer === null) {
      const sent = call?.["source"] === "compact" ? asRow(call["sent"]) : null;
      const next = sent === null ? model : sanitizeModel(sent["model"]);
      if (typeof uuid === "string" && next !== undefined) models.set(uuid, next);
      return err("ignored_type");
    }
    const usage = asRow(answer["usage"]);
    if (usage === null) return err("no_usage");
    const requestId = readId(answer["requestId"]);
    if (requestId === null || RESERVED_KEY_TAGS.some((tag) => tag === requestId)) return err("missing_id");
    // A relay writes its own record of a reply. So only a Claude model counts here.
    if (model === undefined || !model.startsWith("claude-")) return err("bad_model");
    const at = sanitizeTime(row["timestamp"], nowMs);
    if (!at.ok) return at;
    const tokens = readClaudeTokens(usage);
    if (!tokens.ok) return tokens;
    return ok({
      key: `${CLAUDE_CALL_KEY_PREFIX}${CLAUDE_KEY_SEPARATOR}${requestId}`,
      at: at.value,
      model,
      folderKey: folderOf(row["cwd"]),
      tokens: tokens.value,
    });
  };
}

export interface ClaudeContext {
  // For an exact window lookup only. Do not emit the model name.
  readonly model: string | null;
  readonly tokens: number;
}

export function parseClaudeContext(row: Row): Result<ClaudeContext, SkipReason> {
  if (row["type"] !== "assistant" || row["isSidechain"] === true) return err("not_assistant");
  if (row["isApiErrorMessage"] === true) return err("api_error");
  const message = asRow(row["message"]);
  if (message === null) return err("no_usage");
  if (message["model"] === "<synthetic>") return err("synthetic");
  const usage = asRow(message["usage"]);
  if (usage === null) return err("no_usage");
  const relayed = relayRouteOf(message["id"]);
  if (relayed !== null) return err(relayed);

  const input = sanitizeTokens(usage["input_tokens"]);
  if (!input.ok) return input;
  const created = optionalCount(usage["cache_creation_input_tokens"], sanitizeTokens);
  if (!created.ok) return created;
  const cached = optionalCount(usage["cache_read_input_tokens"], sanitizeTokens);
  if (!cached.ok) return cached;
  const total = sanitizeTokens(input.value + created.value + cached.value);
  if (!total.ok) return total;
  const model = sanitizeModel(message["model"]);
  return ok({ model: model === "other" ? null : model, tokens: total.value });
}

// What a row says beside its token counts, for the cost of one session.
export interface ClaudeSide {
  // The session that the row was copied from.
  readonly forkedFrom: string | null;
  // The session that made the request. Claude Code writes it on a row that it copies into a fork.
  readonly requestSession: string | null;
  readonly fast: boolean;
  readonly usGeo: boolean;
  readonly webCallIds: readonly string[];
  // A web tool call has no usable ID, so it can not be counted.
  readonly webCallUnread: boolean;
}

const WEB_TOOLS: readonly unknown[] = ["WebFetch", "WebSearch"];

// Of a tool call, only the name and the ID are read. The input can hold any text.
export function readClaudeSide(row: Row): ClaudeSide {
  const message = asRow(row["message"]);
  const usage = asRow(message?.["usage"]);
  const content: unknown = message?.["content"];
  const ids = (Array.isArray(content) ? content : [])
    .map(asRow)
    .filter((block) => block?.["type"] === "tool_use" && WEB_TOOLS.includes(block["name"]))
    .map((block) => readId(block?.["id"]));
  return {
    forkedFrom: readId(asRow(row["forkedFrom"])?.["sessionId"]),
    requestSession: readId(row["requestSessionId"]),
    fast: usage?.["speed"] === "fast",
    usGeo: usage?.["inference_geo"] === "us",
    webCallIds: ids.filter((id) => id !== null),
    webCallUnread: ids.includes(null),
  };
}

// ---------------------------------------------------------------------------
// Kimi
// ---------------------------------------------------------------------------

export interface KimiEntry {
  readonly at: number;
  readonly model: (typeof KIMI_MODEL_IDS)[number] | "other";
  readonly folderKey: typeof UNKNOWN_FOLDER;
  readonly tokens: TokenRecord;
}

export function parseKimiRow(row: Row, nowMs: number): Result<KimiEntry, SkipReason> {
  if (row["type"] !== "usage.record") return err("ignored_type");
  if (row["agentId"] !== "main" || row["usageScope"] !== "turn") return err("bad_field");
  const at = sanitizeEpochMs(row["time"], nowMs);
  if (!at.ok) return at;
  const usage = asRow(row["usage"]);
  if (usage === null) return err("no_usage");
  const input = sanitizeTokens(usage["inputOther"]);
  if (!input.ok) return input;
  const output = sanitizeTokens(usage["output"]);
  if (!output.ok) return output;
  const cacheRead = sanitizeTokens(usage["inputCacheRead"]);
  if (!cacheRead.ok) return cacheRead;
  const cacheWrite = sanitizeTokens(usage["inputCacheCreation"]);
  if (!cacheWrite.ok) return cacheWrite;
  const rawModel = row["model"];
  const candidate = typeof rawModel === "string" && rawModel.length <= MODEL_NAME_MAX ? rawModel.toLowerCase() : "";
  const model = KIMI_MODEL_IDS.find((id) => id === candidate) ?? "other";
  return ok({ at: at.value, model, folderKey: UNKNOWN_FOLDER,
    tokens: { input: input.value, output: output.value, cacheRead: cacheRead.value, cacheWrite5m: cacheWrite.value, cacheWrite1h: 0 } });
}

// ---------------------------------------------------------------------------
// Grok
// ---------------------------------------------------------------------------

// The use of one model in one turn.
export interface GrokUse {
  readonly model: string;
  readonly tokens: TokenRecord;
}

export interface GrokTurn {
  // The name of the turn inside its file.
  readonly ref: string;
  // The end of the turn, in epoch milliseconds.
  readonly at: number;
  // False when the file gives one figure for the whole turn, with no model split.
  readonly split: boolean;
  readonly uses: readonly GrokUse[];
}

// A turn that was refused. Its end is null when it can not be read.
export interface GrokRefusal {
  readonly code: SkipReason;
  readonly at: number | null;
}

export interface GrokUsage {
  readonly turns: readonly GrokTurn[];
  readonly skipped: readonly GrokRefusal[];
  // One for each count that is not full, as Grok says, as the figures of a turn
  // or a model show, or as a model split that is less than its turn shows: the
  // end of the turn, or null for the `session` sum.
  readonly incomplete: readonly (number | null)[];
  // The last end of a turn, or null.
  readonly at: number | null;
}

// "unstated" is a session with no kind: Grok writes none for a session of the user.
// "unknown" is a kind that can not be told apart from a new kind of subagent.
export type GrokKind = "subagent" | "main" | "unstated" | "unknown";

const GROK_TURN_ID_MAX = 256;
// The kinds that Grok Build 1.x writes for a session that is not a subagent.
const GROK_MAIN_KINDS: ReadonlySet<unknown> = new Set(["fork", "worktree", "headless"]);

// Null for a text that is not a summary.
export function readGrokKind(text: string): GrokKind | null {
  const parsed = parseJson(text);
  const body = parsed.ok ? asRow(parsed.value) : null;
  if (body === null) return null;
  const kind = body["session_kind"];
  if (kind === undefined || kind === null) return "unstated";
  if (typeof kind === "string" && kind.startsWith("subagent")) return "subagent";
  return GROK_MAIN_KINDS.has(kind) ? "main" : "unknown";
}

// A name that could hold an address or a path counts as "other".
function grokModel(value: unknown): string {
  return isPlainModel(value) ? value : "other";
}

function isIncomplete(row: Row | null): boolean {
  const flag = row?.["usageIsIncomplete"];
  return flag !== undefined && flag !== false;
}

// Grok leaves out a number that is 0.
function readGrokCount(row: Row, name: string): Result<number, "bad_token"> {
  return row[name] === undefined ? ok(0) : sanitizeTokens(row[name]);
}

// The input holds the cache parts, and the output holds the reasoning.
function readGrokTokens(row: Row): Result<TokenRecord, "bad_token" | "bad_field"> {
  if (row["inputTokens"] === undefined && row["outputTokens"] === undefined) return err("bad_field");
  const input = readGrokCount(row, "inputTokens");
  if (!input.ok) return input;
  const output = readGrokCount(row, "outputTokens");
  if (!output.ok) return output;
  const cacheRead = readGrokCount(row, "cachedReadTokens");
  if (!cacheRead.ok) return cacheRead;
  const cacheWrite = readGrokCount(row, "cacheCreationTokens");
  if (!cacheWrite.ok) return cacheWrite;
  const plain = input.value - cacheRead.value - cacheWrite.value;
  if (plain < 0) return err("bad_field");
  return ok({ input: plain, output: output.value, cacheRead: cacheRead.value, cacheWrite5m: cacheWrite.value, cacheWrite1h: 0 });
}

// True when the row of a turn or a model shows that its count is not full: the
// flag of Grok, a total above the input and the output, or reasoning above the
// output. A check figure in a form that is not known gives the same doubt. The
// check figures are never added to the count.
function isShortCount(row: Row, tokens: TokenRecord): boolean {
  const total = readGrokCount(row, "totalTokens");
  const reasoning = readGrokCount(row, "reasoningTokens");
  const input = tokens.input + tokens.cacheRead + tokens.cacheWrite5m;
  return isIncomplete(row)
    || !total.ok || total.value > input + tokens.output
    || !reasoning.ok || reasoning.value > tokens.output;
}

function addGrokTokens(a: TokenRecord, b: TokenRecord): TokenRecord {
  return {
    input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite5m: a.cacheWrite5m + b.cacheWrite5m, cacheWrite1h: a.cacheWrite1h + b.cacheWrite1h,
  };
}

function hasUse(tokens: TokenRecord): boolean {
  return Object.values(tokens).some((count) => count > 0);
}

// Grok names a turn by an ID or by its number in the file.
function grokTurnRef(row: Row | null): string | null {
  const id = row?.["turnId"];
  if (typeof id === "string" && id.length > 0 && id.length <= GROK_TURN_ID_MAX) return `id:${id}`;
  const number = row?.["turnNumber"];
  return Number.isSafeInteger(number) && Number(number) >= 0 ? `n:${String(number)}` : null;
}

interface ReadTurn {
  readonly turn: GrokTurn;
  readonly incomplete: boolean;
}

function readGrokTurn(row: Row, ref: string, nowMs: number): Result<ReadTurn, SkipReason> {
  const at = sanitizeTime(row["endedAt"], nowMs);
  if (!at.ok) return at;
  const total = readGrokTokens(row);
  if (!total.ok) return total;
  const given = row["modelUsage"];
  const models = given === undefined ? {} : asRow(given);
  if (models === null) return err("bad_field");
  const entries = Object.entries(models);
  const split = entries.length > 0;
  let incomplete = isShortCount(row, total.value);
  const uses = new Map<string, TokenRecord>();
  let sum: TokenRecord = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
  for (const [name, value] of split ? entries : [[row["primaryModelId"], row] as const]) {
    const usage = asRow(value);
    if (usage === null) return err("bad_field");
    const tokens = readGrokTokens(usage);
    if (!tokens.ok) return tokens;
    incomplete ||= isShortCount(usage, tokens.value);
    sum = addGrokTokens(sum, tokens.value);
    const model = grokModel(name);
    const held = uses.get(model);
    uses.set(model, held === undefined ? tokens.value : addGrokTokens(held, tokens.value));
  }
  const whole = total.value;
  incomplete ||= sum.output < whole.output
    || sum.input + sum.cacheRead + sum.cacheWrite5m < whole.input + whole.cacheRead + whole.cacheWrite5m;
  const counted = [...uses].filter(([, tokens]) => hasUse(tokens)).map(([model, tokens]) => ({ model, tokens }));
  return ok({ turn: { ref, at: at.value, split, uses: counted }, incomplete });
}

// The turns of one usage.json. The `session` sum holds the same use again, so
// it is never counted: only its incomplete flag is read.
export function parseGrokUsage(text: string, nowMs: number): Result<GrokUsage, "bad_file"> {
  const parsed = parseJson(text);
  const body = parsed.ok ? asRow(parsed.value) : null;
  const rows = body?.["turns"];
  if (body === null || !Array.isArray(rows)) return err("bad_file");
  const turns: GrokTurn[] = [];
  const skipped: GrokRefusal[] = [];
  const named = new Map<string, number>();
  const incomplete: (number | null)[] = isIncomplete(asRow(body["session"])) ? [null] : [];
  let last: number | null = null;
  for (const value of rows as unknown[]) {
    const row = asRow(value);
    const at = sanitizeTime(row?.["endedAt"], nowMs);
    const end = at.ok ? at.value : null;
    if (end !== null && (last === null || end > last)) last = end;
    const name = grokTurnRef(row);
    if (row === null || name === null) {
      skipped.push({ code: "bad_field", at: end });
      continue;
    }
    const seen = (named.get(name) ?? 0) + 1;
    named.set(name, seen);
    // The count goes first: a real name starts with its kind, so no file can hold a made one.
    const read = readGrokTurn(row, seen === 1 ? name : `#${seen}:${name}`, nowMs);
    if (!read.ok) {
      skipped.push({ code: read.error, at: end });
      continue;
    }
    if (read.value.incomplete) incomplete.push(read.value.turn.at);
    turns.push(read.value.turn);
  }
  return ok({ turns, skipped, incomplete, at: last });
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

export type QuotaWindow = "five_hour" | "week";

export interface CodexQuotaSample {
  readonly window: QuotaWindow;
  // Event time and reset time, epoch milliseconds.
  readonly at: number;
  readonly usedPercent: number;
  readonly resetsAt: number;
  readonly reached: boolean;
}

export interface CodexEntry {
  // Dedupe key, or null when the event has no total_token_usage.
  readonly key: string | null;
  readonly at: number;
  readonly model: string;
  readonly folderKey: string;
  readonly tokens: TokenRecord;
  // True when the event held a cache write count that was not valid. It counted as 0.
  readonly cacheInvalid: boolean;
}

// One `token_usage_record` row: the use of one request.
export interface CodexRecord {
  readonly key: string;
  readonly at: number;
  readonly model: string;
  readonly tokens: TokenRecord;
  readonly cacheInvalid: boolean;
}

// Small per-file state. The caller threads it through the rows of one file.
export interface CodexFileState {
  // True after the first session_meta, so a later one changes nothing.
  readonly metaSeen: boolean;
  readonly sessionId: string | null;
  readonly folderKey: string;
  // Model of the latest turn_context, else "other".
  readonly model: string;
  // Identity of the previous counted event, to skip a direct repeat.
  readonly previous: string | null;
  // The latest usage record, until the event of its request comes.
  readonly pending: CodexRecord | null;
}

export const CODEX_INITIAL_STATE: CodexFileState = {
  metaSeen: false,
  sessionId: null,
  folderKey: UNKNOWN_FOLDER,
  model: "other",
  previous: null,
  pending: null,
};

export interface CodexStep {
  readonly state: CodexFileState;
  readonly entry: CodexEntry | null;
  readonly quota: readonly CodexQuotaSample[];
  readonly skips: readonly SkipReason[];
}

interface UsageFields {
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly reasoning: number;
  readonly total: number;
}

// sha256 as hex, cut to 32 characters (128 bits). The cut is part of the stored
// key format: a change makes every stored Codex key stale.
const KEY_HEX_CHARS = 32;
const HASH_SEPARATOR = "|";
const KEY_TAG = "k";
const IDENTITY_TAG = "f";
const RECORD_TAG = "r";

const FIVE_HOUR_MINUTES = 300;
const WEEK_MINUTES = 10080;
const QUOTA_SLOTS = ["primary", "secondary"] as const;

// A running total in a long session can pass the per-event cap.
function cumulativeCount(value: unknown): Result<number, "bad_token"> {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? ok(value) : err("bad_token");
}

function readUsage(usage: Row, read: CountReader): Result<UsageFields, "bad_token"> {
  const input = read(usage["input_tokens"]);
  if (!input.ok) return input;
  const output = read(usage["output_tokens"]);
  if (!output.ok) return output;
  const cached = optionalCount(usage["cached_input_tokens"], read);
  if (!cached.ok) return cached;
  const reasoning = optionalCount(usage["reasoning_output_tokens"], read);
  if (!reasoning.ok) return reasoning;
  const total = optionalCount(usage["total_tokens"], read);
  if (!total.ok) return total;
  return ok({
    input: input.value,
    cached: cached.value,
    output: output.value,
    reasoning: reasoning.value,
    total: total.value,
  });
}

// An absent total gives null. A present total that is not valid gives an error.
function readTotal(value: unknown): Result<UsageFields | null, "bad_token"> {
  if (value === undefined || value === null) return ok(null);
  const usage = asRow(value);
  if (usage === null) return err("bad_token");
  return readUsage(usage, cumulativeCount);
}

function fieldsText(usage: UsageFields): string {
  return `${usage.input},${usage.cached},${usage.output},${usage.reasoning},${usage.total}`;
}

interface CacheWrite {
  readonly count: number;
  readonly invalid: boolean;
}

// An absent or null count is 0. A count that is not valid is also 0, but flagged:
// the event stays, because the rest of its usage is good.
function readCacheWrite(usage: Row): CacheWrite {
  const read = optionalCount(usage["cache_write_input_tokens"], sanitizeTokens);
  return read.ok ? { count: read.value, invalid: false } : { count: 0, invalid: true };
}

// The cache write is a part of the input, as the cached input is. It moves to the
// 5 minute column and never more than the input holds, so the raw total stays.
function codexTokens(usage: UsageFields, cacheWrite: CacheWrite): TokenRecord {
  const uncached = Math.max(0, usage.input - usage.cached);
  const written = Math.min(cacheWrite.count, uncached);
  return { input: uncached - written, cacheWrite5m: written, cacheWrite1h: 0, cacheRead: usage.cached, output: usage.output };
}

function digest(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join(HASH_SEPARATOR), "utf8").digest("hex").slice(0, KEY_HEX_CHARS);
}

function quietStep(state: CodexFileState, skips: readonly SkipReason[] = []): CodexStep {
  return { state, entry: null, quota: [], skips };
}

// --- quota ---

interface QuotaRead {
  readonly samples: readonly CodexQuotaSample[];
  readonly skips: readonly SkipReason[];
}

function windowOf(minutes: unknown): QuotaWindow | null {
  if (minutes === FIVE_HOUR_MINUTES) return "five_hour";
  if (minutes === WEEK_MINUTES) return "week";
  return null;
}

function readWindow(
  window: Row,
  at: number,
  reached: boolean,
): Result<CodexQuotaSample, "bad_window" | "bad_percent" | "bad_reset"> {
  const name = windowOf(window["window_minutes"]);
  if (name === null) return err("bad_window");
  const point = quotaPoint(window["used_percent"], window["resets_at"], at);
  if (!point.ok) return point;
  return ok({ window: name, at, ...point.value, reached });
}

function readQuota(value: unknown, at: number): QuotaRead {
  const limits = asRow(value);
  if (limits === null) return { samples: [], skips: [] };
  const limitId = limits["limit_id"];
  if (limitId !== undefined && limitId !== null && limitId !== "codex") {
    return { samples: [], skips: ["other_limit"] };
  }
  const reachedType = limits["rate_limit_reached_type"];
  const reached = typeof reachedType === "string" && reachedType.length > 0;
  const samples: CodexQuotaSample[] = [];
  const skips: SkipReason[] = [];
  for (const slot of QUOTA_SLOTS) {
    const window = asRow(limits[slot]);
    if (window === null) continue;
    const sample = readWindow(window, at, reached);
    if (sample.ok) {
      samples.push(sample.value);
    } else {
      skips.push(sample.error);
    }
  }
  return { samples, skips };
}

// --- rows ---

function readSessionMeta(state: CodexFileState, payload: Row | null): CodexStep {
  if (state.metaSeen) return quietStep(state);
  const sessionId = readId(payload?.["session_id"]) ?? readId(payload?.["id"]);
  return quietStep({ ...state, metaSeen: true, sessionId, folderKey: folderOf(payload?.["cwd"]) });
}

function readTurnContext(state: CodexFileState, payload: Row | null): CodexStep {
  return quietStep({ ...state, model: sanitizeModel(payload?.["model"]) });
}

// An old record has no model of its own: the model of the turn counts.
export function parseCodexRecord(row: Row, turnModel: string, nowMs: number): Result<CodexRecord, SkipReason> {
  const payload = asRow(row["payload"]);
  const responseId = readId(payload?.["response_id"]);
  if (responseId === null) return err("missing_id");
  const usageRow = asRow(payload?.["usage"]);
  if (usageRow === null) return err("no_usage");
  const at = sanitizeTime(row["timestamp"], nowMs);
  if (!at.ok) return at;
  const usage = readUsage(usageRow, sanitizeTokens);
  if (!usage.ok) return usage;
  const cacheWrite = readCacheWrite(usageRow);
  const model = payload?.["model"];
  return ok({
    key: digest([RECORD_TAG, responseId]),
    at: at.value,
    model: typeof model === "string" ? sanitizeModel(model) : turnModel,
    tokens: codexTokens(usage.value, cacheWrite),
    cacheInvalid: cacheWrite.invalid,
  });
}

function readUsageRecord(state: CodexFileState, row: Row, nowMs: number): CodexStep {
  const record = parseCodexRecord(row, state.model, nowMs);
  return record.ok ? quietStep({ ...state, pending: record.value }) : quietStep({ ...state, pending: null }, [record.error]);
}

function readTokenCount(state: CodexFileState, row: Row, payload: Row, nowMs: number): CodexStep {
  const at = sanitizeTime(row["timestamp"], nowMs);
  if (!at.ok) return quietStep(state, ["bad_time"]);
  const quota = readQuota(payload["rate_limits"], at.value);
  const withQuota = (skip: SkipReason): CodexStep => ({
    state,
    entry: null,
    quota: quota.samples,
    skips: [skip, ...quota.skips],
  });

  const info = asRow(payload["info"]);
  const lastRow = asRow(info?.["last_token_usage"]);
  if (info === null || lastRow === null) return withQuota("no_usage");
  const last = readUsage(lastRow, sanitizeTokens);
  if (!last.ok) return withQuota(last.error);
  const total = readTotal(info["total_token_usage"]);
  if (!total.ok) return withQuota(total.error);

  // The key has no session id and no time, so a copied event in a child file
  // gets the key of its source. Without a total, the time joins the identity.
  const key =
    total.value === null
      ? null
      : digest([KEY_TAG, state.model, fieldsText(last.value), fieldsText(total.value)]);
  const identity = key ?? digest([IDENTITY_TAG, String(at.value), state.model, fieldsText(last.value)]);
  const next = { ...state, previous: identity, pending: null };

  // A request that shortens the conversation gives a usage record, and then an event
  // with an estimate and no use. Only then the record counts. The use of all other
  // requests is in their event, and its key is the one in the store.
  if (state.pending !== null && last.value.input === 0 && last.value.output === 0) {
    return { state: next, entry: { ...state.pending, folderKey: state.folderKey }, quota: quota.samples, skips: quota.skips };
  }
  if (state.previous === identity) return quietStep(state, ["repeat_event"]);

  const cacheWrite = readCacheWrite(lastRow);
  const entry: CodexEntry = {
    key,
    at: at.value,
    model: state.model,
    folderKey: state.folderKey,
    tokens: codexTokens(last.value, cacheWrite),
    cacheInvalid: cacheWrite.invalid,
  };
  return { state: next, entry, quota: quota.samples, skips: quota.skips };
}

// Reads one row and returns the next file state with what the row gave.
// The state and the row are not changed.
export function stepCodexRow(state: CodexFileState, row: Row, nowMs: number): CodexStep {
  const payload = asRow(row["payload"]);
  const type = row["type"];
  if (type === "session_meta") return readSessionMeta(state, payload);
  if (type === "turn_context") return readTurnContext(state, payload);
  if (type === "token_usage_record") return readUsageRecord(state, row, nowMs);
  if (type === "event_msg" && payload !== null && payload["type"] === "token_count") {
    return readTokenCount(state, row, payload, nowMs);
  }
  return quietStep(state, ["ignored_type"]);
}

// The thread that made a usage record. A file can also hold records of other threads.
export function readCodexThreadId(row: Row): string | null {
  return readId(asRow(row["payload"])?.["thread_id"]);
}

// The tier that was asked for. The log has no field for the tier that the service used.
export function readCodexTier(row: Row): "priority" | "flex" | null {
  const payload = asRow(row["payload"]);
  if (row["type"] !== "event_msg" || payload?.["type"] !== "thread_settings_applied") return null;
  const tier = asRow(payload["thread_settings"])?.["service_tier"];
  return tier === "priority" || tier === "flex" ? tier : null;
}

// ---------------------------------------------------------------------------
// Log heads
// ---------------------------------------------------------------------------

const HEAD_BYTES = 64 * 1024;
const FOLDER_LABEL_MAX = 64;

export interface LogHead {
  // The folder as the log has it. Only for a compare with the current folder, never for output.
  readonly cwd: string | null;
  // The safe form of that folder, for output.
  readonly folder: string | null;
  readonly at: number | null;
}

export interface CodexHead extends LogHead {
  readonly id: string | null;
  readonly sessionId: string | null;
  readonly parentThreadId: string | null;
  readonly forkedFromId: string | null;
  readonly cliVersion: string | null;
}

// The device and inode that the walk saw, so a replaced file is refused.
type FileIdentity = NonNullable<LineOptions["identity"]>;

// The last part of a path, with only plain characters. The "u" flag makes a
// surrogate pair one character.
export function folderLabel(cwd: unknown): string | null {
  if (typeof cwd !== "string") return null;
  const last = cwd.split(/[\\/]/).findLast((part) => part !== "");
  return last === undefined ? null : last.replace(/[^A-Za-z0-9._-]/gu, "?").slice(0, FOLDER_LABEL_MAX);
}

function readCwd(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readAt(value: unknown, nowMs: number): number | null {
  const at = sanitizeTime(value, nowMs);
  return at.ok ? at.value : null;
}

export interface ClaudeHead extends LogHead {
  // The byte limit ended the read before a row with the folder.
  readonly cut: boolean;
}

// A transcript has no one head row: each value comes from the first row that has it.
export function readClaudeHead(path: string, identity: FileIdentity, deps: FsDeps = defaultDeps()): Result<ClaudeHead, FsError> {
  const now = deps.nowMs();
  let cwd: string | null = null;
  let at: number | null = null;
  const read = readRows(path, { offset: 0, maxBytes: HEAD_BYTES, identity }, (row) => {
    cwd ??= readCwd(row["cwd"]);
    at ??= readAt(row["timestamp"], now);
  }, deps);
  return read.ok ? ok({ cwd, folder: folderLabel(cwd), at, cut: cwd === null && read.value.size > HEAD_BYTES }) : read;
}

function codexHeadOf(row: Row, nowMs: number): CodexHead | null {
  const payload = row["type"] === "session_meta" ? asRow(row["payload"]) : null;
  if (payload === null) return null;
  const cwd = readCwd(payload["cwd"]);
  return {
    id: readId(payload["id"]),
    sessionId: readId(payload["session_id"]),
    parentThreadId: readId(payload["parent_thread_id"]),
    forkedFromId: readId(payload["forked_from_id"]),
    cliVersion: readId(payload["cli_version"]),
    cwd,
    folder: folderLabel(cwd),
    at: readAt(row["timestamp"], nowMs),
  };
}

// Only the first row counts: a later session_meta can be a copy of the parent.
// Null means that the first row is not a session_meta that fits in HEAD_BYTES.
export function readCodexHead(path: string, identity: FileIdentity, deps: FsDeps = defaultDeps()): Result<CodexHead | null, FsError> {
  let head: CodexHead | null = null;
  const read = readRows(path, { offset: 0, maxBytes: HEAD_BYTES, firstLineOnly: true, identity }, (row) => {
    head = codexHeadOf(row, deps.nowMs());
  }, deps);
  return read.ok ? ok(head) : read;
}

// The same head from a compressed file. One read gives it and says if the row was cut.
export async function readPackedCodexHead(
  path: string, identity: FileIdentity, deps: FsDeps, zstd: CreateZstd | null,
): Promise<Result<{ readonly head: CodexHead | null; readonly cut: boolean }, PackedError>> {
  let head: CodexHead | null = null;
  const read = await readPackedRows(path, { maxBytes: HEAD_BYTES, firstLineOnly: true, identity }, (row) => {
    head = codexHeadOf(row, deps.nowMs());
  }, deps, zstd);
  if (!read.ok) return read;
  // `stopped` is also true for a file with many empty frames, where the size can be 0.
  const { offset, size, stopped } = read.value;
  return ok({ head, cut: offset === 0 && (stopped || size > HEAD_BYTES) });
}

// The first row did not end inside HEAD_BYTES, so a null head says nothing about it.
export function isCodexHeadCut(path: string, identity: FileIdentity, deps: FsDeps = defaultDeps()): Result<boolean, FsError> {
  const read = readRows(path, { offset: 0, maxBytes: HEAD_BYTES, firstLineOnly: true, identity }, () => undefined, deps);
  // The offset moves only to the end of a complete line.
  return read.ok ? ok(read.value.offset === 0 && read.value.size > HEAD_BYTES) : read;
}
