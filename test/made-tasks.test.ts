import "./isolate.ts";

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  MADE_NEW_PER_PASS, MADE_RECORDS_MAX, MADE_TASKS_MAX_BYTES, STORE_VERSION, TASK_FREEZE_DELAY_MS, isLabel,
} from "../src/core.ts";
import { DEFAULT_BUDGET, collect } from "../src/collect.ts";
import { defaultDeps, lstatEntry } from "../src/fsafe.ts";
import {
  MADE_TASKS_FILE, type MadeRecord, captureMadeTasks, loadMadeRecords, madeTasksText, madeWindows,
} from "../src/made-tasks.ts";
import { fileKeyOf, horizonStartMs, slotOf } from "../src/store.ts";
import { attribute, freezeDue, windowId } from "../src/tasks.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const G = TASK_FREEZE_DELAY_MS;
const NOW = Date.parse("2026-11-05T12:00:00Z");
const START = NOW - 4 * G;
const KEY = fileKeyOf("fixture-session");
const FOLDER_KEY = "-fixture-home-project";
const FOLDER = fileKeyOf(FOLDER_KEY);
const FOLDERS = new Map([[FOLDER, FOLDER_KEY]]);

function record(over: Partial<MadeRecord> = {}): MadeRecord {
  return { key: KEY, folder: FOLDER, start: START, last: START, repo: null, frozen: false, ...over };
}

function feed(times: readonly number[], records: readonly MadeRecord[] = []) {
  const cap = captureMadeTasks(records, NOW);
  for (const at of times) cap.capture({ key: KEY, folderKey: FOLDER_KEY, at });
  return cap.finish();
}

test("a gap of two hours gives two spans with no shared token slot", () => {
  const second = START + 2 * G + 1;
  const { records } = feed([START, START + 1, second]);
  const { entries } = madeWindows(records, FOLDERS, NOW);
  const windows = entries.map(({ window }) => window);
  assert.deepEqual(windows.map(({ start, end }) => [start, end]), [[START, START + 2], [second, second + 1]]);
  const rows = [START, second].map((at) => ({
    slot: slotOf(at), provider: "claude" as const, folderKey: FOLDER_KEY, model: "fixture",
    tokens: { input: 10, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 },
  }));
  assert.deepEqual(attribute(windows, rows).map(({ totals, shared }) => [totals.claude.input, shared]), [[10, false], [10, false]]);
});

test("rows within the quiet gap merge in time order even when a bridge arrives last", () => {
  const { records } = feed([START + 2 * G, START, START + G]);
  assert.deepEqual(records, [record({ last: START + 2 * G })]);
});

test("a saved start stays fixed and its last time does not move back", () => {
  const initial = [record({ last: START + 10 })];
  const { records } = feed([START - 1, START + 5, START + 20, START + 15], initial);
  assert.deepEqual(records, [record({ last: START + 20 })]);
  assert.equal(initial[0]?.last, START + 10);
});

test("with no repo lookup a new span does not reuse the saved repo when the cwd is absent", () => {
  const saved = record({ repo: "fixture-repo" });
  const second = START + 2 * G;
  const { records } = feed([second], [saved]);
  assert.deepEqual(records, [saved, record({ start: second, last: second })]);
});

test("the span stays in its first folder and no row without a folder opens a span", () => {
  const cap = captureMadeTasks([], NOW);
  cap.capture({ key: KEY, folderKey: "", at: START });
  cap.capture({ key: KEY, folderKey: FOLDER_KEY, at: START });
  cap.capture({ key: KEY, folderKey: "-other", at: START + 2 * G });
  assert.deepEqual(cap.finish().records, [record()]);
});

test("same-repo spans at the same slot edge keep distinct labels and their real start", () => {
  const repo = "fixture-repo";
  const first = record({ repo });
  const second = record({ key: fileKeyOf("fixture-session-2"), repo });
  const { entries, skipped } = madeWindows([first, second], FOLDERS, NOW);
  const base = `made:${repo}:${START.toString(36)}`;
  const expected = [[base, START], [`${base}:1`, START]];
  assert.deepEqual(entries.map(({ window }) => [window.label, window.start]).sort(), expected);
  const frozen = freezeDue({ windows: entries.map(({ window }) => window), rows: [], history: [], nowMs: NOW });
  assert.deepEqual(frozen.map(({ label, start }) => [label, start]).sort(), expected);
  assert.equal(skipped, 0);
});

