// The manual proof of `cost` on copies of real logs. It compares the shipped count with the
// totals that Claude Code and Codex wrote in their own logs.
//
//   node test/cost-proof.ts <folder of copies> [sessions of each agent]
//
// The folder is a scratch home with `.claude/projects/<folder>/<uuid>.jsonl` and
// `.codex/sessions/`. The sample number of a Claude session is the number in the name of its
// project folder. The output holds numbers, model names, versions and sample numbers only.

import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { TOKEN_BUCKETS, asRow, err, familyOf, ok, type Result, type TokenRecord } from "../src/core.ts";
import { findCostSession, type CostSession } from "../src/cost-session.ts";
import { COUNT_LIMITS, countSessionCost, type SessionCost } from "../src/cost.ts";
import { readRows, type Row } from "../src/lines.ts";
import { readPackedRows } from "../src/packed-lines.ts";
import { usdOf } from "../src/prices.ts";
import { uuidOfName } from "../src/sessions.ts";
import { parseClaudeRow, readCodexThreadId, type CodexHead } from "../src/sources.ts";
import { guardPath, type GuardOptions } from "./sandbox.ts";

const MAX_NAMES = 100_000;
const MAX_LINES = 10;

interface Folders {
  readonly home: string;
  readonly claude: string;
  readonly codex: string;
}

export function proofFolders(folder: string, options: GuardOptions = {}): Result<Folders, "under_real_home" | "unresolved_path"> {
  const folders = { home: folder, claude: join(folder, ".claude", "projects"), codex: join(folder, ".codex", "sessions") };
  for (const path of Object.values(folders)) {
    const checked = guardPath(path, options);
    if (!checked.ok) return err(checked.error);
  }
  return ok(folders);
}

// --- shared ------------------------------------------------------------------

type Tally = Map<string, number>;
type Log = CostSession["files"][number];

const add = (tally: Tally, key: string, by = 1): void => void tally.set(key, (tally.get(key) ?? 0) + by);
const listed = (tally: Tally): string => [...tally].map(([key, count]) => `${key}: ${count}`).join(", ") || "none";
const lines = (tally: Tally): string => [...tally].map(([key, count]) => `${key}: ${count}`).join("\n");
const numberOf = (value: unknown): number => (typeof value === "number" ? value : 0);
const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;
const dollars = (value: number): string => value.toFixed(2);

// A short plain word is printed as it is. Other text never is.
const kindOf = (value: unknown): string =>
  typeof value === "string" ? (/^[a-z0-9_]{0,20}$/.test(value) ? `"${value}"` : "other string") : value === null ? "null" : typeof value;
const versionOf = (value: unknown): string =>
  typeof value === "string" && /^\d+\.\d+\.\d+(-[a-z0-9.]{1,12})?$/.test(value) ? value : "?";

function median(values: readonly number[]): number {
  const sorted = [...values].sort((first, second) => first - second);
  const half = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[half]! : ((sorted[half - 1] ?? NaN) + (sorted[half] ?? NaN)) / 2;
}

async function countOf(folders: Folders, id: string): Promise<Result<{ session: CostSession; cost: SessionCost }, string>> {
  const found = await findCostSession({
    argument: id, env: {}, cwd: folders.home, homeDir: folders.home, claudeRoot: folders.claude, codexRoot: folders.codex,
  });
  if (!found.ok) return err(found.error.code);
  return ok({ session: found.value, cost: await countSessionCost(found.value) });
}

function reasonsInto(sessions: Tally, counts: Tally, cost: SessionCost): void {
  for (const { code, count } of cost.reasons) {
    add(sessions, code);
    if (count !== null) add(counts, code, count);
  }
  if (cost.partial) add(sessions, "partial");
}

function printReasons(sessions: Tally, counts: Tally): void {
  console.log("| Reason | Sessions | Sum of counts |\n|---|---|---|");
  for (const [code, count] of sessions) console.log(`| ${code} | ${count} | ${counts.get(code) ?? "-"} |`);
}

