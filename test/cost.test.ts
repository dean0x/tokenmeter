import "./isolate.ts";

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import * as zlib from "node:zlib";
import { folderKey } from "../src/core.ts";
import * as cost from "../src/cost.ts";
import { SEARCH_LIMITS, type SearchLimits } from "../src/cost-files.ts";
import { findCostSession } from "../src/cost-session.ts";
import { defaultDeps, type FsDeps } from "../src/fsafe.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 10, 18, 12);
const AT = NOW - 60 * MINUTE;
const DEPS: FsDeps = { ...defaultDeps(), nowMs: () => NOW };
const uuid = (n: number): string => `abcdef00-1111-4222-8333-${String(n).padStart(12, "0")}`;
const iso = (at: number): string => new Date(at).toISOString();
const NEEDS_ZSTD = { skip: typeof zlib.zstdCompressSync === "function" ? false : "this Node has no zstd" };
const pack = (text: string): Buffer => zlib.zstdCompressSync(Buffer.from(text));

type Row = Record<string, unknown>;

interface Reply {
  readonly model?: string;
  readonly at?: number;
  readonly input?: number;
  readonly write5m?: number;
  readonly write1h?: number;
  readonly read?: number;
  readonly output?: number;
  readonly forkedFrom?: string;
  readonly requestSession?: string;
  readonly speed?: string;
  readonly geo?: string;
  // A tool call is a name and an ID.
  readonly tools?: readonly (readonly [string, string?])[];
}

// One assistant row of a Claude log. Rows with the same name are one reply.
function reply(name: string, of: Reply = {}): Row {
  const write5m = of.write5m ?? 0;
  const write1h = of.write1h ?? 0;
  return {
    type: "assistant", timestamp: iso(of.at ?? AT), cwd: "/work/app", requestId: `req_${name}`,
    ...(of.forkedFrom === undefined ? {} : { forkedFrom: { sessionId: of.forkedFrom } }),
    ...(of.requestSession === undefined ? {} : { requestSessionId: of.requestSession }),
    message: {
      id: `msg_01${name}`, model: of.model ?? "claude-sonnet-5-6",
      content: (of.tools ?? []).map(([tool, id]) => ({ type: "tool_use", name: tool, id, input: { query: "PRIVATE" } })),
      usage: {
        input_tokens: of.input ?? 1000, output_tokens: of.output ?? 100,
        cache_creation_input_tokens: write5m + write1h, cache_read_input_tokens: of.read ?? 0,
        cache_creation: { ephemeral_1h_input_tokens: write1h },
        speed: of.speed, inference_geo: of.geo,
      },
    },
  };
}

const CALL_USAGE = { input_tokens: 2000, output_tokens: 500, cache_read_input_tokens: 100_000 };

function callRow(rowId: string, parentUuid: string | null, call: Row | null): Row {
  return {
    type: call === null ? "user" : "attachment", uuid: rowId, parentUuid, timestamp: iso(AT), cwd: "/work/app",
    ...(call === null ? {} : { attachment: { type: "model_call", source: "compact", ...call } }),
  };
}
const sent = (rowId: string, model = "claude-sonnet-5-6"): Row => callRow(rowId, null, { sent: { model } });
const came = (parent: string, requestId: string, usage: Row | null = CALL_USAGE): Row =>
  callRow(`came-${requestId}`, parent, { came: { requestId, ...(usage === null ? {} : { usage }) } });

const lines = (rows: readonly (Row | string)[]): string =>
  rows.map((row) => `${typeof row === "string" ? row : JSON.stringify(row)}\n`).join("");

interface Options {
  readonly argument?: string;
  readonly limits?: Partial<cost.CountLimits>;
  readonly search?: Partial<SearchLimits>;
  readonly deps?: FsDeps;
  // Runs between the search and the read.
  readonly between?: () => void;
  // Null: a Node with no zstd.
  readonly zstd?: typeof zlib.createZstdDecompress | null;
}

function fixture(t: TestContext) {
  const box = makeSandbox(t);
  const cwd = box.path("work", "app");
  mkdirSync(cwd, { recursive: true });
  const claudeRoot = join(box.home, ".claude", "projects");
  const codexRoot = join(box.home, ".codex", "sessions");
  const write = (path: string, text: string | Buffer): string => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  };
  const sessionFolder = join(claudeRoot, folderKey(cwd), uuid(1));
  const head = { type: "user", cwd, timestamp: iso(AT - MINUTE) };
  const find = async (options: Options = {}) => {
    const found = await findCostSession({
      argument: options.argument ?? uuid(1), env: {}, cwd, homeDir: box.home, claudeRoot: null, codexRoot: null,
    }, DEPS, { ...SEARCH_LIMITS, ...options.search }, options.zstd);
    assert.ok(found.ok, found.ok ? "" : found.error.code);
    return found.value;
  };
  return {
    box, cwd, claudeRoot, codexRoot, write, sessionFolder, find,
    // The lead log starts with the row that gives the folder of the session.
    lead: (...rows: readonly (Row | string)[]) => write(`${sessionFolder}.jsonl`, lines([head, ...rows])),
    subagent: (name: string, ...rows: readonly (Row | string)[]) =>
      write(join(sessionFolder, "subagents", `agent-${name}.jsonl`), lines(rows)),
    calls: (...rows: readonly Row[]) => write(join(sessionFolder, "subagents", "model-calls", "calls.jsonl.record"), lines(rows)),
    async count(options: Options = {}) {
      const session = await find(options);
      options.between?.();
      return cost.countSessionCost(session, options.deps ?? DEPS, { ...cost.COUNT_LIMITS, ...options.limits }, options.zstd);
    },
  };
}

