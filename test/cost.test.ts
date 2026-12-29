import "./isolate.ts";

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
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
}

function fixture(t: TestContext) {
  const box = makeSandbox(t);
  const cwd = box.path("work", "app");
  mkdirSync(cwd, { recursive: true });
  const claudeRoot = join(box.home, ".claude", "projects");
  const codexRoot = join(box.home, ".codex", "sessions");
  const write = (path: string, text: string): string => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  };
  const sessionFolder = join(claudeRoot, folderKey(cwd), uuid(1));
  const head = { type: "user", cwd, timestamp: iso(AT - MINUTE) };
  const find = (options: Options = {}) => {
    const found = findCostSession({
      argument: options.argument ?? uuid(1), env: {}, cwd, homeDir: box.home, claudeRoot: null, codexRoot: null,
    }, DEPS, { ...SEARCH_LIMITS, ...options.search });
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
      const session = find(options);
      options.between?.();
      return cost.countSessionCost(session, options.deps ?? DEPS, { ...cost.COUNT_LIMITS, ...options.limits });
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
  const cases: readonly Options[] = [
    { limits: { bytes: 400 } },
    { limits: { replies: 3 } },
    { limits: { ms: 5 }, deps: { ...DEPS, nowMs: () => (now += 2) } },
  ];
  for (const options of cases) {
    const answer = await count(options);
    assert.deepEqual([reasons(answer), answer.partial], [{ read_limit: null }, true], JSON.stringify(options.limits));
    assert.ok(answer.total.requests < 4);
  }
  assert.equal((await count()).total.requests, 4);
});