// --- Claude ------------------------------------------------------------------

interface ModelUse {
  readonly model: string;
  readonly tokens: TokenRecord;
  readonly usd: number;
  readonly searches: number;
  readonly splitDiffers: boolean;
}

const cleanModel = (name: string): string => familyOf("claude", name.replace(/\[1m\]$/i, ""));
const isClaude = (model: string): boolean => model.startsWith("claude-");

function reportedOf(row: Row): ModelUse[] {
  return Object.entries(asRow(row["modelUsage"]) ?? {}).map(([name, value]) => {
    const use = asRow(value) ?? {};
    const created = numberOf(use["cacheCreationInputTokens"]);
    const cacheWrite1h = numberOf(use["cacheCreationEphemeral1hInputTokens"]);
    const short = numberOf(use["cacheCreationEphemeral5mInputTokens"]);
    return {
      model: cleanModel(name),
      tokens: {
        input: numberOf(use["inputTokens"]),
        // A write with no lifetime has the short price.
        cacheWrite5m: Math.max(short, created - cacheWrite1h),
        cacheWrite1h,
        cacheRead: numberOf(use["cacheReadInputTokens"]),
        output: numberOf(use["outputTokens"]),
      },
      usd: numberOf(use["costUSD"]),
      searches: numberOf(use["webSearchRequests"]),
      splitDiffers: short + cacheWrite1h !== created,
    };
  });
}

const sourcesOf = (row: Row): readonly (readonly [string, unknown])[] => [
  ["forkedFrom.sessionId", asRow(row["forkedFrom"])?.["sessionId"]],
  ["requestSessionId", row["requestSessionId"]],
];
const isOther = (id: unknown, uuid: string): boolean => typeof id === "string" && id.toLowerCase() !== uuid;
const isCopied = (row: Row, uuid: string): boolean => sourcesOf(row).some(([, id]) => isOther(id, uuid));

function fieldsInto(fields: Tally, row: Row, uuid: string): void {
  for (const [field, id] of sourcesOf(row)) {
    if (id === undefined) continue;
    add(fields, `${field} = ${typeof id !== "string" ? kindOf(id) : isOther(id, uuid) ? "another session" : "this session"}`);
  }
  const answer = asRow(asRow(row["attachment"])?.["came"]) ?? asRow(row["message"]);
  const usage = asRow(answer?.["usage"]);
  for (const field of ["speed", "inference_geo"]) {
    if (usage !== null && usage[field] !== undefined) add(fields, `${field} = ${kindOf(usage[field])}`);
  }
}

// The last total that Claude Code wrote, and what came after it.
function readClaude(session: CostSession, fields: Tally) {
  const uuid = session.files[0]?.uuid ?? "";
  const nowMs = Date.now();
  let last: Row | null = null;
  let seen = 0;
  let costAt = 0;
  let version = "?";
  let longRows = 0;
  let badRows = 0;
  let unread = 0;
  const leadAfter = new Set<string>();
  const subagents = new Map<string, number>();
  for (const file of session.files) {
    const scanned = readRows(file.path, { offset: 0, identity: file }, (row) => {
      fieldsInto(fields, row, uuid);
      const reply = parseClaudeRow(row, nowMs);
      const own = reply.ok && !isCopied(row, uuid) ? reply.value : null;
      if (file.role === "subagent") {
        if (own !== null) subagents.set(own.key, own.at);
        return;
      }
      if (file.kind !== "log") return;
      if (row["type"] === "cost-state") {
        last = row;
        costAt = seen;
        leadAfter.clear();
        return;
      }
      const at = Date.parse(String(row["timestamp"]));
      if (at > seen) seen = at;
      if (versionOf(row["version"]) !== "?") version = versionOf(row["version"]);
      if (own !== null) leadAfter.add(own.key);
    });
    if (!scanned.ok) {
      unread += 1;
      continue;
    }
    longRows += scanned.value.skippedLong;
    badRows += scanned.value.badJson + scanned.value.notObject;
  }
  const row = last as Row | null;
  return {
    reported: row === null ? null : reportedOf(row),
    total: numberOf(row?.["totalCostUSD"]),
    unknownModel: row?.["hasUnknownModelCost"] === true,
    version,
    longRows,
    badRows,
    unread,
    lateLead: leadAfter.size,
    lateSubagent: [...subagents.values()].filter((at) => at > costAt).length,
  };
}