const reasons = (answer: cost.SessionCost) => Object.fromEntries(answer.reasons.map((reason) => [reason.code, reason.count]));
const near = (actual: number | null, expected: number): void =>
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
const tokens = (input: number, cacheWrite5m: number, cacheWrite1h: number, cacheRead: number, output: number) =>
  ({ input, cacheWrite5m, cacheWrite1h, cacheRead, output });

test("a Claude reply on four lines counts once, with the largest output", async (t) => {
  const { lead, count } = fixture(t);
  lead(...[10, 50, 500, 500].map((output) => reply("a", { output, write5m: 10, write1h: 20, read: 30 })));
  const answer = await count();
  assert.deepEqual([answer.total.requests, answer.total.tokens], [1, tokens(1000, 10, 20, 30, 500)]);
  near(answer.total.usd, (1000 * 2 + 10 * 2.5 + 20 * 4 + 30 * 0.1 + 500 * 10) / 1e6);
  assert.deepEqual([answer.agent, answer.folder, answer.selectedBy], ["claude", "app", "argument"]);
  assert.deepEqual([answer.startedAt, answer.lastReplyAt, answer.reasons, answer.partial], [AT - MINUTE, AT, [], false]);
});

test("a reply with rows on both sides of midnight UTC counts once", async (t) => {
  const { lead, count } = fixture(t);
  const midnight = Date.UTC(2026, 10, 18);
  lead(reply("a", { at: midnight - 1000 }), reply("a", { at: midnight + 1000 }));
  assert.equal((await count()).total.requests, 1);
});

test("a reply in the lead log and in a subagent log counts for the lead only", async (t) => {
  const { lead, subagent, count } = fixture(t);
  lead(reply("a"));
  subagent("x", reply("a"), reply("b"));
  subagent("y", reply("c"));
  const answer = await count();
  assert.deepEqual([answer.lead.requests, answer.subagents.requests, answer.subagents.count, answer.total.requests], [1, 2, 2, 3]);
});

test("replies that were copied from another session do not count, and their number shows", async (t) => {
  const { lead, count } = fixture(t);
  const other = uuid(2);
  const old = AT - 600 * MINUTE;
  lead(
    reply("a", { forkedFrom: other, at: old }), reply("a", { forkedFrom: other, at: old }),
    reply("b", { forkedFrom: other, at: old }),
    reply("c", { forkedFrom: uuid(1).toUpperCase() }), reply("d"),
  );
  const answer = await count();
  assert.deepEqual([answer.total.requests, answer.copiedReplies, answer.reasons], [2, 2, []]);
  assert.equal(answer.startedAt, AT - MINUTE);
});

test("a fork counts only its own replies, also when a copy has no tokens but an old cache write", async (t) => {
  const { lead, subagent, count } = fixture(t);
  const first = uuid(2);
  const old = AT - 600 * MINUTE;
  const emptied = reply("b", { requestSession: first, at: old, input: 0, output: 0, write1h: 2000 });
  const usage = (emptied["message"] as Row)["usage"] as Row;
  usage["cache_creation_input_tokens"] = 0;
  // A copied row that is no reply has no mark, only its old time.
  const prompt = { type: "user", timestamp: iso(old - MINUTE) };
  lead(
    prompt, reply("a", { requestSession: first, at: old, tools: [["WebSearch", "toolu_old"]] }), emptied,
    reply("c", { requestSession: uuid(1).toUpperCase() }), reply("d"),
  );
  subagent("x", reply("e", { requestSession: uuid(1) }), reply("f", { requestSession: first, at: old }));
  const answer = await count();
  assert.deepEqual([answer.lead.requests, answer.subagents.requests, answer.copiedReplies, answer.reasons], [2, 1, 3, []]);
  assert.deepEqual([answer.total.tokens.input, answer.total.tokens.cacheWrite1h], [3000, 0]);
  assert.equal(answer.startedAt, AT - MINUTE);
});

test("a compact request finds its model over one step and over two steps", async (t) => {
  const { lead, calls, count } = fixture(t);
  lead(reply("a"));
  calls(sent("s1"), came("s1", "req_1"), sent("s2", "claude-opus-5-6"), callRow("between", "s2", null), came("between", "req_2"));
  const answer = await count();
  assert.deepEqual([answer.lead.requests, answer.lead.compact?.requests, answer.total.requests], [3, 2, 3]);
  assert.deepEqual(answer.lead.compact?.tokens, tokens(4000, 0, 0, 200_000, 1000));
  near(answer.lead.compact?.usd ?? null, (2000 * 2 + 100_000 * 0.1 + 500 * 10 + 2000 * 4 + 100_000 * 0.2 + 500 * 20) / 1e6);
  assert.deepEqual(answer.models.map((model) => [model.model, model.requests]), [["claude-opus-5-6", 1], ["claude-sonnet-5-6", 2]]);
});

