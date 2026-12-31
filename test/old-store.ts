// A data folder that the released 0.19.0 wrote from made-up records, and the commands
// that run on it. The fixture holds the files of one collect (`store`), and the files
// that a second collect left when it stopped in the middle of its commit (`interrupted`).

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type { TestContext } from "node:test";
import { type CliIo, runCli } from "../src/cli.ts";
import { DEFAULT_BUDGET } from "../src/collect.ts";
import { asRow } from "../src/core.ts";
import { type FsDeps, defaultDeps } from "../src/fsafe.ts";
import { makeSandbox } from "./helpers.ts";

export const NOW = Date.parse("2026-11-03T12:00:00Z");
export const DEPS: FsDeps = { ...defaultDeps(), nowMs: () => NOW };

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "store-0.19.0.json"), "utf8")) as {
  readonly store: Readonly<Record<string, string>>;
  readonly interrupted: Readonly<Record<string, string>>;
};

function row(value: unknown): Readonly<Record<string, unknown>> {
  const found = asRow(value);
  assert.ok(found, "expected an object");
  return found;
}

// The object at a path of keys.
export function at(value: unknown, ...keys: readonly string[]): Readonly<Record<string, unknown>> {
  return keys.reduce((found: Readonly<Record<string, unknown>>, key) => row(found[key]), row(value));
}

export function list(value: unknown): readonly Readonly<Record<string, unknown>>[] {
  assert.ok(Array.isArray(value), "expected a list");
  return value.map(row);
}

export const idsOf = (value: unknown): unknown[] => list(value).map(({ id }) => id);

const stamp = (time: string) => ({ v: 1, ts: time, day: time.slice(0, 10) });
// Records like those that made the fixture.
const CURSOR_RECORD = {
  ...stamp("2026-10-30T08:00:00.000Z"), runId: "cursor-new", model: "cursor-test", inputTokens: 100, outputTokens: 20,
  cacheReadTokens: 5, cacheWriteTokens: 3, source: "result", outcome: "end_turn",
};
const DEVIN_RECORD = {
  ...stamp("2026-11-03T08:00:00.000Z"), runId: "devin-new", model: "swe-test", inputTokens: 11, outputTokens: 7,
  source: "acp", countScope: "prompt", outcome: "end_turn",
};

export const reply = (id: string, model: string, patch: Readonly<Record<string, unknown>> = {}) => ({
  type: "assistant", timestamp: "2026-11-02T09:00:00.000Z", cwd: "/work/sample",
  message: { id, model, usage: { input_tokens: 10, output_tokens: 5 } }, ...patch,
});
// The log that the fixture counted: a Claude reply, a proxy reply, and one reply of each old route.
export const OLD_LOG = [
  reply("msg_a1", "claude-test-1", { requestId: "req_1" }),
  reply("msg_0a1b2c", "proxy-test"),
  reply("msg_cursor_0a1", "cursor-test"),
  reply("msg_devin_0a1", "swe-test"),
];

export interface Run {
  readonly code: number;
  readonly text: string;
  readonly data: Readonly<Record<string, unknown>>;
}

// A data folder of the fixture, or an empty one for a new user.
export function oldStore(t: TestContext, { empty = false } = {}) {
  const sb = makeSandbox(t);
  const claude = sb.path("claude");
  const codex = sb.path("codex");
  const bin = sb.path("bin");
  for (const folder of [sb.dataDir, claude, codex, bin]) mkdirSync(folder, { mode: 0o700 });
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, text, { mode: 0o600 });
    chmodSync(path, 0o600);
    utimesSync(path, NOW / 1000, NOW / 1000);
  };
  const data = (name: string) => join(sb.dataDir, name);
  const write = (files: Readonly<Record<string, string>>) => {
    for (const [name, text] of Object.entries(files)) put(data(name), text);
  };
  if (!empty) write(FIXTURE.store);
  // No command of these tests may start a program of a provider.
  put(data("config.json"), JSON.stringify({ app_server: "off", grok_limits: "off" }));

  const io = (stdin: string | undefined, out: string[]): CliIo => ({
    stdin: Readable.from(stdin === undefined ? [] : [Buffer.from(stdin, "utf8")]),
    stdout: { write: (text) => out.push(text) },
    stderr: { write: () => true },
    env: { ...sb.env, PATH: bin },
    platform: "linux",
    homeDir: sb.home,
    deps: DEPS,
    zone: { offsetMs: () => 0 },
    budget: DEFAULT_BUDGET,
    locale: "en-GB",
  });

  async function run(args: readonly string[], stdin?: string): Promise<Run> {
    const out: string[] = [];
    const code = await runCli(args, io(stdin, out));
    const text = out.join("");
    const parsed: unknown = text.startsWith("{") ? JSON.parse(text) : {};
    return { code, text, data: asRow(asRow(parsed)?.["data"]) ?? {} };
  }

  async function ok(args: readonly string[], stdin?: string): Promise<Run> {
    const done = await run(args, stdin);
    assert.equal(done.code, 0, `${args.join(" ")}: ${done.text}`);
    return done;
  }

  return {
    ...sb, data, put, run, ok,
    collect: () => ok(["collect", "--claude-root", claude, "--codex-root", codex]),
    json: (name: string): unknown => JSON.parse(readFileSync(data(name), "utf8")),
    text: (name: string) => readFileSync(data(name), "utf8"),
    interrupt: () => write(FIXTURE.interrupted),
    claudeLog: (rows: readonly unknown[]) => put(join(claude, "-work-sample", "session-a.jsonl"),
      rows.map((item) => `${JSON.stringify(item)}\n`).join("")),
    // The folders that the released build read, with one new record each.
    subswitchLogs: () => {
      const cache = sb.env["XDG_CACHE_HOME"]!;
      put(join(cache, "subswitch", "cursor-usage", "1234", "cursor-usage.jsonl"), `${JSON.stringify(CURSOR_RECORD)}\n`);
      put(join(cache, "subswitch", "devin-usage", "1234", "devin-usage.jsonl"), `${JSON.stringify(DEVIN_RECORD)}\n`);
    },
  };
}