interface Compared {
  readonly n: number;
  readonly version: string;
  readonly ours: number;
  readonly copied: number;
  readonly reported: number;
  // Null: a web call has no usable ID.
  readonly web: number | null;
  readonly searches: number;
  readonly reasons: string;
  readonly missing: readonly string[];
}

const below = (row: Compared): number => (row.ours - row.reported) / row.reported;

// Reported tokens less ours, for each Claude model and token kind.
function missingOf(reported: readonly ModelUse[], cost: SessionCost): string[] {
  const rest = new Map<string, number[]>();
  const put = (model: string, tokens: TokenRecord, sign: number): void => {
    if (!isClaude(model)) return;
    const columns = rest.get(model) ?? TOKEN_BUCKETS.map(() => 0);
    rest.set(model, TOKEN_BUCKETS.map((bucket, index) => columns[index]! + sign * tokens[bucket]));
  };
  for (const use of reported) put(use.model, use.tokens, 1);
  for (const use of cost.models) put(cleanModel(use.model), use.tokens, -1);
  return [...rest].filter(([, columns]) => columns.some((count) => count !== 0))
    .map(([model, columns]) => `${model} ${TOKEN_BUCKETS.map((bucket, index) => `${bucket} ${columns[index]}`).join(", ")}`);
}

function printTargets(rows: readonly Compared[], priceEqual: number, priceAll: number): void {
  const line = (check: string, target: string, result: string, pass: boolean | null): void =>
    console.log(`| ${check} | ${target} | ${result} | ${pass === null ? "report" : pass ? "pass" : "MISS"} |`);
  const share = (part: readonly Compared[], test: (row: Compared) => boolean) => {
    const count = part.filter(test).length;
    return { text: `${count} of ${part.length} (${percent(count / part.length)})`, value: count / part.length };
  };
  const worst = (part: readonly Compared[]): number => Math.min(...part.map(below));
  // The total of Claude Code is the total of a process. For a fork it can include the first session too.
  const forks = rows.filter((row) => row.copied > 0);
  const single = rows.filter((row) => row.copied === 0);
  const few = single.filter((row) => row.web !== null && row.web < 10);
  const many = single.filter((row) => row.web !== null && row.web >= 10);
  const notAbove = share(rows, (row) => row.ours - row.reported <= 0.005);
  const price = priceEqual / priceAll;
  const middle = median(rows.map(below));
  const within = (row: Compared): boolean => Math.abs(below(row)) <= 0.10;
  const allWithin = share(rows, within);
  const fewWithin = share(few, within);
  console.log("| Check | Target | Result | |\n|---|---|---|---|");
  line("Never above reported (0.005 USD)", "100%", notAbove.text, notAbove.value === 1);
  line("Price test", "99% equal to 0.0001 USD", `${priceEqual} of ${priceAll} (${percent(price)})`, price >= 0.99);
  line("Middle, all", "not more than 5% below", percent(middle), middle >= -0.05);
  line("Within 10%, all", "at least 80%", allWithin.text, allWithin.value >= 0.80);
  line("Fewer than 10 web calls, not a fork: within 10%", "at least 90%", fewWithin.text, fewWithin.value >= 0.90);
  line("Fewer than 10 web calls, not a fork: worst", "not more than 20% below", percent(worst(few)), worst(few) >= -0.20);
  line(`10 or more web calls: worst (${many.length} sessions)`, "no limit", many.length === 0 ? "none" : percent(worst(many)), null);
  line(`forks: worst (${forks.length} sessions)`, "no limit", forks.length === 0 ? "none" : percent(worst(forks)), null);
  console.log(`web call count not known: ${rows.length - forks.length - few.length - many.length} sessions`);
  const higher = single.map((row) => (row.reported - row.ours) / row.ours);
  console.log(`reported is higher, not a fork: middle ${percent(median(higher))}, worst ${percent(Math.max(...higher))}`);
}