test("a compact request ID that stands twice counts once", async (t) => {
  const { lead, calls, count } = fixture(t);
  lead();
  calls(sent("s1"), came("s1", "req_1"), came("s1", "req_1"));
  assert.equal((await count()).lead.compact?.requests, 1);
});

test("a compact request with no token count or no model leaves a sign", async (t) => {
  const { lead, calls, count } = fixture(t);
  lead();
  calls(sent("s1"), came("s1", "req_1", null), came("no-request", "req_2"));
  const answer = await count();
  assert.deepEqual(reasons(answer), { compact_without_usage: 1, bad_rows: 1 });
  assert.deepEqual([answer.partial, answer.lead.compact], [true, null]);
});

test("web calls count once for each tool call ID, and they do not change the cost", async (t) => {
  const { lead, subagent, count } = fixture(t);
  const tools = [["WebFetch", "toolu_1"], ["Read", "toolu_2"]] as const;
  lead(reply("a", { tools }), reply("a", { tools: [["WebSearch", "toolu_3"]] }), reply("a", { tools }));
  subagent("x", reply("b", { tools: [["WebSearch", "toolu_4"], ["WebFetch", "toolu_1"]] }));
  const answer = await count();
  assert.deepEqual([reasons(answer), answer.partial, answer.total.requests], [{ web_calls: 3 }, true, 2]);
  near(answer.total.usd, 2 * (1000 * 2 + 100 * 10) / 1e6);
});

test("a web call with no usable ID gives the sign with no number", async (t) => {
  const { lead, count } = fixture(t);
  lead(reply("a", { tools: [["WebFetch", "toolu_1"], ["WebFetch"]] }));
  assert.deepEqual((await count()).reasons, [{ code: "web_calls", count: null }]);
});

test("fast mode and US residency give extra_price, also for a compact request", async (t) => {
  const { lead, calls, count } = fixture(t);
  lead(reply("a", { speed: "fast" }), reply("a"), reply("b", { geo: "us" }), reply("c"));
  calls(sent("s1"), came("s1", "req_1", { ...CALL_USAGE, speed: "fast" }));
  const answer = await count();
  assert.deepEqual([reasons(answer), answer.partial, answer.canBeTooHigh], [{ extra_price: 3 }, true, false]);
});

test("a model with no list price shows its tokens and a null cost", async (t) => {
  const { lead, subagent, count } = fixture(t);
  lead(reply("a"));
  subagent("x", reply("b", { model: "claude-nova-9" }), reply("c", { model: "claude-nova-9" }));
  const answer = await count();
  assert.deepEqual([answer.subagents.usd, answer.subagents.unpriced, answer.total.unpriced, reasons(answer)],
    [null, 2, 2, { unknown_price: 2 }]);
  near(answer.total.usd, (1000 * 2 + 100 * 10) / 1e6);
  assert.deepEqual(answer.models.map((model) => [model.model, model.usd === null, model.tokens.input]),
    [["claude-sonnet-5-6", false, 1000], ["claude-nova-9", true, 2000]]);
});

test("the share units follow the route of each reply", async (t) => {
  const { lead, count } = fixture(t);
  // A reply of a proxy has no request ID. A "resp_" ID with a GPT model is a Codex reply.
  const proxied = (id: string, model: string): Row => {
    const row = reply("p", { model }) as { message: Row };
    return { ...row, requestId: undefined, message: { ...row.message, id } };
  };
  lead(reply("a"), proxied("resp_1", "gpt-6.1-sol"), proxied("msg_01XyZ", "glm-5"));
  const answer = await count();
  assert.deepEqual(answer.weighted, [
    { agent: "claude", units: 1000 * 0.5 + 100 * 2.5 },
    { agent: "codex", units: 1000 * 1 + 100 * 5 },
  ]);
  assert.equal(answer.total.requests, 3);
});

test("the models and lead plus subagents add up to the total, also above 16 models", async (t) => {
  const { lead, subagent, calls, count } = fixture(t);
  lead(reply("lead", { model: "claude-opus-5-6", output: 100_000 }));
  subagent("x", ...Array.from({ length: 20 }, (_, index) => reply(`s${index}`, { model: `claude-nova-${index}`, input: index + 1 })));
  subagent("y", reply("z", { model: "claude-sonnet-5-6", read: 7 }));
  calls(sent("s1"), came("s1", "req_1"));
  const answer = await count();
  assert.equal(answer.models.length, 17);
  assert.deepEqual(answer.models.slice(0, 2).map((model) => model.model), ["claude-opus-5-6", "claude-sonnet-5-6"]);
  assert.deepEqual([answer.models.at(-1)?.model, answer.models.at(-1)?.requests, answer.models.at(-1)?.usd], ["other models", 6, null]);
  for (const parts of [answer.models, [answer.lead, answer.subagents]]) {
    assert.equal(parts.reduce((sum, part) => sum + part.requests, 0), answer.total.requests);
    assert.equal(parts.reduce((sum, part) => sum + part.unpriced, 0), answer.total.unpriced);
    assert.equal(parts.reduce((sum, part) => sum + part.tokens.input, 0), answer.total.tokens.input);
    near(parts.reduce((sum, part) => sum + (part.usd ?? 0), 0), answer.total.usd ?? Number.NaN);
  }
  assert.equal((answer.lead.usd ?? 0) + (answer.subagents.usd ?? 0), answer.total.usd);
});

