import "./isolate.ts";

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  MADE_EXTRA_FOLDERS_MAX, MADE_FOLDERS_PER_RECORD, MADE_RECORDS_MAX, MADE_TASKS_MAX_BYTES, STORE_VERSION, TASK_FREEZE_DELAY_MS, isLabel,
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
  return { key: KEY, folders: [FOLDER], start: START, last: START, repo: null, frozen: false, ...over };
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

test("a span adds folders inside and after its time range and keeps the first repo name", () => {
  const calls: string[] = [];
  const cap = captureMadeTasks([], NOW, (cwd) => { calls.push(cwd); return cwd === "/first" ? null : "repo"; });
  cap.capture({ key: KEY, folderKey: "", at: START });
  cap.capture({ key: KEY, folderKey: FOLDER_KEY, at: START, cwd: "/first" });
  cap.capture({ key: KEY, folderKey: FOLDER_KEY, at: START + 10, cwd: "/first" });
  cap.capture({ key: KEY, folderKey: "-second", at: START + 2, cwd: "/second" });
  cap.capture({ key: KEY, folderKey: "-third", at: START + G, cwd: "/third" });
  cap.capture({ key: KEY, folderKey: "-fourth", at: START + 3 * G, cwd: "/fourth" });
  const { records } = cap.finish();
  assert.deepEqual(records.map(({ start, last, repo }) => [start, last, repo]), [
    [START, START + G, "repo"], [START + 3 * G, START + 3 * G, "repo"],
  ]);
  assert.deepEqual(records.map(({ folders }) => folders), [
    [FOLDER, fileKeyOf("-second"), fileKeyOf("-third")], [fileKeyOf("-fourth")],
  ]);
  assert.deepEqual(calls, ["/first", "/second", "/fourth"]);
});

test("a row over the folder cap adds time and counts one skipped folder row", () => {
  const cap = captureMadeTasks([], NOW);
  for (let i = 0; i <= 16; i += 1) cap.capture({ key: KEY, folderKey: `-folder-${i}`, at: START + i });
  const result = cap.finish();
  assert.equal(result.records[0]?.last, START + 16);
  assert.equal(result.folderSkipped, 1);
  assert.deepEqual(result.records[0]?.folders,
    Array.from({ length: 16 }, (_, i) => fileKeyOf(`-folder-${i}`)));
});

test("a draft join keeps the order in which the folders gave a repo name", () => {
  const cap = captureMadeTasks([], NOW, (cwd) => cwd.slice(1));
  cap.capture({ key: KEY, folderKey: "-right", at: START + 2 * G, cwd: "/right" });
  cap.capture({ key: KEY, folderKey: "-left", at: START, cwd: "/left" });
  cap.capture({ key: KEY, folderKey: "-bridge", at: START + G, cwd: "/bridge" });
  assert.deepEqual(cap.finish().records, [record({ repo: "right", last: START + 2 * G,
    folders: ["-right", "-left", "-bridge"].map(fileKeyOf) })]);
});

function extraFolders(count: number): readonly MadeRecord[] {
  const records: MadeRecord[] = [];
  const extraPerRecord = MADE_FOLDERS_PER_RECORD - 1;
  for (let i = 0; i < Math.ceil(count / extraPerRecord); i += 1) {
    const length = 1 + Math.min(count - i * extraPerRecord, extraPerRecord);
    records.push(record({ key: fileKeyOf(`seed-${i}`),
      folders: Array.from({ length }, (_, j) => fileKeyOf(`seed-${i}-${j}`)) }));
  }
  return records;
}

test("a draft join can free room for a new folder at the file folder cap", () => {
  const cap = captureMadeTasks(extraFolders(MADE_EXTRA_FOLDERS_MAX - 2), NOW);
  for (const at of [START, START + 2 * G]) {
    cap.capture({ key: KEY, folderKey: FOLDER_KEY, at });
    cap.capture({ key: KEY, folderKey: "-shared", at });
  }
  cap.capture({ key: KEY, folderKey: "-bridge", at: START + G });
  cap.capture({ key: KEY, folderKey: "-over-cap", at: START + 2 * G + 1 });
  const { records, folderSkipped } = cap.finish();
  assert.deepEqual(records.filter(({ key }) => key === KEY), [record({ last: START + 2 * G + 1,
    folders: [FOLDER, fileKeyOf("-shared"), fileKeyOf("-bridge")] })]);
  assert.equal(folderSkipped, 1);
});