async function proveClaude(folders: Folders, limit: number): Promise<void> {
  const logs = readdirSync(folders.claude).slice(0, MAX_NAMES).flatMap((folder) =>
    readdirSync(join(folders.claude, folder)).slice(0, MAX_NAMES).filter((name) => name.endsWith(".jsonl"))
      .map((name) => ({ n: Number(/^p(\d+)$/.exec(folder)?.[1] ?? 0), id: basename(name, ".jsonl") })))
    .sort((first, second) => first.n - second.n).slice(0, limit);
  const rows: Compared[] = [];
  const fields: Tally = new Map();
  const reasons: Tally = new Map();
  const counts: Tally = new Map();
  const failed: Tally = new Map();
  const seen: Tally = new Map();
  const priceMisses: string[] = [];
  const above: string[] = [];
  let priceEqual = 0;
  let priceAll = 0;
  for (const { n, id } of logs) {
    try {
      const counted = await countOf(folders, id);
      if (!counted.ok) {
        add(failed, counted.error);
        continue;
      }
      const { session, cost } = counted.value;
      const read = readClaude(session, fields);
      reasonsInto(reasons, counts, cost);
      add(seen, "sessions with copied replies", cost.copiedReplies > 0 ? 1 : 0);
      add(seen, "copied replies", cost.copiedReplies);
      add(seen, "sessions with subagent replies after the last cost row", read.lateSubagent > 0 ? 1 : 0);
      add(seen, "subagent replies after the last cost row", read.lateSubagent);
      add(seen, "sessions with lead replies after the last cost row", read.lateLead > 0 ? 1 : 0);
      add(seen, "sessions with a row over the line cap", read.longRows > 0 ? 1 : 0);
      add(seen, "rows over the line cap", read.longRows);
      add(seen, "rows with bad JSON or no object", read.badRows);
      add(seen, "log files not read by the proof", read.unread);
      if (read.reported === null) {
        add(failed, "no cost row");
        continue;
      }
      const claude = read.reported.filter((use) => isClaude(use.model));
      const reported = claude.reduce((sum, use) => sum + use.usd, 0);
      const models = cost.models.filter((use) => isClaude(cleanModel(use.model)));
      add(seen, "sessions with an unpriced Claude request", models.some((use) => use.unpriced > 0) ? 1 : 0);
      add(seen, "sessions with cost of other models in the total", Math.abs(read.total - reported) > 0.001 ? 1 : 0);
      add(seen, "sessions where Claude Code says unknown model cost", read.unknownModel ? 1 : 0);
      for (const use of claude) {
        add(seen, "model entries with a write split that differs from the write total", use.splitDiffers ? 1 : 0);
        if (use.model === "claude-haiku-5-5") {
          add(seen, "Haiku 5.5 entries outside the price test");
          continue;
        }
        priceAll += 1;
        const priced = usdOf(use.model, use.tokens);
        const gap = priced === null ? null : priced + 0.01 * use.searches - use.usd;
        if (gap !== null && Math.abs(gap) <= 0.0001) priceEqual += 1;
        else priceMisses.push(`sample ${n}, ${use.model}: ${gap === null ? "no price" : `ours less theirs ${gap.toFixed(4)} of ${use.usd.toFixed(4)}`}`);
      }
      const web = cost.reasons.find((reason) => reason.code === "web_calls");
      const row: Compared = {
        n, version: read.version, reported, copied: cost.copiedReplies,
        ours: models.reduce((sum, use) => sum + (use.usd ?? 0), 0),
        web: web === undefined ? 0 : web.count,
        searches: claude.reduce((sum, use) => sum + use.searches, 0),
        reasons: cost.reasons.map((reason) => reason.code).join(", ") || "none",
        missing: missingOf(read.reported, cost),
      };
      rows.push(row);
      if (row.ours - row.reported > 0.005) {
        above.push(`sample ${n} (${row.version}): ours ${row.ours.toFixed(4)}, reported ${row.reported.toFixed(4)}, ` +
          `late subagent replies ${read.lateSubagent}, late lead replies ${read.lateLead}\n  reported less ours: ${row.missing.join("; ")}`);
      }
    } catch {
      add(failed, "unexpected failure");
    }
  }
  console.log(`## Claude: ${logs.length} sessions, ${rows.length} compared; failed: ${listed(failed)}`);
  printTargets(rows, priceEqual, priceAll);
  console.log(`\nprice test misses (${priceMisses.length}):\n${priceMisses.slice(0, MAX_LINES).join("\n")}`);
  console.log(`\nabove reported (${above.length}):\n${above.slice(0, MAX_LINES).join("\n")}\n`);
  printReasons(reasons, counts);
  console.log(`\n${lines(seen)}`);
  console.log(`\nfields, rows of all files:\n${lines(fields)}`);
  console.log("\nworst five\n| Sample | Ours | Reported | Below | Version | Web calls | Web searches | Reasons |\n|---|---|---|---|---|---|---|---|");
  const worst = [...rows].sort((first, second) => below(first) - below(second)).slice(0, 5);
  for (const row of worst) {
    console.log(`| ${row.n} | ${dollars(row.ours)} | ${dollars(row.reported)} | ${percent(below(row))} | ${row.version} | ${row.web ?? "?"} | ${row.searches} | ${row.reasons} |`);
  }
  console.log("\nreported less ours, tokens");
  for (const row of worst) console.log(`sample ${row.n}: ${row.missing.join("; ") || "none"}`);
}