test("the largest answer stays under 64 KiB", async (t) => {
  const { lead, count } = fixture(t);
  const long = (index: number) => `claude-${"m".repeat(50)}${index}`;
  lead(
    ...Array.from({ length: 40 }, (_, index) => reply(`r${index}`, { model: long(index), speed: "fast", tools: [["WebFetch", `t${index}`]] })),
    "{damaged",
  );
  const answer = await count();
  assert.equal(answer.models.length, 17);
  assert.ok(Buffer.byteLength(JSON.stringify(answer)) < 64 * 1024);
});

test("a damaged row, a row above 1 MiB and a row with no end give bad_rows", async (t) => {
  const { lead, subagent, write, sessionFolder, count } = fixture(t);
  lead(reply("a"), "{damaged", "[1]", `{"type":"user","text":"${"x".repeat(1024 * 1024)}"}`);
  subagent("x", { ...reply("b"), timestamp: "not a time" });
  write(join(sessionFolder, "subagents", "agent-y.jsonl"), `${lines([reply("c")])}{"type":"assist`);
  const answer = await count();
  assert.deepEqual([reasons(answer), answer.partial, answer.total.requests], [{ bad_rows: 5 }, true, 2]);
});

test("replies of Cursor and Devin are not counted and give relayed_replies", async (t) => {
  const { lead, count } = fixture(t);
  const relayed = (id: string): Row => ({ ...reply("r"), message: { ...(reply("r") as { message: Row }).message, id } });
  lead(reply("a"), relayed("msg_cursor_1"), relayed("msg_cursor_1"), relayed("msg_devin_2"));
  const answer = await count();
  assert.deepEqual([reasons(answer), answer.total.requests], [{ relayed_replies: 2 }, 1]);
});

test("synthetic rows, API errors and rows of other types give no sign", async (t) => {
  const { lead, count } = fixture(t);
  const synthetic = reply("s", { model: "<synthetic>" });
  lead(reply("a"), synthetic, { ...reply("e"), isApiErrorMessage: true }, { type: "summary" }, { type: "assistant" });
  const answer = await count();
  assert.deepEqual([answer.reasons, answer.partial, answer.total.requests], [[], false, 1]);
});

test("a file that cannot be read gives unreadable_file", async (t) => {
  const { lead, subagent, count } = fixture(t);
  lead(reply("a"));
  const locked = subagent("x", reply("b"));
  chmodSync(locked, 0o000);
  const answer = await count();
  assert.deepEqual([reasons(answer), answer.total.requests, answer.subagents.count], [{ unreadable_file: 1 }, 1, 1]);
});

test("a file that was replaced after the search gives no content", async (t) => {
  const { lead, subagent, write, box, count } = fixture(t);
  lead(reply("a"));
  const path = subagent("x", reply("b"));
  const answer = await count({
    between: () => renameSync(write(box.path("spare"), lines([reply("c"), reply("d")])), path),
  });
  assert.deepEqual([reasons(answer), answer.total.requests, answer.subagents.requests], [{ unreadable_file: 1 }, 1, 0]);
});

test("logs of another owner give no content, and the cost is not known", async (t) => {
  const { lead, count } = fixture(t);
  lead(reply("a"));
  const answer = await count({ deps: { ...DEPS, uid: DEPS.uid + 1 } });
  assert.deepEqual([reasons(answer), answer.total.requests, answer.total.usd, answer.lead.usd],
    [{ unreadable_file: 1 }, 0, null, null]);
});

test("a session with no reply costs 0, and null if a part of its use is missing", async (t) => {
  const { lead, count } = fixture(t);
  lead();
  const empty = await count();
  assert.deepEqual([empty.total.requests, empty.total.usd, empty.lastReplyAt, empty.partial, empty.weighted], [0, 0, null, false, []]);
  lead("{damaged");
  assert.equal((await count()).total.usd, null);
});

test("a cut search gives its reason in the count", async (t) => {
  const { lead, subagent, count } = fixture(t);
  lead(reply("a"));
  subagent("x", reply("b"));
  subagent("y", reply("c"));
  const answer = await count({ search: { subagentFiles: 1 } });
  assert.deepEqual([reasons(answer), answer.partial, answer.searchCut], [{ search_limit: null }, true, true]);
});