test("a label holds only the prefix, the cut repo value and the base-36 start", () => {
  const longRepo = "a".repeat(64);
  const base = `made:${START.toString(36)}`;
  const withRepo = madeWindows([record({ repo: longRepo })], FOLDERS, NOW).entries[0]?.window.label;
  const noRepo = madeWindows([record()], FOLDERS, NOW).entries[0]?.window.label;
  assert.deepEqual([withRepo, noRepo], [`made:${longRepo.slice(0, 40)}:${START.toString(36)}`, base]);
  assert.ok(isLabel(withRepo) && isLabel(noRepo));
});

test("history reserves labels and a span with no free label after eight retries is counted", () => {
  const base = `made:${START.toString(36)}`;
  const history = new Set([windowId(base, START)]);
  const { entries } = madeWindows([record()], FOLDERS, NOW, history);
  assert.equal(entries[0]?.window.label, `${base}:1`);
  for (let i = 1; i <= 8; i += 1) history.add(windowId(`${base}:${i.toString(36)}`, START));
  assert.deepEqual(madeWindows([record()], FOLDERS, NOW, history), { entries: [], skipped: 1 });
});

test("an unmapped folder gives no window and the quiet hour ends a mapped window", () => {
  const recent = record({ start: NOW - G, last: NOW - G });
  assert.equal(madeWindows([recent], FOLDERS, NOW).entries[0]?.window.end, null);
  assert.equal(madeWindows([recent], FOLDERS, NOW + 1).entries[0]?.window.end, recent.last + 1);
  assert.deepEqual(madeWindows([recent], new Map(), NOW).entries, []);
});

function dataPath(t: Parameters<typeof makeSandbox>[0]): readonly [string, string] {
  const { dataDir } = makeSandbox(t);
  mkdirSync(dataDir, { mode: 0o700 });
  return [dataDir, join(dataDir, MADE_TASKS_FILE)];
}

test("a file at the record cap fits the byte cap and reads back whole", (t) => {
  const [dataDir, path] = dataPath(t);
  const at = Number.MAX_SAFE_INTEGER - 1;
  const records = Array.from({ length: MADE_RECORDS_MAX }, (_, i) => record({
    key: fileKeyOf(`fixture-session-${i}`), repo: "a".repeat(64), start: at, last: at,
  }));
  const text = madeTasksText(records, at);
  assert.ok(Buffer.byteLength(text, "utf8") <= MADE_TASKS_MAX_BYTES);
  writeFileSync(path, text, { mode: 0o600 });
  assert.deepEqual(loadMadeRecords(dataDir), { state: "ready", records, heldFrom: at });
});

test("normal horizon expiry does not count as a loss", () => {
  const last = horizonStartMs(NOW) - 1;
  assert.deepEqual(captureMadeTasks([record({ start: last, last })], NOW).finish(), {
    records: [], added: 0, skipped: 0,
  });
});

test("expiry and the total cap drop the oldest frozen spans before the oldest closed spans", () => {
  const horizon = horizonStartMs(NOW);
  const expired = record({ key: fileKeyOf("expired"), start: horizon - 1, last: horizon - 1 });
  const frozen = record({ key: fileKeyOf("frozen"), start: START + G, last: START + G, frozen: true });
  const past = record({ key: fileKeyOf("old-closed"), start: horizon, last: horizon });
  const newer = record({ key: fileKeyOf("new-closed") });
  const open = Array.from({ length: MADE_RECORDS_MAX - 4 }, (_, i) => record({
    key: fileKeyOf(`fixture-session-${i}`), start: NOW, last: NOW,
  }));
  const cap = captureMadeTasks([expired, frozen, past, newer, ...open], NOW);
  for (let i = 0; i < 3; i += 1) cap.capture({ key: fileKeyOf(`new-${i}`), folderKey: FOLDER_KEY, at: NOW });
  const { records, added, skipped } = cap.finish();
  assert.equal(records.length, MADE_RECORDS_MAX);
  assert.equal(added, 3);
  assert.equal(skipped, 2);
  assert.deepEqual(records.filter((r) => r.last < NOW), [newer]);
});