// --- Codex -------------------------------------------------------------------

const CODEX_TOTAL = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens"] as const;

// The last total of the thread itself, and the service tiers of its settings.
async function readCodex(files: readonly Log[], thread: string, tiers: Tally, form: Tally): Promise<Row | null> {
  let total: Row | null = null;
  let totalAt = 0;
  for (const file of files) {
    const prefilter = ["token_usage_record", "thread_settings_applied"];
    const onRow = (row: Row): void => {
      const payload = asRow(row["payload"]);
      if (row["type"] === "event_msg" && payload?.["type"] === "thread_settings_applied") {
        const tier = asRow(payload["thread_settings"])?.["service_tier"];
        add(tiers, tier === undefined ? "no service_tier" : `service_tier ${kindOf(tier)}`);
        return;
      }
      if (row["type"] !== "token_usage_record" || readCodexThreadId(row)?.toLowerCase() !== thread) return;
      const usage = asRow(payload?.["thread_token_usage"]);
      const at = Date.parse(String(row["timestamp"]));
      if (usage === null || at < totalAt) return;
      total = usage;
      totalAt = at;
    };
    // A compressed file needs a byte limit: the answer itself has the same one.
    if (file.compressed) await readPackedRows(file.path, { maxBytes: COUNT_LIMITS.bytes, identity: file, prefilter }, onRow);
    else readRows(file.path, { offset: 0, identity: file, prefilter }, onRow);
  }
  const last = total as Row | null;
  if (last !== null) {
    const [input, cached, written, output] = CODEX_TOTAL.map((key) => numberOf(last[key])) as [number, number, number, number];
    add(form, "totals");
    add(form, "total_tokens = input + output", numberOf(last["total_tokens"]) === input + output ? 1 : 0);
    add(form, "cached + cache write <= input", cached + written <= input ? 1 : 0);
    add(form, "with cached input", cached > 0 ? 1 : 0);
    add(form, "with a cache write", written > 0 ? 1 : 0);
    add(form, "with no cache write field", last["cache_write_input_tokens"] === undefined ? 1 : 0);
  }
  return last;
}