test("the byte, time and reply limits each give read_limit", async (t) => {
  const { lead, subagent, count } = fixture(t);
  lead(reply("a"), reply("b"));
  subagent("x", reply("c"), reply("d"));
  let now = NOW;
  // One budget for the whole answer: the next log gets only what the lead left.
  const cases: readonly (Options & { readonly requests?: number })[] = [
    { limits: { bytes: 400 }, requests: 0 },
    { limits: { replies: 3 }, requests: 3 },
    { limits: { ms: 5 }, deps: { ...DEPS, nowMs: () => (now += 2) } },
  ];
  for (const { requests, ...options } of cases) {
    const answer = await count(options);
    assert.deepEqual([reasons(answer), answer.partial], [{ read_limit: null }, true], JSON.stringify(options.limits));
    if (requests === undefined) assert.ok(answer.total.requests < 4);
    else assert.equal(answer.total.requests, requests, JSON.stringify(options.limits));
  }
  assert.equal((await count()).total.requests, 4);
});

interface Meta {
  // Null: the first row names no version.
  readonly version?: string | null;
  readonly session?: number;
  readonly parent?: number;
  readonly forkedFrom?: number;
  // A compressed file, or one in the archive folder.
  readonly packed?: boolean;
  readonly archived?: boolean;
  // The second file of a thread has a rollout ID after the thread ID.
  readonly second?: number;
}

const OLD = "0.152.0";
const at = (type: string, payload: Row, when = AT): Row => ({ timestamp: iso(when), type, payload });
const turn = (model: string): Row => at("turn_context", { model });
const use = (input: number, cached = 0, output = 100): Row =>
  ({ input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output });
// A usage record of one thread.
const record = (thread: number, response: string, usage: Row = use(1000), model?: string): Row =>
  at("token_usage_record", { thread_id: uuid(thread), response_id: response, model, usage });
// The event of an older version: the use of the last request and the running total.
const event = (last: Row, total: number | Row): Row =>
  at("event_msg", { type: "token_count", info: { last_token_usage: last, total_token_usage: typeof total === "number" ? use(total) : total } });
// The event that follows a request which shortens the conversation: an estimate with no use.
const estimate = (): Row => event(use(0, 0, 0), 9999);
const settings = (tier: string | null): Row =>
  at("event_msg", { type: "thread_settings_applied", thread_settings: { service_tier: tier } });

function codexFixture(t: TestContext) {
  const base = fixture(t);
  const textOf = (n: number, meta: Meta, rows: readonly (Row | string)[]): string => lines([at("session_meta", {
    id: uuid(n), session_id: uuid(meta.session ?? n), cwd: base.cwd,
    cli_version: meta.version === null ? undefined : meta.version ?? "0.160.0",
    parent_thread_id: meta.parent === undefined ? undefined : uuid(meta.parent),
    forked_from_id: meta.forkedFrom === undefined ? undefined : uuid(meta.forkedFrom),
  }, AT - MINUTE), turn("gpt-6.1-sol"), ...rows]);
  const rollout = (n: number, meta: Meta = {}, ...rows: readonly (Row | string)[]) => {
    const second = meta.second === undefined ? "" : `_${uuid(meta.second)}`;
    const name = `rollout-2026-11-18T10-00-00-${uuid(n)}${second}.jsonl${meta.packed === true ? ".zst" : ""}`;
    const folder = meta.archived === true
      ? join(dirname(base.codexRoot), "archived_sessions") : join(base.codexRoot, "2026", "11", "18");
    const text = textOf(n, meta, rows);
    return base.write(join(folder, name), meta.packed === true ? pack(text) : text);
  };
  return { ...base, rollout, textOf };
}

// The parts of an answer that come from the counted rows.
const counted = (answer: cost.SessionCost) => [
  answer.total, answer.lead, answer.subagents, answer.models, answer.reasons, answer.startedAt, answer.lastReplyAt,
];

test("a compressed root with plain, compressed and archived children gives the same count as plain files", NEEDS_ZSTD, async (t) => {
  const write = (where: (n: number) => Meta) => {
    const { rollout, count } = codexFixture(t);
    rollout(1, where(1), record(1, "resp_1", use(1000, 400)), record(1, "resp_2"));
    rollout(2, { session: 1, parent: 1, ...where(2) }, record(2, "resp_2"), record(2, "resp_3", use(2000)));
    rollout(3, { session: 1, parent: 1, ...where(3) }, record(3, "resp_4"));
    rollout(4, { session: 1, parent: 2, ...where(4) }, record(4, "resp_5"));
    rollout(5, { session: 1, parent: 1, ...where(5) }, record(5, "resp_6"));
    return count();
  };
  const plain = await write(() => ({}));
  const mixed = await write((n) => [{}, { packed: true }, {}, { packed: true }, { archived: true },
    { archived: true, packed: true }][n]!);
  assert.deepEqual([plain.total.requests, plain.subagents.count, plain.partial], [6, 4, false]);
  assert.deepEqual(counted(mixed), counted(plain));
});

test("many small compressed files stop at the one byte limit of the answer", NEEDS_ZSTD, async (t) => {
  const { rollout, textOf, count } = codexFixture(t);
  rollout(1, { packed: true }, record(1, "resp_1"));
  for (let n = 2; n <= 12; n += 1) rollout(n, { session: 1, parent: 1, packed: true }, record(n, `resp_${n}`));
  // Room for three files, in unpacked bytes.
  const one = Buffer.byteLength(textOf(2, { session: 1, parent: 1 }, [record(2, "resp_2")]));
  const answer = await count({ limits: { bytes: 3 * one } });
  assert.deepEqual([reasons(answer), answer.partial], [{ read_limit: null }, true]);
  assert.ok(answer.total.requests >= 2 && answer.total.requests <= 4, `${answer.total.requests} requests`);
});