test("new spans past the per-pass cap are skipped and counted", () => {
  const cap = captureMadeTasks([], NOW);
  for (let i = 0; i <= MADE_NEW_PER_PASS; i += 1) {
    cap.capture({ key: fileKeyOf(`fixture-session-${i}`), folderKey: FOLDER_KEY, at: NOW });
  }
  const { records, added, skipped } = cap.finish();
  assert.deepEqual([records.length, added, skipped], [MADE_NEW_PER_PASS, MADE_NEW_PER_PASS, 1]);
});

test("history reconciles two colliding spans that freeze in separate passes", () => {
  const repo = "fixture-repo";
  const first = record({ key: "f".repeat(64), repo });
  const second = record({ key: "e".repeat(64), repo, last: NOW });
  const history = new Set<string>();
  const freezeAt = (records: readonly MadeRecord[], nowMs: number) => {
    const { entries } = madeWindows(records, FOLDERS, nowMs, history);
    const windows = entries.filter(({ record: span }) => !span.frozen).map(({ window }) => window);
    const frozen = freezeDue({ windows, rows: [], history: [], nowMs });
    assert.equal(frozen.length, 1);
    for (const entry of frozen) history.add(windowId(entry.label, entry.start));
    return captureMadeTasks(records, nowMs, null, history).finish().records;
  };
  const afterFirst = freezeAt([second, first], NOW);
  assert.deepEqual(afterFirst.map(({ key, frozen }) => [key, frozen]), [[second.key, false], [first.key, true]]);
  const afterSecond = freezeAt(afterFirst, NOW + 2 * G);
  assert.ok(afterSecond.every(({ frozen }) => frozen));
});

test("a clock change cannot reopen a span that already has a history entry", () => {
  const history = new Set([windowId(`made:${START.toString(36)}`, START)]);
  const cap = captureMadeTasks([record()], START + G, null, history);
  cap.capture({ key: KEY, folderKey: FOLDER_KEY, at: START + 1 });
  const { records } = cap.finish();
  assert.deepEqual(records, [record({ frozen: true }), record({ start: START + 1, last: START + 1 })]);
});

test("a late row opens a new span without a change to the frozen span", () => {
  const frozen = record({ frozen: true });
  const late = START + 1;
  const { records } = feed([late], [frozen]);
  assert.deepEqual(records, [frozen, record({ start: late, last: late })]);
  const alreadyFrozen = new Set([windowId(`made:${START.toString(36)}`, START)]);
  const { entries } = madeWindows(records, FOLDERS, NOW, alreadyFrozen);
  assert.deepEqual(entries.map(({ record: r }) => r.frozen), [true, false]);
  assert.equal(entries[0]?.window.end, START + 1);
  assert.deepEqual(captureMadeTasks(records, NOW + 40 * 24 * G).finish().records, []);
});

test("with an unreadable history a closed span takes no row, and a readable history joins it unless it froze", () => {
  const closed = record({ last: START + 10 });
  const later = record({ start: START + 3 * G, last: START + 3 * G });
  const late = START + 20;
  const add = (records: readonly MadeRecord[], at: number, nowMs: number, heldFrom?: number) => {
    const cap = captureMadeTasks(records, nowMs, null, null, heldFrom);
    cap.capture({ key: KEY, folderKey: FOLDER_KEY, at });
    return cap.finish().records;
  };
  const held = add([closed, later], late, NOW);
  assert.deepEqual(held, [closed, record({ start: late, last: late }), later]);

  const joined = captureMadeTasks(held, NOW, null, new Set(), NOW).finish().records;
  assert.deepEqual(joined, [record({ last: late }), later]);
  const history = new Set([windowId(`made:${START.toString(36)}`, START)]);
  const split = captureMadeTasks(held, NOW, null, history, NOW).finish().records;
  assert.deepEqual(split, [{ ...closed, frozen: true }, record({ start: late, last: late }), later]);
  // Without a held pass before it, a good pass joins no saved spans.
  assert.deepEqual(captureMadeTasks(held, NOW).finish().records, held);
});

test("a span that was open at the first held pass still takes rows in later held passes", () => {
  const open = record({ start: NOW - G, last: NOW - G });
  const cap = captureMadeTasks([open], NOW + 5 * G, null, null, NOW);
  cap.capture({ key: KEY, folderKey: FOLDER_KEY, at: NOW });
  assert.deepEqual(cap.finish().records, [{ ...open, last: NOW }]);
});