// The name of a Codex log, plain or compressed.
const CODEX_LOG = /^(.*)\.jsonl(\.zst)?$/s;

export async function proveCodex(folders: Folders, limit: number): Promise<void> {
  const logs = readdirSync(folders.codex, { recursive: true, encoding: "utf8" }).slice(0, MAX_NAMES)
    .flatMap((name) => CODEX_LOG.exec(basename(name))?.[1] ?? [])
    .flatMap((stem) => uuidOfName("codex", stem)?.toLowerCase() ?? []);
  const threads = [...new Set(logs)].sort().slice(0, limit);
  const reasons: Tally = new Map();
  const counts: Tally = new Map();
  const failed: Tally = new Map();
  const seen: Tally = new Map();
  const tiers: Tally = new Map();
  const form: Tally = new Map();
  const differences: string[] = [];
  for (const [index, thread] of threads.entries()) {
    try {
      const counted = await countOf(folders, thread);
      if (!counted.ok) {
        add(failed, counted.error);
        continue;
      }
      const { session, cost } = counted.value;
      reasonsInto(reasons, counts, cost);
      // Our count of a session holds its children. The lead group is the thread itself.
      const own = session.files.filter((file) => file.uuid === thread && file.role === "lead");
      const head = (own[0]?.head ?? null) as CodexHead | null;
      const forked = head !== null && head.forkedFromId !== null;
      const child = head !== null && head.parentThreadId !== null;
      const kind = child ? (forked ? "forked child" : "child") : forked ? "user fork" : "main";
      const old = cost.reasons.some((reason) => reason.code === "old_log_format");
      add(seen, `${kind} threads`);
      add(seen, "threads with old events", old ? 1 : 0);
      const theirs = await readCodex(own, thread, tiers, form);
      if (theirs === null) {
        add(seen, `no thread total, ${cost.lead.requests > 0 ? "with" : "without"} counted requests`);
        continue;
      }
      const tokens = cost.lead.tokens;
      const written = tokens.cacheWrite5m + tokens.cacheWrite1h;
      const ours = [tokens.input + written + tokens.cacheRead, tokens.cacheRead, written, tokens.output];
      const gaps = CODEX_TOTAL.flatMap((key, column) => {
        const gap = ours[column]! - numberOf(theirs[key]);
        return gap === 0 ? [] : [`${key} ${gap}`];
      });
      add(seen, `${gaps.length === 0 ? "equal" : "NOT EQUAL"}: ${kind}${old ? ", old events" : ""}`);
      if (gaps.length > 0) {
        differences.push(`thread ${index}, ${kind}, ${versionOf(head?.cliVersion)}, ${cost.lead.requests} requests, ours less theirs: ${gaps.join(", ")}`);
      }
    } catch {
      add(failed, "unexpected failure");
    }
  }
  console.log(`## Codex: ${logs.length} log files, ${threads.length} threads compared; failed: ${listed(failed)}`);
  console.log(lines(seen));
  console.log(`\nnot equal (${differences.length}):\n${differences.slice(0, MAX_LINES).join("\n")}`);
  console.log(`\nform of the thread total: ${listed(form)}`);
  console.log(`thread_settings_applied: ${listed(tiers)}\n`);
  printReasons(reasons, counts);
}

async function main(args: readonly string[]): Promise<void> {
  const [folder, limit] = args;
  const folders = folder === undefined ? null : proofFolders(folder);
  if (folders === null || !folders.ok) {
    console.log(folders === null ? "usage: node test/cost-proof.ts <folder of copies> [sessions]" : `refused: ${folders.error}`);
    process.exitCode = 1;
    return;
  }
  const most = limit === undefined ? MAX_NAMES : Number(limit);
  const started = Date.now();
  await proveClaude(folders.value, most);
  console.log("");
  await proveCodex(folders.value, most);
  console.log(`\nrun: ${Math.round((Date.now() - started) / 1000)} s, peak ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`);
}

if (process.argv[1] === import.meta.filename) await main(process.argv.slice(2));