test("a damaged compressed file counts its rows, gives unreadable_file and uses the budget", NEEDS_ZSTD, async (t) => {
  const { rollout, textOf, write, count } = codexFixture(t);
  const lead = rollout(1, { packed: true });
  const whole = textOf(1, {}, [record(1, "resp_1"), record(1, "resp_2")]);
  write(lead, Buffer.concat([pack(whole), pack("x".repeat(200)).subarray(0, 12)]));
  rollout(2, { session: 1, parent: 1 }, record(2, "resp_3"));
  const answer = await count();
  assert.deepEqual([reasons(answer), answer.lead.requests, answer.subagents.requests], [{ unreadable_file: 1 }, 2, 1]);
  const cut = await count({ limits: { bytes: Buffer.byteLength(whole) + 10 } });
  assert.deepEqual([reasons(cut), cut.lead.requests, cut.subagents.requests], [{ read_limit: null, unreadable_file: 1 }, 2, 0]);
});

test("a compressed file that is gone or plain at the read gives unreadable_file", NEEDS_ZSTD, async (t) => {
  const { rollout, textOf, write, count } = codexFixture(t);
  rollout(1, {}, record(1, "resp_1"));
  const child = rollout(2, { session: 1, parent: 1, packed: true }, record(2, "resp_2"));
  const answer = await count({
    between: () => {
      unlinkSync(child);
      write(child.slice(0, -".zst".length), textOf(2, { session: 1, parent: 1 }, [record(2, "resp_2")]));
    },
  });
  assert.deepEqual([reasons(answer), answer.total.requests, answer.partial], [{ unreadable_file: 1 }, 1, true]);
});

test("a compressed log that was replaced after the search gives no content", NEEDS_ZSTD, async (t) => {
  const { rollout, textOf, write, box, count } = codexFixture(t);
  rollout(1, {}, record(1, "resp_1"));
  const child = rollout(2, { session: 1, parent: 1, packed: true }, record(2, "resp_2"));
  const other = pack(textOf(2, { session: 1, parent: 1 }, [record(2, "resp_3")]));
  const answer = await count({ between: () => renameSync(write(box.path("spare"), other), child) });
  assert.deepEqual([reasons(answer), answer.total.requests], [{ unreadable_file: 1 }, 1]);
});

test("with no zstd a compressed child beside a plain root gives compressed_log and at least", NEEDS_ZSTD, async (t) => {
  const { rollout, find, count } = codexFixture(t);
  rollout(1, {}, record(1, "resp_1"));
  rollout(2, { session: 1, parent: 1, packed: true }, record(2, "resp_2"));
  const answer = await count({ zstd: null });
  assert.deepEqual([reasons(answer), answer.total.requests, answer.partial], [{ compressed_log: 1 }, 1, true]);
  // The search found the file, but the count has no decoder.
  const session = await find();
  const later = await cost.countSessionCost(session, DEPS, cost.COUNT_LIMITS, null);
  assert.deepEqual([reasons(later), later.total.requests], [{ compressed_log: 1 }, 1]);
});

test("a plain log and its compressed copy count old events with no key one time", NEEDS_ZSTD, async (t) => {
  const { rollout, count } = codexFixture(t);
  // No running total, so the event has no key that a copy would share.
  const unkeyed = at("event_msg", { type: "token_count", info: { last_token_usage: use(1000) } });
  for (const meta of [{}, { packed: true }, { archived: true, packed: true }]) {
    rollout(1, { version: OLD, ...meta }, unkeyed);
    rollout(2, { version: OLD, session: 1, parent: 1, ...meta }, unkeyed);
  }
  const answer = await count();
  assert.deepEqual([answer.lead.requests, answer.subagents.requests, reasons(answer)], [1, 1, { old_log_format: null }]);
});

test("a Codex child with two files counts as one subagent", async (t) => {
  const { rollout, count } = codexFixture(t);
  rollout(1, {}, record(1, "resp_1"));
  rollout(2, { session: 1, parent: 1 }, record(2, "resp_2"));
  rollout(2, { session: 1, parent: 1, second: 9 }, record(2, "resp_3"));
  const answer = await count();
  assert.deepEqual([answer.subagents.requests, answer.subagents.count], [2, 1]);
});

test("a session whose lead log has another owner is unreadable", async (t) => {
  const { lead, cwd, box } = fixture(t);
  lead(reply("a"));
  const found = await findCostSession({
    argument: uuid(1), env: {}, cwd, homeDir: box.home, claudeRoot: null, codexRoot: null,
  }, { ...DEPS, uid: DEPS.uid + 1 });
  assert.ok(!found.ok);
  assert.deepEqual([found.error.code, found.error.compressed], ["session_unreadable", false]);
});