test("the captured file holds only digests, times, the repo value and the frozen flag", (t) => {
  for (const historyReadable of [true, false]) {
    const sb = makeSandbox(t);
    const claude = sb.path("transcripts");
    const codex = sb.path("codex-fixture");
    const cwd = sb.path("home", "fixture-repo");
    const sessionId = "fixture-private-session";
    const gitBranch = "fixture-private-branch";
    const folderKey = cwd.replaceAll(/[^A-Za-z0-9-]/g, "-");
    const path = join(claude, folderKey, `${sessionId}.jsonl`);
    mkdirSync(join(claude, folderKey), { recursive: true });
    mkdirSync(join(cwd, ".git"), { recursive: true });
    mkdirSync(codex);
    mkdirSync(sb.dataDir, { mode: 0o700 });
    writeFileSync(path, `${JSON.stringify({
      type: "assistant", timestamp: new Date(START).toISOString(), cwd, sessionId, gitBranch, transcriptPath: path,
      requestId: "fixture-request", message: { id: "fixture-message", model: "claude-sonnet-5-5",
        usage: { input_tokens: 1, output_tokens: 1 } },
    })}\n`, { mode: 0o600 });

    const repo = { home: sb.home, fs: { lstat: lstatEntry, openSmall: () => assert.fail("unexpected repo file read") } };
    const result = collect({ dataDir: sb.dataDir, roots: { claude, codex }, budget: DEFAULT_BUDGET,
      made: { mode: "make", frozen: historyReadable ? new Set() : null, repo: historyReadable ? repo : null },
    }, { ...defaultDeps(), nowMs: () => NOW });
    assert.ok(result.ok);
    assert.equal(result.value.made?.added, 1);

    const text = readFileSync(join(sb.dataDir, MADE_TASKS_FILE), "utf8");
    const key = fileKeyOf(path);
    const folder = fileKeyOf(folderKey);
    for (const digest of [key, folder]) assert.match(digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(JSON.parse(text), {
      version: STORE_VERSION, ...(historyReadable ? {} : { heldFrom: NOW }),
      records: [{ key, folder, start: START, last: START, repo: historyReadable ? "fixture-repo" : null, frozen: false }],
    });
    for (const [field, value] of Object.entries({ sessionId, path, cwd, gitBranch })) {
      assert.ok(!text.includes(value), `${field} must not appear in the file`);
    }
  }
});

test("a reader refuses the whole file on a bad shape, newer version or cap breach", (t) => {
  const [dataDir, path] = dataPath(t);
  assert.deepEqual(loadMadeRecords(dataDir), { state: "ready", records: [] });
  const text = (records: readonly unknown[]) => JSON.stringify({ version: STORE_VERSION, records });
  const cases = [
    "{bad",
    JSON.stringify({ version: STORE_VERSION + 1, records: [] }),
    " ".repeat(MADE_TASKS_MAX_BYTES + 1),
    text(Array.from({ length: MADE_RECORDS_MAX + 1 }, (_, i) => record({ key: fileKeyOf(String(i)) }))),
    text(Array.from({ length: 65 }, (_, i) => record({ start: START + i, last: START + i }))),
    text([record(), record({ frozen: true })]),
    text([record(), record({ start: START + 1, last: START + 1, folder: fileKeyOf("other-folder") })]),
    text([record(), { ...record({ key: fileKeyOf("other") }), cwd: "/fixture/path" }]),
    text([record(), record({ key: "/fixture/session" })]),
    text([record(), record({ folder: FOLDER_KEY })]),
    text([record(), record({ last: START - 1 })]),
    ...["/fixture/path", "bad:repo", "--", ".", ".."].map((repo) => text([record({ repo })])),
    JSON.stringify({ version: STORE_VERSION, records: [], cwd: "/fixture/path" }),
    text([record(), { ...record(), frozen: 0 }]),
    ...[-1, "1", null].map((heldFrom) => JSON.stringify({ version: STORE_VERSION, heldFrom, records: [] })),
  ];
  for (const [i, body] of cases.entries()) {
    writeFileSync(path, body, { mode: 0o600 });
    assert.equal(loadMadeRecords(dataDir).state, "refused", `case ${i}`);
  }
});