test("a draft join counts each row whose folder leaves the capped union", () => {
  const cap = captureMadeTasks([], NOW);
  for (let i = 0; i < MADE_FOLDERS_PER_RECORD; i += 1) {
    cap.capture({ key: KEY, folderKey: `-early-${i}`, at: START });
  }
  cap.capture({ key: KEY, folderKey: "-late", at: START + 2 * G });
  cap.capture({ key: KEY, folderKey: "-late", at: START + 2 * G + 1 });
  cap.capture({ key: KEY, folderKey: "-early-0", at: START + G });
  const { records, folderSkipped } = cap.finish();
  assert.equal(records[0]?.last, START + 2 * G + 1);
  assert.equal(records[0]?.folders.length, MADE_FOLDERS_PER_RECORD);
  assert.equal(folderSkipped, 2);
});

test("a saved join keeps the folder union and first repo within both folder caps", () => {
  const first = record({ repo: "first", folders: [FOLDER, fileKeyOf("-first")] });
  const second = record({ repo: "second", start: START + G, last: START + G,
    folders: [fileKeyOf("-second"), FOLDER] });
  const kept = captureMadeTasks([...extraFolders(MADE_EXTRA_FOLDERS_MAX - 2), first, second], NOW, null, new Set(), NOW);
  const { records } = kept.finish();
  assert.deepEqual(records.filter(({ key }) => key === KEY), [record({ repo: "first", last: second.last,
    folders: [FOLDER, fileKeyOf("-first"), fileKeyOf("-second")] })]);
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

test("the reader accepts distinct folder lists for spans of one session", (t) => {
  const [dataDir, path] = dataPath(t);
  const disk = [{ key: KEY, folders: [FOLDER], start: START, last: START, repo: null, frozen: false },
    { key: KEY, folders: [fileKeyOf("other")], start: START + G, last: START + G, repo: null, frozen: false }];
  writeFileSync(path, JSON.stringify({ version: STORE_VERSION, records: disk }), { mode: 0o600 });
  assert.deepEqual(loadMadeRecords(dataDir), { state: "ready", records: disk });
});

test("a file at the record cap fits the byte cap and reads back whole", (t) => {
  const [dataDir, path] = dataPath(t);
  const at = Number.MAX_SAFE_INTEGER - 1;
  const records = Array.from({ length: MADE_RECORDS_MAX }, (_, i) => record({
    key: fileKeyOf(`fixture-session-${i}`), repo: "a".repeat(64), start: at, last: at,
    folders: Array.from({ length: 1 + MADE_EXTRA_FOLDERS_MAX / MADE_RECORDS_MAX }, (_, j) => fileKeyOf(`folder-${i}-${j}`)),
  }));
  const text = madeTasksText(records, at);
  const bytes = Buffer.byteLength(text, "utf8");
  t.diagnostic(`${records.length} longest records and ${MADE_EXTRA_FOLDERS_MAX} extra folders: ${bytes} bytes`);
  assert.ok(bytes <= MADE_TASKS_MAX_BYTES);
  writeFileSync(path, text, { mode: 0o600 });
  assert.deepEqual(loadMadeRecords(dataDir), { state: "ready", records, heldFrom: at });
});

test("expiry counts an unfrozen span before the oldest bucket month but not a frozen span", () => {
  const last = Date.parse("2026-10-01T00:00:00Z") - 1;
  const frozen = record({ frozen: true, start: last - G, last: last - G });
  assert.deepEqual(captureMadeTasks([frozen, record({ start: last, last })], NOW).finish(), {
    records: [], added: 0, skipped: 1, folderSkipped: 0,
  });
});

test("a frozen span before the horizon stays while another span covers its slot", () => {
  const last = horizonStartMs(NOW) - 1;
  const frozen = record({ frozen: true, start: last, last });
  const pending = record({ key: fileKeyOf("pending"), start: last - 1, last, folders: [fileKeyOf("other")] });
  assert.deepEqual(captureMadeTasks([frozen, pending], NOW).finish().records, [pending, frozen]);
  assert.deepEqual(captureMadeTasks([frozen], NOW).finish().records, []);
});

test("the cap drops the oldest unneeded frozen spans before the oldest closed spans", () => {
  const before = START - 4 * G;
  const closed = record({ key: fileKeyOf("closed"), start: before, last: before });
  const laterClosed = record({ key: fileKeyOf("later-closed"), start: before + G, last: before + G });
  const frozen = [1, 0, 2].map((i) => {
    const last = START - i * G;
    return record({ key: fileKeyOf(`frozen-${i}`), start: last, last, frozen: true });
  });
  const open = Array.from({ length: MADE_RECORDS_MAX - 5 }, (_, i) => record({
    key: fileKeyOf(`fixture-session-${i}`), start: NOW, last: NOW,
  }));
  for (const [add, remaining] of [[1, [closed, laterClosed, frozen[0], frozen[1]]], [4, [laterClosed]]] as const) {
    const cap = captureMadeTasks([frozen[0]!, laterClosed, ...open, frozen[1]!, closed, frozen[2]!], NOW);
    for (let i = 0; i < add; i += 1) cap.capture({ key: fileKeyOf(`new-${i}`), folderKey: FOLDER_KEY, at: NOW });
    const { records, added, skipped } = cap.finish();
    assert.equal(records.length, MADE_RECORDS_MAX);
    assert.equal(added, add);
    assert.equal(skipped, add);
    assert.deepEqual(records.filter((r) => r.last < NOW), remaining);
  }
});

for (const [input, kept] of [[1500, 1500], [MADE_RECORDS_MAX + 3, MADE_RECORDS_MAX]] as const) {
  test(`${input} sessions keep ${kept} new spans in one pass and count the rest`, () => {
    const cap = captureMadeTasks([], NOW);
    for (let i = 0; i < input; i += 1) cap.capture({ key: fileKeyOf(`fixture-session-${i}`), folderKey: FOLDER_KEY, at: NOW });
    const { records, added, skipped } = cap.finish();
    assert.deepEqual([records.length, added, skipped], [kept, kept, input - kept]);
  });
}

test("the cap keeps a frozen span that already holds some of a closed span's cost", () => {
  const first = record({ key: fileKeyOf("frozen"), frozen: true });
  const overlapping = record({ start: START + 1, last: START + 1 });
  const old = record({ key: fileKeyOf("old-closed"), start: START - G, last: START - G });
  const open = Array.from({ length: MADE_RECORDS_MAX - 3 }, (_, i) => record({
    key: fileKeyOf(`fixture-session-${i}`), start: NOW, last: NOW,
  }));
  const { entries } = madeWindows([first], FOLDERS, NOW);
  const rows = [{ slot: slotOf(START), provider: "claude" as const, folderKey: FOLDER_KEY, model: "fixture",
    tokens: { input: 500, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 } }];
  const history = freezeDue({ windows: entries.map(({ window }) => window), rows, nowMs: NOW, history: [] });
  const cap = captureMadeTasks([first, old, overlapping, ...open], NOW);
  cap.capture({ key: fileKeyOf("new"), folderKey: FOLDER_KEY, at: NOW });
  const { records, skipped } = cap.finish();
  const kept = madeWindows(records, FOLDERS, NOW);
  const next = freezeDue({ windows: kept.entries.map(({ window }) => window), rows: [rows[0]!, rows[0]!], nowMs: NOW,
    history, attributionOnly: new Set(kept.entries.filter(({ record }) => record.frozen).map(({ window }) => window)) });
  assert.equal(skipped, 1);
  assert.deepEqual([...history, ...next].map(({ totals }) => totals.claude.input), [500, 500]);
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
  assert.deepEqual(captureMadeTasks(records, NOW + 70 * 24 * G).finish().records, []);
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
      records: [{ key, folders: [folder], start: START, last: START, repo: historyReadable ? "fixture-repo" : null, frozen: false }],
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
    text([{ key: KEY, folder: FOLDER, start: START, last: START, repo: null, frozen: false }]),
    text([record({ folders: [] })]),
    text([record({ folders: [FOLDER, FOLDER] })]),
    text([record({ folders: Array.from({ length: MADE_FOLDERS_PER_RECORD + 1 }, (_, i) => fileKeyOf(String(i))) })]),
    text(Array.from({ length: MADE_RECORDS_MAX }, (_, i) => record({ key: fileKeyOf(String(i)),
      folders: Array.from({ length: i === 0 ? 5 : 4 }, (_, j) => fileKeyOf(String(j))),
    }))),
    text([record(), { ...record({ key: fileKeyOf("other") }), cwd: "/fixture/path" }]),
    text([record(), record({ key: "/fixture/session" })]),
    text([record(), record({ folders: [FOLDER_KEY] })]),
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