test("each Codex response counts once over the thread and its subagents", async (t) => {
  const { rollout, count } = codexFixture(t);
  rollout(1, {}, turn("gpt-6.1-sol"), record(1, "resp_1", use(1000, 400)), record(1, "resp_1", use(1000, 400)),
    record(1, "resp_2"));
  rollout(2, { session: 1, parent: 1 }, turn("gpt-6-luna"), record(2, "resp_2"), record(2, "resp_3"));
  const answer = await count();
  assert.deepEqual([answer.agent, answer.lead.requests, answer.subagents.requests, answer.subagents.count, answer.total.requests],
    ["codex", 2, 1, 1, 3]);
  assert.deepEqual(answer.total.tokens, tokens(2600, 0, 0, 400, 300));
  near(answer.total.usd, (600 * 2 + 400 * 0.1 + 100 * 10 + 1000 * 2 + 100 * 10 + 1000 * 0.1 + 100 * 0.5) / 1e6);
  assert.deepEqual([answer.startedAt, answer.lastReplyAt, answer.reasons, answer.weighted.map((row) => row.agent)],
    [AT - MINUTE, AT, [], ["codex"]]);
});

test("a record of another thread does not count, and a record with no owner or no response ID is a bad row", async (t) => {
  const { rollout, count } = codexFixture(t);
  const orphan = record(1, "resp_2") as { payload: Row };
  const unnamed = record(1, "resp_3") as { payload: Row };
  rollout(1, {}, record(1, "resp_1"), record(7, "resp_9"),
    { ...orphan, payload: { ...orphan.payload, thread_id: undefined } },
    { ...unnamed, payload: { ...unnamed.payload, response_id: undefined } });
  const answer = await count();
  assert.deepEqual([answer.total.requests, reasons(answer)], [1, { bad_rows: 2 }]);
});

test("a record with no model takes the model of the latest turn context", async (t) => {
  const { rollout, count } = codexFixture(t);
  rollout(1, {}, turn("gpt-6-luna"), record(1, "resp_1"), turn("gpt-6.1-sol"), record(1, "resp_2"), record(1, "resp_3", use(1), "gpt-6-luna"));
  const answer = await count();
  assert.deepEqual(answer.models.map((model) => [model.model, model.requests]), [["gpt-6.1-sol", 1], ["gpt-6-luna", 2]]);
});

test("with no compact, the records and the old events give equal tokens", async (t) => {
  const { rollout, count } = codexFixture(t);
  const uses = [use(1000, 400, 50), use(3000, 1000, 70)];
  rollout(1, {}, turn("gpt-6.1-sol"), ...uses.map((usage, index) => record(1, `resp_${index}`, usage)));
  rollout(2, { version: OLD }, turn("gpt-6.1-sol"), ...uses.map((usage, index) => event(usage, 1000 * (index + 1))));
  const records = await count();
  const events = await count({ argument: uuid(2) });
  assert.deepEqual([events.total, events.models], [records.total, records.models]);
  assert.deepEqual([reasons(records), reasons(events)], [{}, { old_log_format: null }]);
});

test("a thread from an older version that went on counts both parts once, in both row orders", async (t) => {
  const { rollout, count } = codexFixture(t);
  const first = use(1000);
  const shared = use(2000);
  const last = use(3000);
  // The request of both forms: its event can come before its record or after it.
  const orders = [
    [event(shared, 3000), record(1, "resp_s", shared)],
    [record(1, "resp_s", shared), event(shared, 3000)],
  ];
  for (const version of [OLD, "0.153.0-alpha.2", null]) {
    for (const [index, order] of orders.entries()) {
      rollout(1, { version }, turn("gpt-6.1-sol"), event(first, 1000), ...order, record(1, "resp_l", last), event(last, 6000));
      const answer = await count();
      assert.deepEqual([answer.total.requests, answer.total.tokens.input, reasons(answer)],
        [3, 6000, { old_log_format: null }], `${version} order ${index}`);
    }
  }
});

test("a file from 0.153.0 or later never counts a token_count event", async (t) => {
  const { rollout, count } = codexFixture(t);
  for (const version of ["0.153.0", "0.160.0", "1.0.0"]) {
    rollout(1, { version }, event(use(500), 500), record(1, "resp_1"), event(use(700), 1200));
    const answer = await count();
    assert.deepEqual([answer.total.requests, answer.total.tokens.input, answer.reasons], [1, 1000, []], version);
  }
});

test("in the old part of a file, a record does not count a second time through its estimate event", async (t) => {
  const { rollout, count } = codexFixture(t);
  // The first record ends the old part, so this pair counts the record only.
  rollout(1, { version: OLD }, event(use(500), 500), record(1, "resp_1"), estimate());
  assert.deepEqual([(await count()).total.requests, (await count()).total.tokens.input], [2, 1500]);
  // A copied record of another thread is not a request of this file, also before an estimate.
  rollout(1, { version: OLD }, event(use(500), 500), record(7, "resp_9", use(4000)), estimate(), record(1, "resp_1"));
  assert.deepEqual([(await count()).total.requests, (await count()).total.tokens.input], [2, 1500]);
});

test("copied token_count rows in a newer child do not count", async (t) => {
  const { rollout, count } = codexFixture(t);
  rollout(1, {}, record(1, "resp_1"));
  rollout(2, { session: 1, parent: 1 }, event(use(500), 500), record(2, "resp_2"), event(use(600), 1100));
  rollout(3, { session: 1, parent: 1 }, event(use(500), 500), event(use(600), 1100));
  const answer = await count();
  assert.deepEqual([answer.total.requests, answer.total.tokens.input, answer.reasons], [2, 2000, []]);
});

test("an old event that stands in the thread and in its child counts once", async (t) => {
  const { rollout, count } = codexFixture(t);
  const [first, second] = [event(use(500), 500), event(use(600), 1100)];
  rollout(1, { version: OLD }, turn("gpt-6.1-sol"), first, second, record(1, "resp_2", use(600)));
  rollout(2, { version: OLD, session: 1, parent: 1 }, turn("gpt-6.1-sol"), first, second, event(use(700), 1800));
  const answer = await count();
  assert.deepEqual([answer.lead.requests, answer.subagents.requests, answer.total.tokens.input], [2, 1, 1800]);
  assert.deepEqual(reasons(answer), { old_log_format: null });
});

test("old events of a fork, of a child alone and of a child with no parent file can include another session", async (t) => {
  const { rollout, count } = codexFixture(t);
  const rows = [event(use(500), 500)];
  rollout(1, { version: OLD, forkedFrom: 9 }, ...rows);
  rollout(2, { version: OLD, session: 3, parent: 3 }, ...rows);
  rollout(3, {}, record(3, "resp_1"));
  rollout(4, { version: OLD, parent: 8 }, ...rows);
  for (const n of [1, 2, 4]) {
    const answer = await count({ argument: uuid(n) });
    assert.deepEqual([reasons(answer), answer.canBeTooHigh, answer.partial],
      [{ old_log_format: null, other_session_rows: null }, true, true], `thread ${n}`);
  }
  // With the parent in the answer, a copied event has its key there, so it cannot count twice.
  assert.deepEqual(reasons(await count({ argument: uuid(3) })), { old_log_format: null });
});

test("codex-auto-review shows its tokens with a null cost", async (t) => {
  const { rollout, count } = codexFixture(t);
  rollout(1, {}, turn("gpt-6.1-sol"), record(1, "resp_1"), turn("codex-auto-review"), record(1, "resp_2"));
  const answer = await count();
  assert.deepEqual([answer.total.requests, answer.total.unpriced, reasons(answer), answer.partial], [2, 1, { unknown_price: 1 }, true]);
  assert.deepEqual(answer.models.at(-1), { model: "codex-auto-review", requests: 1, tokens: tokens(1000, 0, 0, 0, 100), usd: null, unpriced: 1 });
});

test("the Priority tier gives extra_price, and the Flex tier gives lower_price only", async (t) => {
  const { rollout, count } = codexFixture(t);
  rollout(1, {}, record(1, "resp_1"), settings("priority"), record(1, "resp_2"), record(1, "resp_3"),
    settings(null), record(1, "resp_4"));
  const fast = await count();
  assert.deepEqual([reasons(fast), fast.partial, fast.canBeTooHigh], [{ extra_price: 2 }, true, false]);
  rollout(1, {}, settings("flex"), record(1, "resp_1"));
  const flex = await count();
  assert.deepEqual([reasons(flex), flex.partial, flex.canBeTooHigh], [{ lower_price: 1 }, false, true]);
});

test("a long Codex request changes the dollars but not the share units", async (t) => {
  const { rollout, count } = codexFixture(t);
  const answerFor = async (input: number) => {
    rollout(1, {}, turn("gpt-6.1-sol"), record(1, "resp_1", use(input, 0, 1000)));
    return count();
  };
  const [short, long] = [await answerFor(272_000), await answerFor(272_001)];
  near(short.total.usd, (272_000 * 2 + 1000 * 10) / 1e6);
  near(long.total.usd, (272_001 * 4 + 1000 * 15) / 1e6);
  assert.deepEqual([short.weighted[0]?.units, long.weighted[0]?.units], [272_000 + 5000, 272_001 + 5000]);
});

test("a bad old event is a bad row, but only in the part that counts", async (t) => {
  const { rollout, count } = codexFixture(t);
  const bad = event({ input_tokens: -1, output_tokens: 1 }, 10);
  rollout(1, { version: OLD }, event(use(500), 500), bad, record(1, "resp_1"), bad);
  assert.deepEqual(reasons(await count()), { old_log_format: null, bad_rows: 1 });
  rollout(1, {}, bad, record(1, "resp_1"), bad);
  assert.deepEqual(reasons(await count()), {});
});

test("Codex rows with no use give no sign", async (t) => {
  const { rollout, count } = codexFixture(t);
  const limits = at("event_msg", { type: "token_count", info: null, rate_limits: { primary: { used_percent: 500 } } });
  const rows = [limits, at("response_item", { type: "message" }), at("compacted", { latest_token_usage_record: {} }), estimate(), settings("default")];
  for (const version of [OLD, "0.160.0"]) {
    rollout(1, { version }, ...rows);
    const answer = await count();
    assert.deepEqual([answer.total.requests, answer.total.usd, answer.reasons, answer.partial], [0, 0, [], false], version);
  }
});
