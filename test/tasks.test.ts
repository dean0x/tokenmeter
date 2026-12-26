import "./isolate.ts";

// Tests for the task windows, the attribution, the freeze, the week shares and
// the open-item estimates (plan 3.7, B3, B1, step 7). TP-6, TP-7 and the tasks
// part of TP-17.
//
// The clock is an injected number. Data folders and writes are inside a sandbox.
// File checks read the bytes of the store files.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { cpSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  FEATURE_NAME_MAX,
  LOCK_STALE_MS,
  MADE_RECORDS_MAX,
  MAX_FEATURES,
  MAX_TAGS,
  SLOT_MS,
  SYNC_MAX_BYTES,
  SYNC_MAX_OPEN_ITEMS,
  SYNC_MAX_WINDOWS,
  TASK_HISTORY_KEEP,
  TASK_HISTORY_MAX,
  TASK_HISTORY_TOTAL_MAX,
  TOKEN_BUCKETS,
  type Result,
  type TokenRecord,
  errorRecord,
  isFeatureName,
  isLabel,
  sanitizeFeature,
} from "../src/core.ts";
import {
  type BucketRow,
  CALIBRATION_LABEL,
  type Calibration,
  NOT_READY_LABEL,
  type PeriodName,
  type PeriodSlots,
  type SlotRange,
  analyze,
  loadBucketRows,
} from "../src/analysis.ts";
import { type SignalEstimate, estimateFromSignals } from "../src/estimator.ts";
import { acquireLock, defaultDeps, releaseLock } from "../src/fsafe.ts";
import { SEPARATE_POOL } from "../src/pool.ts";
import { flatTotals } from "../src/prices.ts";
import { buildStatus } from "../src/status.ts";
import { FILE_CAPS, type Provider, bucketKey, isCount, slotOf } from "../src/store.ts";
import {
  type Features,
  type FreezeOptions,
  type OpenItem,
  SHARE_NOT_READY_LABEL,
  TASK_ARCHIVE_FILE,
  TASK_HISTORY_FILE,
  TASK_WINDOWS_FILE,
  type Tags,
  type TaskEntry,
  type TaskWindow,
  attribute,
  collisionWarning,
  freezeDue,
  freezeTasks,
  loadTaskHistory,
  loadTaskWindows,
  parseEstimateInput,
  parseSyncInput,
  planHistory,
  sync,
  taskShares,
} from "../src/tasks.ts";
import { installSuiteGuard, makeSandbox, refusedHistories } from "./helpers.ts";

installSuiteGuard();

const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-05T12:00:00Z");
const T8 = Date.parse("2026-11-05T08:00:00Z");
const ZERO: TokenRecord = { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 };

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function must<T, E>(result: Result<T, E>): T {
  assert.ok(result.ok, "the result is an error");
  return result.value;
}

function code<T, E extends { readonly code: string }>(result: Result<T, E>): string | null {
  return result.ok ? null : result.error.code;
}

// ---------------------------------------------------------------------------
// Sync input
// ---------------------------------------------------------------------------

function win(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    label: "B-1",
    start: iso(T8),
    end: iso(T8 + HOUR),
    match: { folders: ["/work/proj"] },
    tags: { type: "feature" },
    ...over,
  };
}

function input(windows: unknown[], open: unknown[] = []): string {
  return JSON.stringify({ windows, open });
}

test("a valid sync input is parsed: folder keys, times in milliseconds, tags and open items", () => {
  const parsed = must(
    parseSyncInput(
      input([win(), win({ label: "B-2", end: undefined })], [{ key: "B-9", tags: { type: "bug", area: "ui" } }]),
      NOW,
    ),
  );
  assert.equal(parsed.windows.length, 2);
  assert.deepEqual(parsed.windows[0], {
    label: "B-1",
    start: T8,
    end: T8 + HOUR,
    folderKeys: ["-work-proj"],
    tags: { type: "feature" },
    features: {},
  });
  assert.equal(parsed.windows[1]?.end, null);
  assert.deepEqual(parsed.open, [openItem("B-9", { type: "bug", area: "ui" })]);
  assert.deepEqual(parsed.refused, { windows: 0, open: 0, features: 0 });
});

test("TP-17: a label, key, tag key or tag value with other characters is refused and counted, the rest is kept", () => {
  const bad = ["has space", "a/b", "é", "x;y", "a".repeat(65), "", "new\nline", "`tick`", "a\u0000b", "{{x}}"];
  for (const text of bad) {
    const parsed = must(
      parseSyncInput(
        input(
          [
            win({ label: text }),
            win({ label: "B-2", tags: { [text]: "v" } }),
            win({ label: "B-3", tags: { type: text } }),
            win({ label: "B-4" }),
          ],
          [
            { key: text, tags: {} },
            { key: "B-5", tags: { type: text } },
            { key: "B-6", tags: { [text]: "v" } },
            { key: "B-7", tags: { type: "bug" } },
          ],
        ),
        NOW,
      ),
    );
    assert.deepEqual(
      parsed.windows.map((w) => w.label),
      ["B-4"],
      JSON.stringify(text),
    );
    assert.deepEqual(
      parsed.open.map((o) => o.key),
      ["B-7"],
      JSON.stringify(text),
    );
    assert.deepEqual(parsed.refused, { windows: 3, open: 3, features: 0 }, JSON.stringify(text));
    if (text !== "") assert.ok(!JSON.stringify(parsed).includes(text), "refused text appears in the result");
  }
});

test("a label made of the allowed characters at the length limit is accepted", () => {
  const label = "A.b_c:d-".repeat(8);
  assert.equal(label.length, 64);
  const parsed = must(parseSyncInput(input([win({ label })]), NOW));
  assert.equal(parsed.windows[0]?.label, label);
});

test("at most 8 tags: 8 pass, 9 refuse the entry", () => {
  const tags = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, "v"]));
  assert.equal(MAX_TAGS, 8);
  const parsed = must(parseSyncInput(input([win({ tags: tags(8) }), win({ label: "B-2", tags: tags(9) })]), NOW));
  assert.deepEqual(parsed.windows.map((w) => w.label), ["B-1"]);
  assert.equal(parsed.refused.windows, 1);
});

test("a tag key named __proto__ is kept as data and does not change any prototype", () => {
  const text = `{"windows":[{"label":"B-1","start":"${iso(T8)}","match":{"folders":["/w"]},"tags":{"__proto__":"x","type":"bug"}}],"open":[]}`;
  const parsed = must(parseSyncInput(text, NOW));
  const tags = parsed.windows[0]?.tags;
  assert.ok(tags !== undefined);
  assert.equal(Object.getPrototypeOf(tags), Object.prototype);
  assert.equal(Object.hasOwn(tags, "__proto__"), true);
  assert.equal(({} as Record<string, unknown>)["x"], undefined);
});

test("folders must be absolute; they become keys and no path stays in the result", () => {
  const parsed = must(
    parseSyncInput(
      input([
        win({ label: "B-1", match: { folders: ["/work/proj", "/work/proj/", "/a/x/../b"] } }),
        win({ label: "B-2", match: { folders: ["work/proj"] } }),
        win({ label: "B-3", match: { folders: [] } }),
        win({ label: "B-4", match: { folders: ["/"] } }),
        win({ label: "B-5", match: { folders: [42] } }),
        win({ label: "B-6", match: {} }),
        win({ label: "B-7", match: { folders: ["/x".repeat(2100)] } }),
        win({ label: "B-8", match: { folders: Array.from({ length: 17 }, (_, i) => `/f${i}`) } }),
      ]),
      NOW,
    ),
  );
  assert.deepEqual(parsed.windows.map((w) => w.label), ["B-1"]);
  assert.deepEqual(parsed.windows[0]?.folderKeys, ["-work-proj", "-a-b"]);
  assert.equal(parsed.refused.windows, 7);
  assert.ok(!JSON.stringify(parsed).includes("/work"), "a path stays in the result");
});

test("times: an invalid, future or reversed time refuses the window; no end means open", () => {
  const parsed = must(
    parseSyncInput(
      input([
        win({ label: "B-1", start: "yesterday" }),
        win({ label: "B-2", start: iso(NOW + 5 * 60_000) }),
        win({ label: "B-3", end: iso(T8) }),
        win({ label: "B-4", end: iso(T8 - HOUR) }),
        win({ label: "B-5", start: 1_700_000_000_000 }),
        win({ label: "B-6", end: null }),
        win({ label: "B-7", end: "nope" }),
      ]),
      NOW,
    ),
  );
  assert.deepEqual(parsed.windows.map((w) => w.label), ["B-6"]);
  assert.equal(parsed.windows[0]?.end, null);
  assert.equal(parsed.refused.windows, 6);
});

test("a repeated window (same label and start) or open key is refused; a reopened item with a new start is kept", () => {
  const parsed = must(
    parseSyncInput(
      input(
        [win(), win({ end: iso(T8 + 2 * HOUR) }), win({ start: iso(T8 + 3 * HOUR), end: undefined })],
        [
          { key: "B-9", tags: {} },
          { key: "B-9", tags: { type: "bug" } },
        ],
      ),
      NOW,
    ),
  );
  assert.equal(parsed.windows.length, 2);
  assert.deepEqual(parsed.refused, { windows: 1, open: 1, features: 0 });
  assert.deepEqual(parsed.open, [openItem("B-9")]);
});

test("a bad envelope gives usage_error with the fixed hint and no input text", () => {
  const marker = "canary-7f3a";
  const cases: string[] = [
    "{not json",
    "[]",
    "null",
    `"${marker}"`,
    JSON.stringify({ windows: marker, open: [] }),
    JSON.stringify({ windows: [], open: { marker } }),
    " ".repeat(SYNC_MAX_BYTES + 1),
    input(Array.from({ length: SYNC_MAX_WINDOWS + 1 }, (_, i) => win({ label: `B-${i}` }))),
    input([], Array.from({ length: SYNC_MAX_OPEN_ITEMS + 1 }, (_, i) => ({ key: `B-${i}`, tags: {} }))),
  ];
  for (const text of cases) {
    const result = parseSyncInput(text, NOW);
    assert.equal(JSON.stringify(result), JSON.stringify({ ok: false, error: errorRecord("usage_error") }));
    assert.ok(!JSON.stringify(result).includes(marker));
  }
});

test("the count limits are inclusive: 500 windows and 500 open items pass", () => {
  const parsed = must(
    parseSyncInput(
      input(
        Array.from({ length: SYNC_MAX_WINDOWS }, (_, i) => win({ label: `B-${i}` })),
        Array.from({ length: SYNC_MAX_OPEN_ITEMS }, (_, i) => ({ key: `B-${i}`, tags: {} })),
      ),
      NOW,
    ),
  );
  assert.equal(parsed.windows.length, SYNC_MAX_WINDOWS);
  assert.equal(parsed.open.length, SYNC_MAX_OPEN_ITEMS);
});

// ---------------------------------------------------------------------------
// Features: numbers on a window and on an open item
// ---------------------------------------------------------------------------

// A sync body as text, so that a number such as 1e400 is written as a sender
// would write it. The same features text goes on the window and on the item.
function featureBody(featuresText: string): string {
  const features = `"features":${featuresText}`;
  return (
    `{"windows":[{"label":"B-1","start":"${iso(T8)}","end":"${iso(T8 + HOUR)}","match":{"folders":["/work/proj"]},"tags":{},${features}}],` +
    `"open":[{"key":"B-9","tags":{},${features}}]}`
  );
}

test("TP-1: accepted features are kept on the window and the open item, rounded to six decimal places", () => {
  const sixteen = "abcdefghijklmnop";
  const parsed = must(
    parseSyncInput(
      featureBody(`{"issue_bytes":1234,"churn":0.1234567,"files":0,"commits":1000000000000,"${sixteen}":7,"x":2.5}`),
      NOW,
    ),
  );
  const expected = { issue_bytes: 1234, churn: 0.123457, files: 0, commits: 1e12, [sixteen]: 7, x: 2.5 };
  assert.deepEqual(parsed.windows[0]?.features, expected);
  assert.deepEqual(parsed.open[0]?.features, expected);
  assert.deepEqual(parsed.refused, { windows: 0, open: 0, features: 0 });
});

// `count` valid features, f01, f02, and so on, with the values 1, 2, and so on.
function numbered(count: number): Record<string, number> {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${String(i + 1).padStart(2, "0")}`, i + 1]));
}

test("exactly sixteen features are all kept on the window and the open item, and none is refused", () => {
  const parsed = must(parseSyncInput(featureBody(JSON.stringify(numbered(16))), NOW));
  assert.deepEqual(parsed.windows[0]?.features, numbered(16));
  assert.deepEqual(parsed.open[0]?.features, numbered(16));
  assert.deepEqual(parsed.refused, { windows: 0, open: 0, features: 0 });
});

test("TP-1: a window with no features, or an empty features object, reads as empty", () => {
  for (const text of [undefined, "{}"]) {
    const body = text === undefined ? input([win()], [{ key: "B-9", tags: {} }]) : featureBody(text);
    const parsed = must(parseSyncInput(body, NOW));
    assert.deepEqual(parsed.windows[0]?.features, {});
    assert.deepEqual(parsed.open[0]?.features, {});
    assert.deepEqual(parsed.refused, { windows: 0, open: 0, features: 0 });
  }
});

const BAD_FEATURES: ReadonlyArray<readonly [string, string, Record<string, number>, number]> = [
  ["a number past the double range", '{"churn":1e400,"files":3}', { files: 3 }, 1],
  ["NaN written as text", '{"churn":"NaN","files":3}', { files: 3 }, 1],
  ["a value that is not a number", '{"churn":null,"files":true,"commits":[1],"issue_bytes":"5","plan_bytes":{}}', {}, 5],
  ["a negative number", '{"churn":-1,"files":3}', { files: 3 }, 1],
  ["a number just above 1e12", '{"churn":1000000000001,"files":1000000000000}', { files: 1e12 }, 1],
  ["a seventeenth feature", JSON.stringify(numbered(17)), numbered(16), 1],
  [
    "bad names",
    '{"Upper":1,"1abc":2,"has space":3,"x-y":4,"":5,"abcdefghijklmnopq":6,"ok_name":7}',
    { ok_name: 7 },
    6,
  ],
  ["reserved names", '{"elapsed_hours":2,"constructor":3,"__proto__":5,"type":6,"all":7,"none":8,"spent":9,"files":1}', { files: 1 }, 7],
  ["a features value that is an array", "[1,2]", {}, 1],
  ["a features value that is text", '"x"', {}, 1],
  ["a features value that is null", "null", {}, 1],
  ["a features value that is a number", "7", {}, 1],
];

test("TP-3: a bad feature is refused alone and counted; the window and the item stay with their good features", () => {
  for (const [name, text, kept, refused] of BAD_FEATURES) {
    const parsed = must(parseSyncInput(featureBody(text), NOW));
    assert.equal(parsed.windows.length, 1, name);
    assert.equal(parsed.open.length, 1, name);
    assert.deepEqual(parsed.windows[0]?.features, kept, name);
    assert.deepEqual(parsed.open[0]?.features, kept, name);
    // The window and the item each count their own refused features.
    assert.deepEqual(parsed.refused, { windows: 0, open: 0, features: 2 * refused }, name);
    const features = parsed.windows[0]?.features;
    assert.ok(features !== undefined);
    assert.equal(Object.getPrototypeOf(features), Object.prototype, `${name}: a prototype changed`);
  }
});

test("TP-57: a window and an item with the feature spent stay, and each counts one refused feature", () => {
  const parsed = must(parseSyncInput(featureBody('{"spent":5,"files":3}'), NOW));
  assert.equal(parsed.windows.length, 1);
  assert.equal(parsed.open.length, 1);
  assert.deepEqual(parsed.windows[0]?.features, { files: 3 });
  assert.deepEqual(parsed.open[0]?.features, { files: 3 });
  assert.deepEqual(parsed.refused, { windows: 0, open: 0, features: 2 });
});

test("TP-54: a window and an item with the stage tag run are kept by sync and read back with the tag", (t) => {
  const dataDir = prepare(t);
  const report = must(sync(dataDir, input([win({ tags: { stage: "run" } })], [{ key: "B-9", tags: { stage: "run" } }]), NOW));
  assert.deepEqual(report.refused, { windows: 0, open: 0, features: 0 });
  const stored = must(loadTaskWindows(dataDir));
  assert.deepEqual(stored.windows.map((w) => w.tags), [{ stage: "run" }]);
  assert.deepEqual(stored.open, [openItem("B-9", { stage: "run" })]);
});

test("TP-3: the features of a window that is refused or repeated are not counted", () => {
  const body = JSON.stringify({
    windows: [
      win({ label: "has space", features: { Bad: 1 } }),
      win({ features: { files: 1 } }),
      win({ features: { Bad: 1 } }),
    ],
    open: [
      { key: "B-9", tags: {}, features: { files: 1 } },
      { key: "B-9", tags: {}, features: { Bad: 1 } },
    ],
  });
  const parsed = must(parseSyncInput(body, NOW));
  assert.deepEqual(parsed.refused, { windows: 2, open: 1, features: 0 });
});

test("TP-3: the estimate input refuses a bad feature alone and keeps the item", () => {
  const parsed = must(
    parseEstimateInput(JSON.stringify({ items: [{ key: "B-1", tags: {}, features: { files: 4, churn: -1, elapsed_hours: 3 } }] })),
  );
  assert.deepEqual(parsed.items, [{ key: "B-1", tags: {}, features: { files: 4 } }]);
  assert.equal(parsed.refused, 0);
  assert.equal(parsed.featuresRefused, 2, "a negative value and a reserved name are two refused features");
});

test("TP-3: the estimate input does not count the features of an item that is refused or repeated", () => {
  const parsed = must(
    parseEstimateInput(
      JSON.stringify({
        items: [
          { key: "has space", tags: {}, features: { Bad: 1 } },
          { key: "B-1", tags: {}, features: { files: 1 } },
          { key: "B-1", tags: {}, features: { Bad: 1 } },
        ],
      }),
    ),
  );
  assert.equal(parsed.refused, 2);
  assert.equal(parsed.featuresRefused, 0);
});

// ---------------------------------------------------------------------------
// Sync: what is kept, and the window file
// ---------------------------------------------------------------------------

function prepare(t: Parameters<typeof makeSandbox>[0]): string {
  const sb = makeSandbox(t);
  mkdirSync(sb.dataDir, { recursive: true, mode: 0o700 });
  return sb.dataDir;
}

test("sync keeps open windows and windows that ended inside the horizon, and drops older ones", (t) => {
  const dataDir = prepare(t);
  // The horizon of 2026-11-05 starts at 2026-10-25T00:00:00Z.
  const text = input([
    win({ label: "OLD", start: "2026-10-01T08:00:00Z", end: "2026-10-01T09:00:00Z" }),
    win({ label: "EDGE", start: "2026-10-24T22:00:00Z", end: "2026-10-25T00:30:00Z" }),
    win({ label: "RECENT", start: "2026-11-02T08:00:00Z", end: "2026-11-02T09:00:00Z" }),
    win({ label: "OPEN-OLD", start: "2026-10-01T08:00:00Z", end: undefined }),
  ]);
  const report = must(sync(dataDir, text, NOW));
  assert.deepEqual(report, {
    windows: 3,
    open: 0,
    refused: { windows: 0, open: 0, features: 0 },
    expired: 1,
    collisions: { keys: 0, windows: [] },
  });
  const stored = must(loadTaskWindows(dataDir));
  assert.deepEqual(stored.windows.map((w) => w.label).sort(), ["EDGE", "OPEN-OLD", "RECENT"]);
});

test("sync writes windows.json with a version, 0600, folder keys and tags only, no path", (t) => {
  const dataDir = prepare(t);
  must(sync(dataDir, input([win()], [{ key: "B-9", tags: { type: "bug" } }]), NOW));
  const file = join(dataDir, TASK_WINDOWS_FILE);
  const text = readFileSync(file, "utf8");
  const body = JSON.parse(text) as Record<string, unknown>;
  assert.equal(body["version"], 2);
  assert.ok(!text.includes("/work"), "a path is in the file");
  assert.ok(text.includes("-work-proj"));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(
    readdirSync(dataDir).filter((n) => n.endsWith(".tmp")),
    [],
  );
  const stored = must(loadTaskWindows(dataDir));
  assert.deepEqual(stored.open, [openItem("B-9", { type: "bug" })]);
});

test("a second sync replaces the windows and the open items of the first", (t) => {
  const dataDir = prepare(t);
  must(sync(dataDir, input([win({ label: "B-1" }), win({ label: "B-2" })], [{ key: "B-8", tags: {} }]), NOW));
  must(sync(dataDir, input([win({ label: "B-2" })], [{ key: "B-9", tags: {} }]), NOW));
  const stored = must(loadTaskWindows(dataDir));
  assert.deepEqual(stored.windows.map((w) => w.label), ["B-2"]);
  assert.deepEqual(stored.open.map((o) => o.key), ["B-9"]);
});

// ---------------------------------------------------------------------------
// Folder collisions (issue 11)
// ---------------------------------------------------------------------------

function collisionsOf(windows: unknown[]): unknown {
  return must(parseSyncInput(input(windows), NOW)).collisions;
}

test("collision: two paths of two windows that give one key are counted, with the labels of both windows", () => {
  const windows = [
    win({ label: "T-2", match: { folders: ["/work/a/b"] } }),
    win({ label: "T-1", match: { folders: ["/work/a-b", "/work/other"] } }),
    win({ label: "T-3", match: { folders: ["/work/other"] } }),
  ];
  assert.deepEqual(collisionsOf(windows), { keys: 1, windows: ["T-1", "T-2"] });
});

test("collision: two paths of one window that give one key are counted", () => {
  assert.deepEqual(collisionsOf([win({ label: "T-1", match: { folders: ["/work/a-b", "/work/a/b"] } })]), {
    keys: 1,
    windows: ["T-1"],
  });
});

test("collision: each key with 2 or more paths counts once, and a label shows once", () => {
  const windows = [
    win({ label: "T-1", match: { folders: ["/work/a-b", "/work/c.d"] } }),
    win({ label: "T-1", start: iso(T8 + HOUR), end: iso(T8 + 2 * HOUR), match: { folders: ["/work/a/b"] } }),
    win({ label: "T-2", match: { folders: ["/work/c/d", "/work/c_d"] } }),
  ];
  assert.deepEqual(collisionsOf(windows), { keys: 2, windows: ["T-1", "T-2"] });
});

test("collision: none for different keys, a repeated path, or a path with and without a trailing slash or a double slash", () => {
  const windows = [
    win({ label: "T-1", match: { folders: ["/work/a", "/work/b"] } }),
    win({ label: "T-2", match: { folders: ["/work/a", "/work/a/", "/work//a"] } }),
    win({ label: "T-3", match: { folders: ["/work/a/b/.."] } }),
  ];
  assert.deepEqual(collisionsOf(windows), { keys: 0, windows: [] });
  assert.deepEqual(collisionsOf([]), { keys: 0, windows: [] });
});

test("collision: two paths with the same first 200 characters give one key and are counted", () => {
  const stem = `/work/${"x".repeat(200)}`;
  const windows = [
    win({ label: "T-1", match: { folders: [`${stem}/one`] } }),
    win({ label: "T-2", match: { folders: [`${stem}/two`] } }),
  ];
  assert.deepEqual(collisionsOf(windows), { keys: 1, windows: ["T-1", "T-2"] });
});

test("collision: a refused window takes no part in the check", () => {
  const windows = [
    win({ label: "T-1", match: { folders: ["/work/a-b"] } }),
    win({ label: "has space", match: { folders: ["/work/a/b"] } }),
  ];
  assert.deepEqual(collisionsOf(windows), { keys: 0, windows: [] });
});

test("collision: a window that ended before the horizon takes no part in the check", (t) => {
  // The horizon of 2026-11-05 starts at 2026-10-25T00:00:00Z.
  const windows = [
    win({ label: "OLD", start: "2026-10-01T08:00:00Z", end: "2026-10-01T09:00:00Z", match: { folders: ["/work/a-b"] } }),
    win({ label: "NEW", end: undefined, match: { folders: ["/work/a/b"] } }),
    win({ label: "EDGE", start: "2026-10-24T22:00:00Z", end: "2026-10-25T00:30:00Z", match: { folders: ["/work/c-d"] } }),
    win({ label: "RECENT", match: { folders: ["/work/c/d"] } }),
  ];
  assert.deepEqual(collisionsOf(windows), { keys: 1, windows: ["EDGE", "RECENT"] });
  const report = must(sync(prepare(t), input(windows), NOW));
  assert.equal(report.expired, 1);
  assert.deepEqual(report.collisions, { keys: 1, windows: ["EDGE", "RECENT"] });
});

test("collision: sync reports it, keeps both windows on the one key, and stores no path", (t) => {
  const dataDir = prepare(t);
  const text = input([
    win({ label: "T-1", match: { folders: ["/work/a-b"] } }),
    win({ label: "T-2", match: { folders: ["/work/a/b"] } }),
  ]);
  const report = must(sync(dataDir, text, NOW));
  assert.deepEqual(report.collisions, { keys: 1, windows: ["T-1", "T-2"] });
  const stored = must(loadTaskWindows(dataDir));
  assert.deepEqual(
    stored.windows.map((w) => [w.label, w.folderKeys]),
    [
      ["T-1", ["-work-a-b"]],
      ["T-2", ["-work-a-b"]],
    ],
  );
  const raw = readFileSync(join(dataDir, TASK_WINDOWS_FILE), "utf8");
  assert.ok(!raw.includes("/work"), "a path is in the file");
  assert.ok(!raw.includes("collision"), "the store shape is the same");
});

test("collision: the warning line counts the keys, names the windows, and holds no path and no key", () => {
  assert.equal(collisionWarning({ keys: 0, windows: [] }), null);
  assert.equal(
    collisionWarning({ keys: 1, windows: ["T-1", "T-2"] }),
    'tokenmeter: warning: 1 folder key comes from 2 or more different paths (windows T-1, T-2). Their rows merge. See https://github.com/dean0x/tokenmeter/blob/main/docs/estimates.md#the-folder-match\n',
  );
  assert.equal(
    collisionWarning({ keys: 2, windows: ["T-1"] }),
    'tokenmeter: warning: 2 folder keys come from 2 or more different paths (windows T-1). Their rows merge. See https://github.com/dean0x/tokenmeter/blob/main/docs/estimates.md#the-folder-match\n',
  );
});

test("a window file that is absent reads as empty", (t) => {
  const dataDir = prepare(t);
  assert.deepEqual(must(loadTaskWindows(dataDir)), { windows: [], open: [], featuresRefused: 0 });
  assert.partialDeepStrictEqual(must(loadTaskHistory(dataDir)), { ...EMPTY_FILE, recent: EMPTY_FILE, archive: EMPTY_FILE, archiveError: null });
});

test("plain sync counts reserved labels and tags and stores the other entries", (t) => {
  const dataDir = prepare(t);
  const report = must(sync(dataDir, input(
    [win(), win({ label: "made:past" }), win({ label: "tagged", tags: { made: "0" } })],
    [{ key: "keep", tags: {} }, { key: "made:open", tags: {} }, { key: "tagged", tags: { made: "yes" } }],
  ), NOW));
  assert.deepEqual(report.refused, { windows: 2, open: 2, features: 0 });
  const stored = must(loadTaskWindows(dataDir));
  assert.deepEqual(stored.windows.map(({ label }) => label), ["B-1"]);
  assert.deepEqual(stored.open.map(({ key }) => key), ["keep"]);
});

test("named sync refuses the whole input for a reserved label or tag", (t) => {
  const dataDir = prepare(t);
  const path = join(dataDir, TASK_WINDOWS_FILE);
  must(sync(dataDir, input([win()]), NOW, undefined, "feed"));
  const before = readFileSync(path, "utf8");
  const replacement = win({ label: "replacement" });
  const cases = [
    input([replacement, win({ label: "made:past" })]),
    input([replacement, win({ tags: { made: "1" } })]),
    input([replacement], [{ key: "made:open", tags: {} }]),
    input([replacement], [{ key: "tagged", tags: { made: "1" } }]),
  ];
  for (const text of cases) {
    assert.equal(code(sync(dataDir, text, NOW, undefined, "feed")), "usage_error");
    assert.equal(readFileSync(path, "utf8"), before);
  }
});

test("estimate counts reserved item keys and tags and keeps the other items", () => {
  const parsed = must(parseEstimateInput(JSON.stringify({ items: [
    { key: "keep", tags: {} },
    { key: "made:open", tags: {} },
    { key: "tagged", tags: { made: "1" } },
  ] })));
  assert.equal(parsed.refused, 2);
  assert.deepEqual(parsed.items.map(({ key }) => key), ["keep"]);
});

test("stored windows and open items still read reserved labels and tags", (t) => {
  const dataDir = prepare(t);
  const window = { label: "made:old", start: T8, end: null, folderKeys: ["folder"], tags: { made: "1" } };
  const item = { key: "made:open", tags: { made: "1" } };
  writeFileSync(join(dataDir, TASK_WINDOWS_FILE), JSON.stringify({ version: 1, windows: [window], open: [item] }), {
    mode: 0o600,
  });
  const stored = must(loadTaskWindows(dataDir));
  assert.deepEqual(stored.windows, [{ ...window, features: {} }]);
  assert.deepEqual(stored.open, [{ ...item, features: {} }]);
});

test("sync refuses a bad input and writes nothing", (t) => {
  const dataDir = prepare(t);
  const result = sync(dataDir, "{bad", NOW);
  assert.equal(code(result), "usage_error");
  assert.deepEqual(readdirSync(dataDir), []);
});

test("a damaged, newer or over-cap windows.json gives a store error and no write", (t) => {
  const file = (dir: string): string => join(dir, TASK_WINDOWS_FILE);
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["not json", "{nope", "store_corrupt"],
    ["not an object", "[]", "store_corrupt"],
    ["no version", JSON.stringify({ windows: [], open: [] }), "store_corrupt"],
    ["newer version", JSON.stringify({ version: 3, windows: [], open: [] }), "store_newer"],
    ["bad window", JSON.stringify({ version: 1, windows: [{ label: "has space" }], open: [] }), "store_corrupt"],
    [
      "bad folder key",
      JSON.stringify({
        version: 1,
        windows: [{ label: "B-1", tags: {}, start: T8, end: null, folderKeys: ["/raw/path"] }],
        open: [],
      }),
      "store_corrupt",
    ],
    ["bad open item", JSON.stringify({ version: 1, windows: [], open: [{ key: "x y", tags: {} }] }), "store_corrupt"],
    ["over the cap", " ".repeat(FILE_CAPS.windows + 1), "store_corrupt"],
  ];
  for (const [name, body, expected] of cases) {
    const dataDir = prepare(t);
    writeFileSync(file(dataDir), body, { mode: 0o600 });
    const result = sync(dataDir, input([win()]), NOW);
    assert.equal(code(result), expected, name);
    assert.equal(readFileSync(file(dataDir), "utf8"), body, `${name}: the file changed`);
    assert.equal(code(loadTaskWindows(dataDir)), expected, name);
  }
});

// ---------------------------------------------------------------------------
// Attribution
// ---------------------------------------------------------------------------

function window(over: Partial<TaskWindow> = {}): TaskWindow {
  return { label: "B-1", start: T8, end: T8 + 2 * HOUR, folderKeys: ["-a-b"], tags: {}, features: {}, ...over };
}

function tokens(part: Partial<TokenRecord>): TokenRecord {
  return { ...ZERO, ...part };
}

function row(ms: number, folder: string, part: Partial<TokenRecord>, provider: BucketRow["provider"] = "claude", model = "m"): BucketRow {
  return { slot: slotOf(ms), provider, model, folderKey: folder, tokens: tokens(part) };
}

function only<T>(items: readonly T[]): T {
  assert.equal(items.length, 1);
  const first = items[0];
  assert.ok(first !== undefined);
  return first;
}

test("folder match: equal, or the window key followed by '-'; a sibling that extends the name is not a match", () => {
  // The keys of /a/b, /a/b/x and /a/bc.
  const usage = only(
    attribute(
      [window()],
      [
        row(T8, "-a-b", { input: 100 }),
        row(T8, "-a-b-x", { input: 10 }),
        row(T8, "-a-b-x-y", { input: 1 }),
        row(T8, "-a-bc", { input: 1000 }),
        row(T8, "-a", { input: 10000 }),
        row(T8, "-a-b", { input: 5 }, "claude", "other"),
      ],
    ),
  );
  assert.equal(usage.totals.claude.input, 116);
  assert.equal(usage.shared, false);
});

test("TP-20: task attribution keeps proxy tokens apart from subscriptions and ignores routes without task columns", () => {
  const rows = [row(T8, "-a-b", { input: 5 }), row(T8, "-a-b", { input: 7 }, "codex"),
    row(T8, "-a-b", { input: 99 }, "proxy"), row(T8, "-a-b", { input: 400 }, "cursor"),
    row(T8, "-a-b", { input: 800 }, "future")];
  const usage = only(attribute([window()], rows));
  assert.deepEqual([usage.totals.claude.input, usage.totals.codex.input], [5, 7]);
  assert.partialDeepStrictEqual(usage, { routes: { proxy: { total: { input: 99 } } } });
});

test("TP-20: an unknown folder row never matches a window", () => {
  const usage = only(attribute([window({ folderKeys: ["unknown"] })], [
    row(T8, "unknown", { input: 8 }), row(T8, "unknown", { input: 16 }, "proxy"),
  ]));
  assert.equal(usage.totals.claude.input, 0);
  assert.partialDeepStrictEqual(usage, { routes: { proxy: { total: { input: 0 } } } });
});

test("the folder rule uses the keys that folderKey makes from paths", () => {
  const parsed = must(
    parseSyncInput(input([win({ match: { folders: ["/a/b"] } })]), NOW),
  );
  const keyed = parsed.windows[0];
  assert.ok(keyed !== undefined);
  const usage = only(
    attribute(
      [keyed],
      [
        row(T8, "-a-b-x", { input: 1 }),
        row(T8, "-a-bc", { input: 100 }),
        row(T8, "-a-b", { input: 10 }),
      ],
    ),
  );
  assert.equal(usage.totals.claude.input, 11);
});

test("time: a slot counts when it overlaps the window; slots that touch only at an edge do not", () => {
  const w = window({ start: T8 + 7 * 60_000, end: T8 + 50 * 60_000 });
  const at = (minutes: number): number => T8 + minutes * 60_000;
  const usage = only(
    attribute(
      [w],
      [
        row(at(-15), "-a-b", { input: 1 }),
        row(at(0), "-a-b", { input: 10 }),
        row(at(15), "-a-b", { input: 100 }),
        row(at(45), "-a-b", { input: 1000 }),
        row(at(60), "-a-b", { input: 10000 }),
      ],
    ),
  );
  assert.equal(usage.totals.claude.input, 1110);

  const exact = window({ start: at(15), end: at(45) });
  const edge = only(
    attribute(
      [exact],
      [
        row(at(0), "-a-b", { input: 1 }),
        row(at(15), "-a-b", { input: 10 }),
        row(at(30), "-a-b", { input: 100 }),
        row(at(45), "-a-b", { input: 1000 }),
      ],
    ),
  );
  assert.equal(edge.totals.claude.input, 110);
});

test("tokens after the end of a window stay unassigned, and an open window covers every later slot", () => {
  const rows = [row(T8 + 3 * HOUR, "-a-b", { input: 7 }), row(T8 + 30 * HOUR, "-a-b", { input: 9 })];
  const [closed, open] = attribute([window(), window({ label: "B-2", end: null })], rows);
  assert.equal(closed?.totals.claude.input, 0);
  assert.equal(open?.totals.claude.input, 16);
});

test("totals per subscription: five raw columns and the weighted value, summed over models", () => {
  const usage = only(
    attribute(
      [window()],
      [
        row(T8, "-a-b", { input: 100, output: 10 }, "claude", "opus"),
        row(T8 + SLOT_MS, "-a-b", { cacheWrite1h: 4, cacheRead: 20 }, "claude", "sonnet"),
        row(T8, "-a-b", { input: 3, output: 2 }, "codex", "gpt"),
      ],
    ),
  );
  assert.deepEqual(
    { ...usage.totals.claude },
    { input: 100, cacheWrite5m: 0, cacheWrite1h: 4, cacheRead: 20, output: 10, weighted: 100 + 8 + 1 + 50 },
  );
  assert.equal(usage.totals.codex.weighted, 3 + 10);
});

test("windows that overlap in one folder split the row evenly and get the shared flag", () => {
  const a = window({ label: "A", start: T8, end: T8 + 2 * HOUR });
  const b = window({ label: "B", start: T8 + HOUR, end: T8 + 3 * HOUR });
  const [ua, ub] = attribute(
    [a, b],
    [
      row(T8 + 15 * 60_000, "-a-b", { input: 100 }),
      row(T8 + HOUR + 15 * 60_000, "-a-b", { input: 100 }),
      row(T8 + 2 * HOUR + 15 * 60_000, "-a-b", { input: 100 }),
    ],
  );
  assert.equal(ua?.totals.claude.input, 150);
  assert.equal(ub?.totals.claude.input, 150);
  assert.equal(ua?.shared, true);
  assert.equal(ub?.shared, true);
});

test("windows in one folder that do not overlap in time are not shared", () => {
  const a = window({ label: "A", start: T8, end: T8 + HOUR });
  const b = window({ label: "B", start: T8 + HOUR, end: T8 + 2 * HOUR });
  const [ua, ub] = attribute([a, b], [row(T8, "-a-b", { input: 10 }), row(T8 + HOUR, "-a-b", { input: 20 })]);
  assert.equal(ua?.totals.claude.input, 10);
  assert.equal(ub?.totals.claude.input, 20);
  assert.equal(ua?.shared, false);
  assert.equal(ub?.shared, false);
});

test("three windows split a row into thirds", () => {
  const three = attribute(
    ["A", "B", "C"].map((label) => window({ label })),
    [row(T8, "-a-b", { input: 90 })],
  );
  assert.deepEqual(three.map((u) => u.totals.claude.input), [30, 30, 30]);
});

test("TP-6: a row in a real sub folder goes to the window of its parent folder", () => {
  const parent = window({ label: "P", folderKeys: ["-a"] });
  const usage = only(attribute([parent], [row(T8, "-a-b-x", { input: 40 })]));
  assert.equal(usage.totals.claude.input, 40);
  assert.equal(usage.shared, false);
});

test("TP-6: with a window on the parent and one on the sub folder, a row goes to the longest folder only", () => {
  const parent = window({ label: "P", folderKeys: ["-a"] });
  const child = window({ label: "C", folderKeys: ["-a-b"] });
  const [up, uc] = attribute(
    [parent, child],
    [row(T8, "-a-b-x", { input: 40 }), row(T8, "-a-b", { input: 8 }), row(T8, "-a", { input: 1 })],
  );
  assert.equal(up?.totals.claude.input, 1);
  assert.equal(uc?.totals.claude.input, 48);
  assert.equal(up?.shared || uc?.shared, false);
});

test("TP-6: the longest folder wins at every depth, and windows on that folder still split the row", () => {
  const windows = [
    window({ label: "A", folderKeys: ["-a"] }),
    window({ label: "B", folderKeys: ["-a-b"] }),
    window({ label: "C", folderKeys: ["-a-b-c"] }),
    window({ label: "D", folderKeys: ["-a-b-c"] }),
  ];
  const usage = attribute(windows, [row(T8, "-a-b-c-d-e", { input: 60 })]);
  assert.deepEqual(usage.map((u) => u.totals.claude.input), [0, 0, 30, 30]);
  assert.deepEqual(usage.map((u) => u.shared), [false, false, true, true]);
});

test("TP-5: a row in folder p1-x with no covering window for p1-x goes to nobody, and never to folder p1", () => {
  const parent = window({ label: "P", folderKeys: ["-w-p1"] });
  // The window of p1-x exists, but it covers a later hour.
  const sibling = window({ label: "S", folderKeys: ["-w-p1-x"], start: T8 + 5 * HOUR, end: T8 + 6 * HOUR });
  const usage = attribute([parent, sibling], [row(T8, "-w-p1-x", { input: 40 }), row(T8, "-w-p1-x-sub", { input: 2 })]);
  assert.deepEqual(usage.map((u) => u.totals.claude.input), [0, 0]);
  assert.deepEqual(usage.map((u) => u.shared), [false, false]);
});

test("TP-5: a window on the longest folder that exists but does not cover the slot gives the row to nobody, not to a shorter folder", () => {
  const near = window({ label: "N", folderKeys: ["-a-b-x"], start: T8 + 5 * HOUR, end: T8 + 6 * HOUR });
  const far = window({ label: "F", folderKeys: ["-a"] });
  const usage = attribute([near, far], [row(T8, "-a-b-x-y", { input: 9 })]);
  assert.deepEqual(usage.map((u) => u.totals.claude.input), [0, 0]);
});

test("a window with two folders that both match a row counts the row once", () => {
  const w = window({ folderKeys: ["-a-b", "-a"] });
  const usage = only(attribute([w], [row(T8, "-a-b-x", { input: 10 })]));
  assert.equal(usage.totals.claude.input, 10);
  assert.equal(usage.shared, false);
  const twice = only(attribute([window({ folderKeys: ["-a-b", "-a-b"] })], [row(T8, "-a-b-x", { input: 10 })]));
  assert.equal(twice.totals.claude.input, 10);
  assert.equal(twice.shared, false);
});

test("attribution is a pure function: the inputs are not changed", () => {
  const windows = [window()];
  const rows = [row(T8, "-a-b", { input: 10 })];
  const before = JSON.stringify([windows, rows]);
  attribute(windows, rows);
  assert.equal(JSON.stringify([windows, rows]), before);
});

// --- the tokens of a window inside today, the week and the month ---

const NO_SPAN: SlotRange = { from: 0, to: 0 };

function span(fromMs: number, toMs: number): SlotRange {
  return { from: slotOf(fromMs), to: slotOf(toMs) };
}

// The slot ranges of the periods. A period that is not named is empty.
function slotsOf(over: Partial<Record<Provider, Partial<Record<PeriodName, SlotRange>>>> = {}): PeriodSlots {
  const empty = { today: NO_SPAN, week: NO_SPAN, month: NO_SPAN };
  return { claude: { ...empty, ...over.claude }, codex: { ...empty, ...over.codex }, proxy: empty };
}

test("period tokens: a row counts in a period when its slot is inside the range, and each period counts on its own", () => {
  const rows = [
    row(T8, "-a-b", { input: 10 }),
    row(T8 + HOUR, "-a-b", { input: 100 }),
    row(T8 + 3 * HOUR, "-a-b", { input: 1000 }),
  ];
  const slots = slotsOf({
    claude: {
      today: span(T8 + HOUR, T8 + 2 * HOUR),
      week: span(T8, T8 + 4 * HOUR),
      month: span(T8 - HOUR, T8 + HOUR),
    },
  });
  const usage = only(attribute([window({ end: null })], rows, slots));
  assert.deepEqual({ ...usage.periods.claude }, { today: 100, week: 1110, month: 10 });
  assert.equal(usage.totals.claude.weighted, 1110, "the total since the start stays");
});

test("period costs use only the model counts inside that period", () => {
  const rows = [row(T8, "-a-b", { input: 80 }, "claude", "claude-haiku-5-5"),
    row(T8 + SLOT_MS, "-a-b", { input: 80 }, "claude", "claude-fable-5-2")];
  const slots = slotsOf({ claude: { today: span(T8, T8 + SLOT_MS), week: span(T8, T8 + HOUR) } });
  const usage = only(attribute([window()], rows, slots));
  assert.deepEqual(usage.periods.claude, { today: 2, week: 162, month: 0 });
});

test("period tokens: a row outside the window counts in no period, also when the period holds it", () => {
  const rows = [row(T8, "-a-b", { input: 10 }), row(T8 + 2 * HOUR, "-a-b", { input: 100 })];
  const everything = span(T8 - HOUR, T8 + 4 * HOUR);
  const usage = only(
    attribute([window({ start: T8 + HOUR, end: null })], rows, slotsOf({ claude: { today: everything, week: everything, month: everything } })),
  );
  assert.deepEqual({ ...usage.periods.claude }, { today: 100, week: 100, month: 100 });
});

test("period tokens: windows that share hours split the row evenly in every period", () => {
  const all = span(T8 - HOUR, T8 + 4 * HOUR);
  const slots = slotsOf({ claude: { today: all, week: all, month: all } });
  const [a, b] = attribute(
    [window({ label: "A", end: null }), window({ label: "B", end: null })],
    [row(T8, "-a-b", { input: 100 })],
    slots,
  );
  assert.deepEqual({ ...a?.periods.claude }, { today: 50, week: 50, month: 50 });
  assert.deepEqual({ ...b?.periods.claude }, { today: 50, week: 50, month: 50 });
});

test("period tokens: each subscription counts in its own week", () => {
  const rows = [row(T8, "-a-b", { input: 10 }), row(T8, "-a-b", { input: 20 }, "codex", "gpt")];
  const slots = slotsOf({
    claude: { today: span(T8, T8 + HOUR), week: span(T8, T8 + HOUR) },
    codex: { today: span(T8, T8 + HOUR), week: span(T8 + HOUR, T8 + 2 * HOUR) },
  });
  const usage = only(attribute([window({ end: null })], rows, slots));
  assert.deepEqual({ ...usage.periods.claude }, { today: 10, week: 10, month: 0 });
  assert.deepEqual({ ...usage.periods.codex }, { today: 20, week: 0, month: 0 });
});

test("period tokens: with no slot ranges every period is 0", () => {
  const usage = only(attribute([window({ end: null })], [row(T8, "-a-b", { input: 10 })]));
  assert.deepEqual({ ...usage.periods.claude }, { today: 0, week: 0, month: 0 });
  assert.deepEqual({ ...usage.periods.codex }, { today: 0, week: 0, month: 0 });
});

// ---------------------------------------------------------------------------
// Freeze
// ---------------------------------------------------------------------------

test("freezeDue: a window is due more than 1 hour after its end, and an open one never", () => {
  const w = window({ end: T8 + HOUR });
  const rows = [row(T8, "-a-b", { input: 10 })];
  const due = (nowMs: number, windows: readonly TaskWindow[] = [w]): readonly TaskEntry[] =>
    freezeDue({ windows, history: [], rows, nowMs });
  assert.equal(due(T8 + 2 * HOUR - 60_000).length, 0);
  const frozen = only(due(T8 + 2 * HOUR + 60_000));
  assert.equal(frozen.label, "B-1");
  assert.equal(frozen.end, T8 + HOUR);
  assert.equal(frozen.totals.claude.input, 10);
  assert.equal(due(T8 + 50 * HOUR, [window({ end: null })]).length, 0);
});

test("freezeDue skips a window that is already in the history, and keeps a reopened item as a new entry", () => {
  const first = window({ start: T8, end: T8 + HOUR });
  const reopened = window({ start: T8 + 4 * HOUR, end: T8 + 5 * HOUR });
  const rows = [row(T8, "-a-b", { input: 10 }), row(T8 + 4 * HOUR, "-a-b", { input: 20 })];
  const now = T8 + 10 * HOUR;
  const one = freezeDue({ windows: [first], history: [], rows, nowMs: now });
  assert.equal(one.length, 1);
  assert.equal(freezeDue({ windows: [first], history: one, rows, nowMs: now }).length, 0);
  const next = freezeDue({ windows: [first, reopened], history: one, rows, nowMs: now });
  assert.equal(next.length, 1);
  assert.equal(next[0]?.label, "B-1");
  assert.equal(next[0]?.start, T8 + 4 * HOUR);
  assert.equal(next[0]?.totals.claude.input, 20);
});

test("a frozen entry counts the split with a window that is still open", () => {
  const closed = window({ label: "A", start: T8, end: T8 + HOUR });
  const open = window({ label: "B", start: T8, end: null });
  const entry = only(
    freezeDue({ windows: [closed, open], history: [], rows: [row(T8, "-a-b", { input: 80 })], nowMs: T8 + 5 * HOUR }),
  );
  assert.equal(entry.totals.claude.input, 40);
  assert.equal(entry.shared, true);
});

test("two models split the five saved columns of a shared slot without extra rounding", () => {
  const windows = [window(), window({ label: "open", end: null })];
  const columns = { input: 1, cacheWrite5m: 1, cacheWrite1h: 1, cacheRead: 1, output: 1 };
  const rows = [row(T8, "-a-b", columns, "claude", "claude-fable-5-2"),
    row(T8, "-a-b", { ...columns, input: 3 }, "claude", "claude-haiku-5-5")];
  const entry = only(freezeDue({ windows, history: [], rows, nowMs: NOW }));
  assert.deepEqual(entry.models?.claude, new Map([
    ["claude-fable-5-2", [1, 1, 1, 1, 1]], ["claude-haiku-5-5", [1, 0, 0, 0, 0]],
  ]));
  assert.deepEqual(entry.totals.claude, { ...columns, input: 2, weighted: 18.575 });
});

test("large exact model counts do not round again when the route already adds up", () => {
  const first = 3_787_000_000_000_000;
  const second = 7_000_000_000_000_000 - first;
  const rows = [row(T8, "-a-b", { input: first }, "claude", "claude-fable-5-2"),
    row(T8, "-a-b", { input: second }, "claude", "claude-haiku-5-5")];
  const entry = only(freezeDue({ windows: [window()], history: [], rows, nowMs: NOW }));
  assert.deepEqual(entry.models?.claude?.get("claude-fable-5-2"), [first, 0, 0, 0, 0]);
});

test("a double date suffix is removed only once and the frozen cost survives a read", (t) => {
  const dataDir = prepare(t);
  const raw = `claude-haiku-5-5-${"a".repeat(37)}-2025-2026`;
  const family = raw.slice(0, -5);
  const rows = [row(T8, "-a-b", { input: 40 }, "claude", raw)];
  const windows = [window()];
  const preloaded = { windows: { windows, open: [], featuresRefused: 0 }, history: must(loadTaskHistory(dataDir)), rows };
  const frozen = only(must(freezeTasks(dataDir, NOW, true, defaultDeps(), { preloaded })).history);
  const read = only(must(loadTaskHistory(dataDir)).entries);
  assert.deepEqual(read.models?.claude, new Map([[family, [40, 0, 0, 0, 0]]]));
  assert.equal(frozen.totals.claude.weighted, 1);
  assert.deepEqual(read, frozen);
  const slots = slotsOf({ claude: { week: span(T8, T8 + HOUR) } });
  assert.equal(only(attribute(windows, rows, slots)).periods.claude.week, 1);
});

test("a task with only other has an empty route entry after freeze and read", (t) => {
  const dataDir = prepare(t);
  seed(dataDir, input([win()]), [[T8, "claude", "-work-proj", [0, 0, 0, 100, 0], "other"]]);
  must(freezeTasks(dataDir, NOW, true));
  const entry = only(must(loadTaskHistory(dataDir)).entries);
  assert.deepEqual(entry.models, { claude: new Map() });
  assert.equal(entry.totals.claude.weighted, 5);
});

type SeedRow = readonly [number, BucketRow["provider"], string, readonly number[], string?];

function seed(dataDir: string, windowsText: string, rows: readonly SeedRow[], version = 1): void {
  must(sync(dataDir, windowsText, NOW));
  const body: Record<string, readonly number[]> = {};
  for (const [ms, provider, folder, columns, model = "m"] of rows) body[bucketKey(slotOf(ms), provider, model, folder)] = columns;
  writeFileSync(join(dataDir, "buckets-2026-11.json"), JSON.stringify({ version, rows: body }), { mode: 0o600 });
}

const FREEZE_NOW = T8 + 2.5 * HOUR;

function seeded(t: Parameters<typeof makeSandbox>[0]): string {
  const dataDir = prepare(t);
  seed(dataDir, input([win({ end: iso(T8 + HOUR) })]), [
    [T8 + 15 * 60_000, "claude", "-work-proj", [100, 0, 0, 0, 10]],
    [T8 + 30 * 60_000, "codex", "-work-proj-sub", [0, 0, 0, 0, 4]],
    [T8 + 30 * 60_000, "claude", "-elsewhere", [999, 0, 0, 0, 0]],
  ]);
  return dataDir;
}

test("freezeTasks writes one history line per finished task; a second freeze adds nothing", (t) => {
  const dataDir = seeded(t);
  const first = must(freezeTasks(dataDir, FREEZE_NOW, true));
  const history = must(loadTaskHistory(dataDir)).entries;
  const featuresRefused = { windows: 0, history: 0 };
  assert.deepEqual(first, { frozen: 1, total: 1, history, featuresRefused });
  const file = join(dataDir, TASK_HISTORY_FILE);
  const bytes = readFileSync(file, "utf8");
  const second = must(freezeTasks(dataDir, FREEZE_NOW + HOUR, true));
  assert.deepEqual(second, { frozen: 0, total: 1, history, featuresRefused });
  assert.equal(readFileSync(file, "utf8"), bytes);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const entry = only(history);
  assert.equal(entry.label, "B-1");
  assert.deepEqual(entry.tags, { type: "feature" });
  assert.equal(entry.start, T8);
  assert.equal(entry.end, T8 + HOUR);
  assert.equal(entry.shared, false);
  assert.equal(entry.totals.claude.weighted, 100 + 50);
  assert.equal(entry.totals.codex.weighted, 20);
});

test("freeze uses the preloaded rows and returns the final history and both refusal counts", (t) => {
  const dataDir = prepare(t);
  const saved = window({ label: "saved", start: T8 - HOUR, end: T8 });
  const fresh = window({ label: "fresh", end: T8 + HOUR });
  const rows = [row(T8, "-a-b", { input: 80 })];
  const held = { entries: freezeDue({ windows: [saved], history: [], rows: [], nowMs: NOW }), featuresRefused: 3 };
  const preloaded = {
    windows: { windows: [saved, fresh], open: [], featuresRefused: 2 },
    history: { ...must(loadTaskHistory(dataDir)), ...held, recent: held },
    rows,
  };
  const result = must(freezeTasks(dataDir, NOW, true, defaultDeps(), { preloaded }));
  assert.deepEqual(result, {
    frozen: 1,
    total: 2,
    history: must(loadTaskHistory(dataDir)).entries,
    featuresRefused: { windows: 2, history: 0 },
  });
  assert.deepEqual(result.history.map(({ label, totals }) => [label, totals.claude.input]), [["saved", 0], ["fresh", 80]]);
});

// The released reader checks the original fields and ignores extra keys.
function assertHistoryFormat012(text: string): string[] {
  assert.ok(Buffer.byteLength(text, "utf8") <= 16 * 1024 * 1024);
  const lines = text.split("\n").filter((line) => line !== "");
  assert.ok(lines.length <= 5_000);
  const label = /^[A-Za-z0-9._:-]{1,64}$/;
  const feature = /^[a-z][a-z0-9_]{0,15}$/;
  const reserved = new Set(["elapsed_hours", "constructor", "type", "all", "none", "spent"]);
  const whole = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const object = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const columns = (value: unknown) => Array.isArray(value) && value.length === 5 && value.every(whole);

  return lines.map((line) => {
    const entry: unknown = JSON.parse(line);
    assert.ok(object(entry));
    for (const key of ["claude", "codex", "end", "features", "label", "shared", "start", "tags", "version"]) {
      assert.ok(Object.hasOwn(entry, key), key);
    }
    assert.equal(entry.version, 2);
    assert.ok(typeof entry.label === "string" && label.test(entry.label));
    assert.ok(whole(entry.start) && entry.start >= Date.UTC(2020, 0, 1));
    assert.ok(whole(entry.end) && entry.end > entry.start);
    assert.equal(typeof entry.shared, "boolean");
    for (const route of ["claude", "codex", "proxy", "kimi"]) {
      if (Object.hasOwn(entry, route)) assert.ok(columns(entry[route]), route);
    }
    assert.ok(object(entry.tags));
    const tags = Object.entries(entry.tags);
    assert.ok(tags.length <= 8 && tags.every(([key, value]) => label.test(key) && typeof value === "string" && label.test(value)));
    assert.ok(object(entry.features));
    const features = Object.entries(entry.features);
    assert.ok(features.length <= 16 && features.every(([key, value]) =>
      feature.test(key) && !reserved.has(key) && typeof value === "number" && value >= 0 && value <= 1e12));
    return entry.label;
  });
}

test("extra windows split their rows and freeze in the same line format as synced windows", (t) => {
  const dataDir = prepare(t);
  const synced = win({ label: "synced" });
  seed(dataDir, input([synced]), [[T8, "claude", "-a-b", [80, 0, 0, 0, 0]]]);
  const extraWindows = [
    window({ label: "made:closed", end: T8 + HOUR, tags: { made: "1" } }),
    window({ label: "made:open", end: null, tags: { made: "1" } }),
  ];
  const result = must(freezeTasks(dataDir, NOW, true, defaultDeps(), { extraWindows }));
  assert.equal(result.frozen, 2);
  assert.partialDeepStrictEqual(result.history.find(({ label }) => label === "made:closed"), {
    label: "made:closed", shared: true, tags: { made: "1" }, totals: { claude: { input: 40 } },
  });
  assert.deepEqual(must(loadTaskWindows(dataDir)).windows.map(({ label }) => label), ["synced"]);
  const text = readFileSync(join(dataDir, TASK_HISTORY_FILE), "utf8");
  assert.deepEqual(assertHistoryFormat012(text).sort(), ["made:closed", "synced"]);
});

test("a late session in the same slot cannot reuse the cost of a frozen task", () => {
  const start = T8;
  const first = window({ label: "made:first", start, end: start + 1, tags: { made: "1" } });
  const late = window({ label: "made:late", start: start + 2, end: start + 3, tags: { made: "1" } });
  const other = window({ label: "made:other", start: start + HOUR, end: start + HOUR + 1, tags: { made: "1" } });
  const raw = { input: 100, cacheWrite5m: 200, cacheWrite1h: 300, cacheRead: 400, output: 500 };
  const residual = { input: 10, cacheWrite5m: 20, cacheWrite1h: 30, cacheRead: 40, output: 50 };
  const rows = [row(start, "-a-b", raw, "claude", "claude-opus-5-6"), row(start, "-a-b", { output: 60 }, "codex")];
  const history = freezeDue({ windows: [first], history: [], rows, nowMs: NOW });
  const next = freezeDue({ windows: [late, first, other], history, nowMs: NOW, attributionOnly: new Set([first]),
    rows: [...rows, row(start, "-a-b", residual, "claude", "claude-haiku-5-5"), row(start + HOUR, "-a-b", { input: 20 })] });
  const entries = [...history, ...next];
  assert.deepEqual(entries.map(({ totals: { claude: { weighted: _, ...raw } } }) => raw), [raw, residual, tokens({ input: 20 })]);
  assert.deepEqual(entries.map(({ totals }) => totals.codex.output), [60, 0, 0]);
});

test("two made windows share the exact tokens of a subfolder slot", () => {
  const parent = window({ label: "made:parent", folderKeys: ["-a-b", "-a-b-sub"] });
  const child = window({ label: "made:child", folderKeys: ["-a-b-sub"] });
  const entries = freezeDue({ windows: [parent, child], history: [], nowMs: NOW, attributionOnly: new Set(),
    rows: [row(T8, "-a-b-sub", { input: 101 })] });
  assert.equal(entries.length, 2);
  assert.ok(entries.every(({ shared }) => shared));
  assert.equal(entries.reduce((sum, entry) => sum + entry.totals.claude.input, 0), 101);
});

test("made windows count a shared odd token total once before a freeze", () => {
  const folderKeys = ["-a-b"];
  const folderTimes = new Map([["-a-b", { start: T8, end: T8 + 1 }]]);
  const windows = ["made:first", "made:second"].map((label) => window({ label, folderKeys, folderTimes }));
  const totals = attribute(windows, [row(T8, "-a-b", { input: 101 })]).map(({ totals }) => totals.claude.input);
  assert.deepEqual(totals, [51, 50]);
});

test("two made windows that share two folders reserve the frozen cost once", () => {
  const folderKeys = ["-a-b", "-a-b-sub"];
  const first = window({ label: "made:first", folderKeys });
  const late = window({ label: "made:late", start: T8 + 1, folderKeys });
  const rows = folderKeys.map((key) => row(T8, key, { input: 50 }));
  const history = freezeDue({ windows: [first], history: [], nowMs: NOW, rows });
  const next = freezeDue({ windows: [late, first], history, nowMs: NOW, attributionOnly: new Set([first]),
    rows: [...rows, row(T8, folderKeys[0]!, { input: 40 })] });
  assert.deepEqual([...history, ...next].map(({ totals }) => totals.claude.input), [100, 40]);
});

test("a new subfolder window reserves the cost that a frozen parent window holds", () => {
  const parent = window({ label: "made:parent" });
  const child = window({ label: "made:child", start: T8 + 1, folderKeys: ["-a-b-sub"] });
  const rows = [row(T8, "-a-b-sub", { input: 70 })];
  const history = freezeDue({ windows: [parent], history: [], nowMs: NOW, rows });
  const next = freezeDue({ windows: [child, parent], history, nowMs: NOW, attributionOnly: new Set([parent]),
    rows: [...rows, row(T8, "-a-b-sub", { input: 20 })] });
  assert.deepEqual([...history, ...next].map(({ totals }) => totals.claude.input), [70, 20]);
});

test("a frozen prefix reserves no cost outside its own folder time", () => {
  const folderTimes = new Map([["-a-b", { start: T8, end: T8 + 1 }],
    ["-other", { start: T8 + 2 * SLOT_MS, end: T8 + 2 * SLOT_MS + 1 }]]);
  const parent = window({ label: "made:parent", folderKeys: [...folderTimes.keys()], folderTimes });
  const child = window({ label: "made:child", start: T8 + SLOT_MS, folderKeys: ["-a-b-sub"] });
  const early = row(T8, "-a-b-sub", { input: 70 });
  const later = row(T8 + SLOT_MS, "-a-b-sub", { input: 20 });
  const history = freezeDue({ windows: [parent], history: [], rows: [early], nowMs: NOW });
  const next = freezeDue({ windows: [child, parent], history, nowMs: NOW, attributionOnly: new Set([parent]),
    rows: [early, later] });
  assert.deepEqual([...history, ...next].map(({ totals }) => totals.claude.input), [70, 20]);
});

test("the history write stages the file and then refreshes the collect lock before the rename", (t) => {
  const dataDir = seeded(t);
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  const lock = must(acquireLock(join(dataDir, "collect.lock"), { ...deps, nowMs: () => NOW - 1 }));
  const events: string[] = [];
  const duringWrite = { ...deps, suffix: () => {
    events.push(String(JSON.parse(readFileSync(lock.path, "utf8")).startedAtMs));
    return deps.suffix();
  } };
  const rename = fs.renameSync;
  const spy = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    events.push(String(args[1]).split("/").at(-1) ?? "");
    return rename(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(must(freezeTasks(dataDir, NOW, true, duringWrite, { lock })).frozen, 1);
    assert.deepEqual(events, [String(NOW - 1), String(NOW - 1), "collect.lock", TASK_HISTORY_FILE]);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
    must(releaseLock(lock, deps));
  }
});

test("the freeze does not change the history after a lock takeover", (t) => {
  const dataDir = seeded(t);
  const historyPath = join(dataDir, TASK_HISTORY_FILE);
  writeFileSync(historyPath, "", { mode: 0o600 });
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  const lock = must(acquireLock(join(dataDir, "collect.lock"), deps));
  const rival = { ...deps, nowMs: () => NOW + LOCK_STALE_MS + 1 };
  const replacement = must(acquireLock(lock.path, rival));
  try {
    assert.deepEqual(freezeTasks(dataDir, NOW, true, deps, { lock }), { ok: false, error: { code: "lock_held", file: null } });
    assert.equal(readFileSync(historyPath, "utf8"), "");
  } finally {
    must(releaseLock(replacement, rival));
  }
});

test("TP-20: freeze and reload preserve the five proxy columns without a version bump", (t) => {
  const dataDir = prepare(t);
  const proxy = [1, 2, 3, 4, 5];
  seed(dataDir, input([win()]), [[T8, "proxy", "-work-proj", proxy]], 2);

  assert.partialDeepStrictEqual(must(freezeTasks(dataDir, NOW, true)), { frozen: 1, total: 1 });
  const saved: unknown = JSON.parse(readFileSync(join(dataDir, TASK_HISTORY_FILE), "utf8"));
  assert.partialDeepStrictEqual(saved, { version: 2, proxy, claude: [0, 0, 0, 0, 0], codex: [0, 0, 0, 0, 0] });
  assert.partialDeepStrictEqual(only(must(loadTaskHistory(dataDir)).entries), {
    routes: { proxy: { input: 1, cacheWrite5m: 2, cacheWrite1h: 3, cacheRead: 4, output: 5 } },
  });
});

test("Kimi relay and Proxy task costs keep the flat weights through freeze and read", (t) => {
  const dataDir = prepare(t);
  seed(dataDir, input([win()]), [[T8, "proxy", "-work-proj", [10, 8, 5, 100, 2], "kimi-k3.1-pro"]], 2);
  const frozen = only(must(freezeTasks(dataDir, NOW, true)).history);
  assert.deepEqual([frozen.routes.proxy.weighted, frozen.routes.kimi?.weighted, frozen.models], [50, 50, undefined]);
  assert.deepEqual(only(must(loadTaskHistory(dataDir)).entries), frozen);
});

test("TP-20: a v1 history line without proxy columns reads them as zero", (t) => {
  const dataDir = prepare(t);
  writeFileSync(join(dataDir, TASK_HISTORY_FILE), JSON.stringify({
    version: 1, label: "B-1", tags: {}, start: T8, end: T8 + HOUR, shared: false,
    claude: [1, 0, 0, 0, 0], codex: [0, 0, 0, 0, 0],
  }) + "\n", { mode: 0o600 });
  assert.partialDeepStrictEqual(only(must(loadTaskHistory(dataDir)).entries), { routes: { proxy: { ...ZERO, weighted: 0 } } });
});

test("TP-20: a task history line with malformed proxy columns stops freeze without a write", (t) => {
  const dataDir = seeded(t);
  const file = join(dataDir, TASK_HISTORY_FILE);
  const text = JSON.stringify({
    version: 2, label: "B-2", tags: {}, start: T8, end: T8 + HOUR, shared: false,
    claude: [1, 0, 0, 0, 0], codex: [0, 0, 0, 0, 0], proxy: [0, -1, 0, 0, 0],
  }) + "\n";
  writeFileSync(file, text, { mode: 0o600 });
  assert.equal(code(freezeTasks(dataDir, NOW, true)), "store_corrupt");
  assert.equal(readFileSync(file, "utf8"), text);
});

test("a task freezes only when the scan has no backlog", (t) => {
  const dataDir = seeded(t);
  assert.partialDeepStrictEqual(must(freezeTasks(dataDir, FREEZE_NOW, false)), { frozen: 0, total: 0 });
  assert.equal(readdirSync(dataDir).includes(TASK_HISTORY_FILE), false);
});

test("a task that ended less than 1 hour ago is not frozen yet", (t) => {
  const dataDir = seeded(t);
  assert.partialDeepStrictEqual(must(freezeTasks(dataDir, T8 + 2 * HOUR - 60_000, true)), { frozen: 0, total: 0 });
});

test("a reopened item gets a new window and a new entry; the old entry stays", (t) => {
  const dataDir = prepare(t);
  const first = win({ start: iso(T8), end: iso(T8 + HOUR) });
  seed(dataDir, input([first]), [
    [T8, "claude", "-work-proj", [10, 0, 0, 0, 0]],
    [T8 + 2 * HOUR, "claude", "-work-proj", [20, 0, 0, 0, 0]],
  ]);
  must(freezeTasks(dataDir, T8 + 3 * HOUR, true));
  const reopened = win({ start: iso(T8 + 1.5 * HOUR), end: iso(T8 + 2.5 * HOUR) });
  must(sync(dataDir, input([first, reopened]), NOW));
  assert.partialDeepStrictEqual(must(freezeTasks(dataDir, NOW, true)), { frozen: 1, total: 2 });
  assert.partialDeepStrictEqual(must(freezeTasks(dataDir, NOW, true)), { frozen: 0, total: 2 });
  const history = must(loadTaskHistory(dataDir)).entries;
  assert.deepEqual(history.map((e) => [e.label, e.totals.claude.input]), [
    ["B-1", 10],
    ["B-1", 20],
  ]);
});

test("the history holds no session id and no path", (t) => {
  const dataDir = prepare(t);
  seed(dataDir, input([win({ match: { folders: ["/work/canary-path-91"] } })]), [
    [T8, "claude", "-work-canary-path-91", [10, 0, 0, 0, 0]],
  ]);
  must(freezeTasks(dataDir, NOW, true));
  const text = readFileSync(join(dataDir, TASK_HISTORY_FILE), "utf8");
  for (const needle of ["canary", "/work", "-work", "session", "folder", "path", "cwd"]) {
    assert.ok(!text.toLowerCase().includes(needle), `the history holds "${needle}"`);
  }
  const line = JSON.parse(text.trim()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(line).sort(), ["claude", "codex", "end", "features", "label", "models", "proxy", "shared", "start", "tags", "version"]);
});

test("task 5,001 rotates the older 1,001 tasks and leaves the recent file in the older format", (t) => {
  const dataDir = seeded(t);
  const path = saveLines(dataDir, TASK_HISTORY_FILE, historyLines("OLD", TASK_HISTORY_MAX));

  const { frozen, total } = must(freezeTasks(dataDir, NOW, true));
  assert.deepEqual([frozen, total], [1, TASK_HISTORY_MAX + 1]);
  const { archive, recent } = must(loadTaskHistory(dataDir));
  assert.deepEqual([archive.entries.length, recent.entries.length], [1001, 4000]);
  assert.deepEqual([archive.entries[0]?.label, archive.entries.at(-1)?.label, recent.entries[0]?.label, recent.entries.at(-1)?.label],
    ["OLD-0", "OLD-1000", "OLD-1001", "B-1"]);
  assert.equal(assertHistoryFormat012(readFileSync(path, "utf8")).length, 4000);
});

test("a damaged, newer or over-cap history gives a store error and no write", (t) => {
  const good = {
    version: 1,
    label: "B-1",
    tags: {},
    start: T8,
    end: T8 + HOUR,
    shared: false,
    claude: [1, 0, 0, 0, 0],
    codex: [0, 0, 0, 0, 0],
  };
  const line = (over: Record<string, unknown>): string => JSON.stringify({ ...good, ...over });
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["not json", "{nope\n", "store_corrupt"],
    ["not an object", "[1]\n", "store_corrupt"],
    ["no version", JSON.stringify({ label: "B-1" }) + "\n", "store_corrupt"],
    ["newer version", `${line({ version: 3 })}\n`, "store_newer"],
    ["bad label", `${line({ label: "has space" })}\n`, "store_corrupt"],
    ["bad tags", `${line({ tags: { a: "b c" } })}\n`, "store_corrupt"],
    ["end before start", `${line({ end: T8 - 1 })}\n`, "store_corrupt"],
    ["bad columns", `${line({ claude: [1, 2] })}\n`, "store_corrupt"],
    ["negative column", `${line({ codex: [-1, 0, 0, 0, 0] })}\n`, "store_corrupt"],
    ["bad shared", `${line({ shared: "yes" })}\n`, "store_corrupt"],
    ["one bad line after a good one", `${line({})}\n{oops\n`, "store_corrupt"],
    ["over the cap", " ".repeat(FILE_CAPS.tasks + 1), "store_corrupt"],
  ];
  for (const [name, body, expected] of cases) {
    const dataDir = prepare(t);
    seed(dataDir, input([win()]), [[T8, "claude", "-work-proj", [5, 0, 0, 0, 0]]]);
    const file = join(dataDir, TASK_HISTORY_FILE);
    writeFileSync(file, body, { mode: 0o600 });
    assert.equal(code(freezeTasks(dataDir, NOW, true)), expected, name);
    assert.ok(readFileSync(file, "utf8") === body, `${name}: the file changed`);
    assert.equal(code(loadTaskHistory(dataDir)), expected, name);
  }
});

test("a damaged window file stops the freeze with no write", (t) => {
  const dataDir = prepare(t);
  writeFileSync(join(dataDir, TASK_WINDOWS_FILE), "{nope", { mode: 0o600 });
  assert.equal(code(freezeTasks(dataDir, NOW, true)), "store_corrupt");
  assert.equal(readdirSync(dataDir).includes(TASK_HISTORY_FILE), false);
});

// ---------------------------------------------------------------------------
// The history in two files
// ---------------------------------------------------------------------------

const EMPTY_FILE = { entries: [], featuresRefused: 0 };

function historyLines(prefix: string, count: number, start = T8 - HOUR): string[] {
  return Array.from({ length: count }, (_, i) => savedLine(`${prefix}-${i}`, start + i));
}

function savedLine(label: string, start: number, over: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: 2, label, tags: {}, start, end: start + 1000, shared: false,
    claude: [1, 0, 0, 0, 0], codex: [0, 0, 0, 0, 0], features: {}, ...over });
}

function saveLines(dataDir: string, name: string, lines: readonly string[]): string {
  const path = join(dataDir, name);
  writeFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  return path;
}

test("the read prices saved names, keeps a valid empty route and treats an unknown source as a mark", (t) => {
  const dataDir = prepare(t);
  const lines = [savedLine("old", T8, { claude: [0, 0, 0, 100, 0] }), savedLine("named", T8, {
    claude: [100, 0, 0, 0, 0], codex: [1, 0, 0, 0, 0],
    models: { claude: { "claude-haiku-5-5": [40, 0, 0, 0, 0], "claude-haiku-5-6": [40, 0, 0, 0, 0], constructor: [10, 0, 0, 0, 0] }, codex: {} },
    models_from: "new-source",
  })];
  const path = saveLines(dataDir, TASK_HISTORY_FILE, lines);
  const entries = must(loadTaskHistory(dataDir)).entries;
  assert.deepEqual(entries.map(({ totals }) => totals.claude.weighted), [5, 22]);
  assert.equal(entries[0]?.models, undefined);
  assert.deepEqual(entries[1]?.models?.codex, new Map());
  assert.equal(entries[1]?.models_from, "days");
  assert.ok(readFileSync(path, "utf8") === `${lines.join("\n")}\n`, "a read must not rewrite the history");
});

test("a saved unlisted model gets its list price without a rewrite when the table adds its name", async (t) => {
  const sb = makeSandbox(t);
  mkdirSync(sb.dataDir, { mode: 0o700 });
  const model = "claude-haiku-5-5-qa";
  const counts = [80, 0, 0, 0, 0];
  const line = savedLine("repriced", T8, { claude: counts, models: { claude: { [model]: counts } } });
  const path = saveLines(sb.dataDir, TASK_HISTORY_FILE, [line]);
  const original = Buffer.from(`${line}\n`);
  const statusInput = {
    nowMs: NOW,
    analysis: analyze({ nowMs: NOW, zone: { offsetMs: () => 0 }, rows: [], samples: [], observations: [], collectState: "ok" }),
    collectState: "ok", progressPct: 100, roots: { claude: "scanned", codex: "scanned" },
    usage: [], openItems: [], pool: SEPARATE_POOL, estimateLog: { lines: [], damaged: false },
  } as const;
  const assertPrice = (load: typeof loadTaskHistory, status: typeof buildStatus, weighted: number, mark: "guess" | "list") => {
    const history = must(load(sb.dataDir)).entries;
    assert.equal(history.length, 1);
    assert.equal(history[0]?.totals.claude.weighted, weighted);
    assert.equal(status({ ...statusInput, history }).data.tasks[0]?.price_from, mark);
    assert.ok(readFileSync(path).equals(original), "the read changed the saved task bytes");
  };

  // The nearest row charges 0.10 per million input tokens. The new row charges 3.
  assertPrice(loadTaskHistory, buildStatus, 2, "guess");
  cpSync(new URL("../src/", import.meta.url), sb.path("src"), { recursive: true });
  const table = sb.path("src", "prices.ts");
  const before = readFileSync(table, "utf8");
  const after = before.replace("  claude: [\n", `  claude: [\n    [${JSON.stringify(model)}, 3, 0.30, 15],\n`);
  assert.ok(after !== before, "the copied price table did not change");
  writeFileSync(table, after);

  const updatedTasks: typeof import("../src/tasks.ts") = await import(pathToFileURL(sb.path("src", "tasks.ts")).href);
  const updatedStatus: typeof import("../src/status.ts") = await import(pathToFileURL(sb.path("src", "status.ts")).href);
  assertPrice(updatedTasks.loadTaskHistory, updatedStatus.buildStatus, 60, "list");
});

test("a bad model entry drops the whole key but leaves the route totals and file intact", (t) => {
  const dataDir = prepare(t);
  const counts = [1, 0, 0, 0, 0];
  const bad: unknown[] = [null, "models", [], { claude: null }, { claude: [] }, { proxy: {} },
    ...[null, "row", [1], [0, 0, 0, 0, 0], [0.5, 0, 0, 0, 0], [-1, 0, 0, 0, 0], [2 ** 53, 0, 0, 0, 0], [2, 0, 0, 0, 0]]
      .map((value) => ({ claude: { "claude-fable-5-2": value }, codex: {} })),
    ...["Claude", "other", "vendor/claude", "__proto__", "x".repeat(65)].map((key) => ({ claude: { [key]: counts } })),
    { claude: { a: counts, b: counts } }, { codex: { a: counts } }];
  const lines = bad.map((models, i) => savedLine(`bad-${i}`, T8, { models }));
  lines.push(savedLine("oversize", T8, { models: { claude: { a: counts } }, pad: "x".repeat(2516) }));
  const path = saveLines(dataDir, TASK_HISTORY_FILE, lines);
  const entries = must(loadTaskHistory(dataDir)).entries;
  assert.equal(entries.length, lines.length);
  assert.ok(entries.every(({ models, totals }) => models === undefined && totals.claude.weighted === 1));
  assert.ok(readFileSync(path, "utf8") === `${lines.join("\n")}\n`, "a read must not rewrite the history");
});

test("bad raw columns still refuse the file even with a valid model key", (t) => {
  const dataDir = prepare(t);
  const line = savedLine("bad-raw", T8, { claude: [2 ** 53, 0, 0, 0, 0], models: { claude: {} } });
  const path = saveLines(dataDir, TASK_HISTORY_FILE, [line]);
  assert.equal(code(loadTaskHistory(dataDir)), "store_corrupt");
  assert.ok(readFileSync(path, "utf8") === `${line}\n`, "a refused read must not rewrite the history");
});

function costsOf(entries: readonly TaskEntry[]): ReadonlyArray<readonly [string, number]> {
  return entries.map(({ label, totals }) => [label, totals.claude.input]);
}

const HISTORY_FILES = [
  { name: TASK_HISTORY_FILE, lines: TASK_HISTORY_MAX, bytes: FILE_CAPS.tasks },
  { name: TASK_ARCHIVE_FILE, lines: TASK_HISTORY_TOTAL_MAX, bytes: FILE_CAPS.tasksArchive },
] as const;

test("the archive and tasks.jsonl load as one list sorted by end, with the archive first at an equal end", (t) => {
  const dataDir = prepare(t);
  saveLines(dataDir, TASK_ARCHIVE_FILE, [savedLine("A-late", T8 + 2000), savedLine("A-tie", T8 + 1000, { features: { Bad: 1 } })]);
  saveLines(dataDir, TASK_HISTORY_FILE, [savedLine("R-late", T8 + 3000), savedLine("R-tie", T8 + 1000, { features: { Bad: 1, files: -1 } })]);

  const history = must(loadTaskHistory(dataDir));
  assert.deepEqual(history.entries.map(({ label }) => label), ["A-tie", "R-tie", "A-late", "R-late"]);
  assert.deepEqual(history.recent.entries.map(({ label }) => label), ["R-late", "R-tie"]);
  assert.deepEqual(history.archive.entries.map(({ label }) => label), ["A-late", "A-tie"]);
  assert.deepEqual([history.recent.featuresRefused, history.archive.featuresRefused, history.featuresRefused], [2, 1, 3]);
  assert.equal(history.archiveError, null);
  assert.deepEqual(must(loadTaskHistory(dataDir)), history);
});

test("with no archive, the history keeps the order of tasks.jsonl", (t) => {
  const dataDir = prepare(t);
  saveLines(dataDir, TASK_HISTORY_FILE, [savedLine("late", T8 + 1000), savedLine("early", T8)]);
  const history = must(loadTaskHistory(dataDir));
  assert.deepEqual(history.entries.map(({ label }) => label), ["late", "early"]);
  assert.deepEqual([history.archive, history.archiveError], [EMPTY_FILE, null]);
});

test("of 21,000 saved tasks the newest 20,000 count, also with equal ends on both sides of the cut", (t) => {
  const dataDir = prepare(t);
  const extra = 1000;
  const archived = TASK_HISTORY_TOTAL_MAX + extra - TASK_HISTORY_MAX;
  // Four tasks share each end, so the cut falls between two tasks with the same end.
  const start = (i: number) => T8 - HOUR + Math.floor((i + 2) / 4) * 1000;
  const labels = Array.from({ length: archived + TASK_HISTORY_MAX }, (_, i) => `T-${i}`);
  assert.equal(start(extra - 1), start(extra));
  const lines = labels.map((label, i) => savedLine(label, start(i)));
  saveLines(dataDir, TASK_ARCHIVE_FILE, lines.slice(0, archived));
  saveLines(dataDir, TASK_HISTORY_FILE, lines.slice(archived));

  const history = must(loadTaskHistory(dataDir));
  assert.equal(history.entries.length, TASK_HISTORY_TOTAL_MAX);
  // The first task in the wrong place. A diff of the two long lists is too slow.
  assert.equal(history.entries.findIndex(({ label }, i) => label !== labels[extra + i]), -1);
  assert.deepEqual([history.archive.entries.length, history.recent.entries.length], [archived, TASK_HISTORY_MAX]);
});

test("a task in both files counts once, with the content of tasks.jsonl", (t) => {
  const dataDir = prepare(t);
  const old = { claude: [5, 0, 0, 0, 0] };
  const archive = [
    savedLine("same", T8), savedLine("cost", T8, old), savedLine("only-old", T8, old),
    // Two real tasks with one label and start. The copy leaves, the other task stays.
    savedLine("content", T8, { claude: [7, 0, 0, 0, 0] }), savedLine("content", T8),
    savedLine("end", T8, { ...old, end: T8 + 3000 }), savedLine("end", T8, { claude: [6, 0, 0, 0, 0], end: T8 + 2000 }),
    savedLine("any", T8, { ...old, end: T8 + 3000 }), savedLine("any", T8, { claude: [6, 0, 0, 0, 0], end: T8 + 3000 }),
  ];
  const recent = [
    savedLine("same", T8), savedLine("cost", T8), savedLine("content", T8),
    savedLine("end", T8, { end: T8 + 2000 }), savedLine("any", T8, { end: T8 + 2000 }),
    savedLine("pair", T8), savedLine("pair", T8),
  ];
  saveLines(dataDir, TASK_ARCHIVE_FILE, archive);
  saveLines(dataDir, TASK_HISTORY_FILE, recent);

  const { entries } = must(loadTaskHistory(dataDir));
  assert.deepEqual([...costsOf(entries)].sort(), [
    ["any", 1], ["any", 6], ["content", 1], ["content", 7], ["cost", 1], ["end", 1], ["end", 5],
    ["only-old", 5], ["pair", 1], ["pair", 1], ["same", 1],
  ]);
});

test("an exact copy matches before a changed copy, in any order of the file", (t) => {
  const dataDir = prepare(t);
  const exact = savedLine("B-1", T8);
  saveLines(dataDir, TASK_ARCHIVE_FILE, [
    exact,
    savedLine("B-1", T8, { claude: [2, 0, 0, 0, 0], end: T8 + 2000 }),
    savedLine("B-1", T8, { claude: [3, 0, 0, 0, 0] }),
  ]);
  saveLines(dataDir, TASK_HISTORY_FILE, [savedLine("B-1", T8, { claude: [9, 0, 0, 0, 0], end: T8 + 5000 }), exact]);
  assert.deepEqual(costsOf(must(loadTaskHistory(dataDir)).entries), [["B-1", 3], ["B-1", 1], ["B-1", 9]]);
});

test("model rows and their source do not hide the other task of an equal-end pair", (t) => {
  const dataDir = prepare(t);
  const copy = { claude: [2, 0, 0, 0, 0] };
  saveLines(dataDir, TASK_ARCHIVE_FILE, [savedLine("pair", T8), savedLine("pair", T8, copy)]);
  saveLines(dataDir, TASK_HISTORY_FILE, [savedLine("pair", T8, {
    ...copy, models: { claude: { "claude-fable-5-2": copy.claude } }, models_from: "days",
  })]);
  const { entries } = must(loadTaskHistory(dataDir));
  assert.deepEqual(entries.map(({ totals }) => totals.claude.weighted), [1, 4]);
});

test("a different order of tags and features does not hide the other task of an equal-end pair", (t) => {
  const dataDir = seeded(t);
  const other = savedLine("pair", T8);
  const cost = { claude: [2, 0, 0, 0, 0] };
  const archived = savedLine("pair", T8, { ...cost, tags: { repo: "alpha", type: "fix" }, features: { files: 2, churn: 10 } });
  const copy = savedLine("pair", T8, { ...cost, tags: { type: "fix", repo: "alpha" }, features: { churn: 10, files: 2 } });
  saveLines(dataDir, TASK_ARCHIVE_FILE, [other, archived]);
  saveLines(dataDir, TASK_HISTORY_FILE, [copy, ...historyLines("fill", TASK_HISTORY_MAX - 1)]);
  const pair = () => must(loadTaskHistory(dataDir)).entries.filter(({ label }) => label === "pair");
  assert.deepEqual(costsOf(pair()), [["pair", 1], ["pair", 2]]);
  assert.equal(must(freezeTasks(dataDir, NOW, true)).frozen, 1);
  const kept = pair();
  assert.deepEqual(costsOf(kept), [["pair", 1], ["pair", 2]]);
  assert.deepEqual(Object.keys(kept[1]!.tags), ["type", "repo"]);
  assert.deepEqual(Object.keys(kept[1]!.features), ["churn", "files"]);
});

test("an archive that cannot be read gives its error and no entry, and the tasks of tasks.jsonl count", (t) => {
  for (const [kind, expected, write] of refusedHistories(savedLine("A-1", T8), HISTORY_FILES[1])) {
    const dataDir = prepare(t);
    saveLines(dataDir, TASK_HISTORY_FILE, [savedLine("R-1", T8, { features: { Bad: 1 } })]);
    write(join(dataDir, TASK_ARCHIVE_FILE));

    const history = must(loadTaskHistory(dataDir));
    assert.equal(history.archiveError, expected, kind);
    assert.ok(isDeepStrictEqual(history.archive, EMPTY_FILE), `${kind}: archive must be empty`);
    assert.equal(history.featuresRefused, 1, kind);
    assert.equal(history.entries.length, 1, kind);
    assert.deepEqual(costsOf(history.entries), [["R-1", 1]], kind);
  }
});

test("a tasks.jsonl that cannot be read fails the load, also with a good archive", (t) => {
  for (const [kind, expected, write] of refusedHistories(savedLine("R-1", T8), HISTORY_FILES[0])) {
    const dataDir = prepare(t);
    saveLines(dataDir, TASK_ARCHIVE_FILE, [savedLine("A-1", T8)]);
    write(join(dataDir, TASK_HISTORY_FILE));
    const result = loadTaskHistory(dataDir);
    assert.ok(isDeepStrictEqual(result, { ok: false, error: { code: expected, file: TASK_HISTORY_FILE } }),
      `${kind}: expected ${expected} for ${TASK_HISTORY_FILE}`);
  }
});

for (const { name, lines } of HISTORY_FILES) {
  test(`${name} loads at its line cap and is refused, never cut, with one part more`, (t) => {
    const dataDir = prepare(t);
    const full = Array.from({ length: lines }, (_, i) => savedLine(`T-${i}`, T8));
    const last = savedLine("last", T8);
    const load = () => {
      const history = loadTaskHistory(dataDir);
      if (!history.ok) return history.error.code;
      return history.value.archiveError ?? history.value.entries.length;
    };
    saveLines(dataDir, name, full);
    assert.equal(load(), lines);
    writeFileSync(join(dataDir, name), full.join("\n"));
    assert.equal(load(), lines, "with no newline at the end");
    for (const [kind, body] of [
      ["one line over the cap", [...full, last]],
      ["blank lines before the last task", [...full.slice(0, 2), ...Array.from({ length: lines }, () => ""), last]],
      ["blank lines before a damaged line", [last, ...Array.from({ length: lines + 1 }, () => ""), "{bad"]],
    ] as const) {
      saveLines(dataDir, name, body);
      assert.equal(load(), "store_corrupt", kind);
    }
  });
}

test("a read with no lock misses no task that moves to the archive between the two file reads", (t) => {
  const dataDir = prepare(t);
  const [oldest, moved, newest] = [0, 1, 2].map((i) => savedLine(`T-${i}`, T8 + i * 1000));
  assert.ok(oldest !== undefined && moved !== undefined && newest !== undefined);
  saveLines(dataDir, TASK_ARCHIVE_FILE, [oldest]);
  saveLines(dataDir, TASK_HISTORY_FILE, [moved, newest]);
  const open = fs.openSync;
  let opened = 0;
  const spy = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (HISTORY_FILES.some(({ name }) => String(args[0]) === join(dataDir, name))) {
      opened += 1;
      if (opened === 2) {
        saveLines(dataDir, TASK_ARCHIVE_FILE, [oldest, moved]);
        saveLines(dataDir, TASK_HISTORY_FILE, [newest]);
      }
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(must(loadTaskHistory(dataDir)).entries.map(({ label }) => label), ["T-0", "T-1", "T-2"]);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a freeze with an archive writes only tasks.jsonl, keeps each task and does not freeze an archived task again", (t) => {
  const dataDir = prepare(t);
  const done = win({ label: "archived" });
  seed(dataDir, input([done, win({ label: "fresh", start: iso(T8 + HOUR), end: iso(T8 + 2 * HOUR) })]), [
    [T8, "claude", "-work-proj", [10, 0, 0, 0, 0]],
    [T8 + HOUR, "claude", "-work-proj", [20, 0, 0, 0, 0]],
  ]);
  const archive = saveLines(dataDir, TASK_ARCHIVE_FILE, [savedLine("old", T8 - HOUR), savedLine("archived", T8, { end: T8 + HOUR })]);
  const recent = saveLines(dataDir, TASK_HISTORY_FILE, [savedLine("kept", T8 - 2000)]);
  const before = readFileSync(archive, "utf8");

  const result = must(freezeTasks(dataDir, NOW, true));
  assert.partialDeepStrictEqual(result, { frozen: 1, total: 4 });
  assert.deepEqual(costsOf(result.history), [["old", 1], ["kept", 1], ["archived", 1], ["fresh", 20]]);
  assert.deepEqual(must(loadTaskHistory(dataDir)).entries, result.history);
  assert.equal(readFileSync(archive, "utf8"), before);
  assert.deepEqual(readFileSync(recent, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { label: string }).label), ["kept", "fresh"]);

  const second = must(freezeTasks(dataDir, NOW, true));
  assert.partialDeepStrictEqual(second, { frozen: 0, total: 4 });
  assert.deepEqual(second.history, result.history);
});

test("a window whose archived task is too old to count does not freeze again", (t) => {
  const dataDir = seeded(t);
  const newer = Array.from({ length: TASK_HISTORY_TOTAL_MAX - 1 }, (_, i) => savedLine(`T-${i}`, T8 + HOUR / 2));
  // A later sync moved the end of the window, so only its label and start match the saved task.
  saveLines(dataDir, TASK_ARCHIVE_FILE, [savedLine("B-1", T8, { end: T8 + HOUR / 4 }), ...newer]);
  const recent = saveLines(dataDir, TASK_HISTORY_FILE, [savedLine("last", T8 + HOUR / 2)]);
  const before = readFileSync(recent, "utf8");
  const result = must(freezeTasks(dataDir, FREEZE_NOW, true));
  assert.deepEqual([result.frozen, result.total], [0, TASK_HISTORY_TOTAL_MAX]);
  assert.equal(result.history.some(({ label }) => label === "B-1"), false);
  assert.ok(readFileSync(recent, "utf8") === before, "the file changed");
});

test("an idle freeze rewrites both files only after an unprotected task is more than 400 UTC days old", (t) => {
  for (const name of [TASK_ARCHIVE_FILE, TASK_HISTORY_FILE]) {
    const dataDir = prepare(t);
    const cutoff = Date.parse("2026-11-05T00:00:00Z") - 400 * 86_400_000;
    const rest = historyLines("kept", TASK_HISTORY_MAX, cutoff - 999);
    saveLines(dataDir, TASK_ARCHIVE_FILE, name === TASK_ARCHIVE_FILE ? [savedLine("old", cutoff - 1000), rest[0]!, rest[1]!] : rest.slice(0, 3));
    saveLines(dataDir, TASK_HISTORY_FILE, name === TASK_ARCHIVE_FILE ? rest.slice(2) : [savedLine("old", cutoff - 1000), ...rest.slice(3)]);
    const before = taskInodes(dataDir);
    assert.equal(must(freezeTasks(dataDir, NOW, true)).total, TASK_HISTORY_MAX + 1);
    assert.equal(must(freezeTasks(dataDir, NOW + 86_400_000, false)).total, TASK_HISTORY_MAX + 1);
    assert.deepEqual(taskInodes(dataDir), before);
    assert.equal(must(freezeTasks(dataDir, NOW + 86_400_000, true)).total, TASK_HISTORY_MAX);
    const { archive, recent } = must(loadTaskHistory(dataDir));
    assert.deepEqual([archive.entries.length, recent.entries.length],
      name === TASK_ARCHIVE_FILE ? [2, TASK_HISTORY_MAX - 2] : [3, TASK_HISTORY_MAX - 3]);
    assert.equal([...archive.entries, ...recent.entries].findIndex(({ label }, i) => label !== `kept-${i}`), -1,
      "index of the first wrong task");
    const after = taskInodes(dataDir);
    assert.ok(after.every((inode, i) => inode !== before[i]), "both files must be rewritten");
    assert.equal(must(freezeTasks(dataDir, NOW + 86_400_000, true)).total, TASK_HISTORY_MAX);
    assert.deepEqual(taskInodes(dataDir), after);
  }
});

test("a known limit after archive repair is that one equal-end task can hide the other", (t) => {
  const dataDir = prepare(t);
  const line = (cost: number): string => savedLine("pair", T8, { claude: [cost, 0, 0, 0, 0] });
  // The new copy froze while the archive was unreadable. After repair, there is no identity to tell the tasks apart.
  saveLines(dataDir, TASK_ARCHIVE_FILE, [line(10), line(20)]);
  saveLines(dataDir, TASK_HISTORY_FILE, [line(21)]);
  assert.deepEqual(costsOf(must(loadTaskHistory(dataDir)).entries), [["pair", 20], ["pair", 21]]);
});

for (const bad of ["{bad", '{"version":100}']) {
  test(`with an unreadable archive (${bad}) only the newest 5,000 tasks stay and an old due task causes no write`, (t) => {
    const dataDir = seeded(t);
    const archive = saveLines(dataDir, TASK_ARCHIVE_FILE, [bad]);
    const path = saveLines(dataDir, TASK_HISTORY_FILE, historyLines("older", TASK_HISTORY_MAX));
    const { frozen, total } = must(freezeTasks(dataDir, FREEZE_NOW, true));
    assert.deepEqual([frozen, total], [1, TASK_HISTORY_MAX]);
    assert.ok(readFileSync(archive, "utf8") === `${bad}\n`, "the unreadable archive changed");
    const { recent } = must(loadTaskHistory(dataDir));
    assert.deepEqual([recent.entries[0]?.label, recent.entries.at(-1)?.label], ["older-1", "B-1"]);
    must(sync(dataDir, input([win({ label: "due", start: iso(T8 - 2 * HOUR), end: iso(T8 - HOUR) })]), NOW));
    const inode = statSync(path).ino;
    assert.equal(must(freezeTasks(dataDir, NOW, true)).frozen, 0);
    assert.equal(statSync(path).ino, inode);
    assert.ok(readFileSync(archive, "utf8") === `${bad}\n`, "the unreadable archive changed");
  });
}

function rotationFixture(t: Parameters<typeof makeSandbox>[0]): string {
  const dataDir = seeded(t);
  saveLines(dataDir, TASK_HISTORY_FILE, historyLines("recent", TASK_HISTORY_MAX));
  const moved = win({ label: "moved", start: iso(T8 - 2 * HOUR), end: iso(T8 - 75 * 60_000) });
  must(sync(dataDir, input([win(), moved]), NOW));
  return dataDir;
}

test("two ended windows at either retention limit cannot trigger repeated writes", (t) => {
  for (const readable of [true, false]) {
    const dataDir = prepare(t);
    const end = T8 + HOUR;
    const offset = end - 1000;
    const archiveCount = readable ? TASK_HISTORY_TOTAL_MAX - TASK_HISTORY_MAX : 0;
    saveLines(dataDir, TASK_ARCHIVE_FILE, readable ? historyLines("archive", archiveCount, offset) : ["{bad"]);
    saveLines(dataDir, TASK_HISTORY_FILE, historyLines("recent", TASK_HISTORY_MAX, offset + archiveCount));
    seed(dataDir, input([win({ label: "first" }), win({ label: "second" })]), []);
    const inodes = taskInodes(dataDir);
    for (const nowMs of [NOW, NOW + HOUR]) {
      const { frozen, total } = must(freezeTasks(dataDir, nowMs, true));
      assert.deepEqual([frozen, total], [0, archiveCount + TASK_HISTORY_MAX]);
      assert.deepEqual(taskInodes(dataDir), inodes);
    }
  }
});

test("a full history drops only its oldest task when one new task enters a rotation", (t) => {
  const dataDir = seeded(t);
  const count = TASK_HISTORY_TOTAL_MAX - TASK_HISTORY_MAX;
  const lines = historyLines("archive", count, T8 - 2 * HOUR);
  saveLines(dataDir, TASK_ARCHIVE_FILE, lines);
  saveLines(dataDir, TASK_HISTORY_FILE, historyLines("recent", TASK_HISTORY_MAX));
  const { frozen, total, history } = must(freezeTasks(dataDir, NOW, true));
  assert.deepEqual([frozen, total, history[0]?.label, history.at(-1)?.label], [1, TASK_HISTORY_TOTAL_MAX, "archive-1", "B-1"]);
  const loaded = must(loadTaskHistory(dataDir));
  assert.equal(loaded.entries.length, history.length);
  assert.ok(loaded.entries.every((entry, i) => entry.label === history[i]?.label), "reloaded history differs");
});

function taggedLine(entry: TaskEntry): string {
  return savedLine(entry.label, entry.start, { end: entry.end, tags: entry.tags, claude: [entry.totals.claude.input, 0, 0, 0, 0] });
}

function taggedEntry(id: string, label: string, start: number, end: number, cost = 1): TaskEntry {
  return entry(label, null, cost, 0, { start, end, tags: { sample: id } });
}

function assertSamples(actual: readonly TaskEntry[], expected: readonly TaskEntry[], detail: string): void {
  const ids = (list: readonly TaskEntry[]): string => list.map((e) => e.tags["sample"]).sort().join(",");
  assert.equal(actual.length, expected.length, detail);
  assert.ok(ids(actual) === ids(expected), detail);
}

function seededInt(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * limit);
  };
}

test("seeded freeze passes keep pairs and retained tasks through stops, outage and repair", (t) => {
  let hidden = 0;
  for (const seed of [7, 31, 157, 617]) {
    const dataDir = prepare(t);
    const draw = seededInt(seed);
    const base = T8 - (2 + draw(96)) * HOUR;
    const at = (id: string, start: number, end: number, label = id): TaskEntry => taggedEntry(id, label, start, end);
    const put = (name: string, list: readonly TaskEntry[]): string => saveLines(dataDir, name, list.map(taggedLine));
    const cutoff = Math.floor(NOW / 86_400_000) * 86_400_000 - 400 * 86_400_000;
    const old = at("old", cutoff - HOUR, cutoff - 1);
    const pairA = at("a1", base - 10, base - 1, "a");
    const pairB = at("a2", pairA.start, base + TASK_HISTORY_MAX, "a");
    const equalA = at("e1", base - 10, base - 1, "equal");
    const equalB = at("e2", equalA.start, equalA.end, equalA.label);
    const splitA = at("b1", base, base + 1 + draw(50), "b");
    const splitB = at("b2", base, base + TASK_HISTORY_MAX - 2, "b");
    const saved = Array.from({ length: TASK_HISTORY_MAX - 3 }, (_, i) => at(`t${i}`, base, base + i + 1));
    const recent = [splitA, ...saved, splitB, pairB].sort((a, b) => a.end - b.end);
    const archive = [old, pairA, pairB, equalA, equalB];
    const keptArchive = [pairA, equalA, equalB];
    const boundary = recent[0]!;
    const tied = at("tied", boundary.start, boundary.end);
    const atLimit = planHistory({ recent, archive: [], fresh: [tied], nowMs: NOW, archiveReadable: false });
    assert.equal(atLimit.writeRecent, false, `seed ${seed}: a saved task wins at an equal end`);
    const moved = at("moved", base - 10, base - 2);
    const newest = at("newest", base, base + TASK_HISTORY_MAX + 1);
    const fresh = [moved, newest];
    const resume = (read: ReturnType<typeof readHistory>, available: readonly TaskEntry[]) => {
      const used = new Set(read.entries);
      return planHistory({ recent: read.recent.entries, archive: read.archive.entries.filter((e) => used.has(e)),
        fresh: available, nowMs: NOW, archiveReadable: read.archiveError === null });
    };
    const readHistory = () => must(loadTaskHistory(dataDir));
    put(TASK_HISTORY_FILE, recent);
    put(TASK_ARCHIVE_FILE, archive);
    const plan = resume(readHistory(), fresh);
    assert.deepEqual([plan.frozen, plan.writeRecent, plan.writeArchive], [2, true, true], `seed ${seed}: first write`);
    assert.equal(plan.recent.some(({ label }) => label === "a" || label === "b"), false, `seed ${seed}: pair split`);
    assert.equal(plan.archive.some(({ label }) => label === "old"), false, `seed ${seed}: expired task`);

    // Archive-first stop. An archived fresh task is not due again; the other window can leave.
    put(TASK_ARCHIVE_FILE, plan.archive);
    const stopped = readHistory();
    assertSamples(stopped.entries, [...recent, ...keptArchive, moved], `seed ${seed}: archive-first stop`);
    const stoppedIds = new Set(stopped.entries.map(({ label }) => label));
    const withdrawn = draw(2) === 0;
    const retry = resume(stopped, fresh.filter(({ label }) => !stoppedIds.has(label) && !withdrawn));
    if (retry.writeArchive) put(TASK_ARCHIVE_FILE, retry.archive);
    if (retry.writeRecent) put(TASK_HISTORY_FILE, retry.recent);
    const complete = must(loadTaskHistory(dataDir));
    assertSamples(complete.entries, [...stopped.entries, ...(withdrawn ? [] : [newest])], `seed ${seed}: retry`);
    const second = resume(complete, []);
    assert.deepEqual([second.writeRecent, second.writeArchive], [false, false], `seed ${seed}: second pass`);

    // A complete rewrite does not split pairs. Start the outage from that state.
    put(TASK_HISTORY_FILE, plan.recent);
    const archivePath = put(TASK_ARCHIVE_FILE, plan.archive);
    const text = readFileSync(archivePath, "utf8");
    writeFileSync(archivePath, "{bad\n");
    const outage = must(loadTaskHistory(dataDir));
    const outagePass = resume(outage, [pairB]);
    assert.deepEqual([outagePass.frozen, outagePass.writeRecent, outagePass.writeArchive], [1, true, false]);
    put(TASK_HISTORY_FILE, outagePass.recent);
    writeFileSync(archivePath, text);
    const expected = [...recent, ...keptArchive, ...fresh];
    assertSamples(readHistory().entries, expected, `seed ${seed}: exact copy at repair`);

    if (seed === 617) {
      // Only this same-end pair has a copy with a changed cost after an outage.
      const changed = taggedEntry("changed", equalB.label, equalB.start, equalB.end, 2);
      writeFileSync(archivePath, "{bad\n");
      const outageRetry = resume(readHistory(), [changed]);
      assert.equal(outageRetry.frozen, 1);
      put(TASK_HISTORY_FILE, outageRetry.recent);
      writeFileSync(archivePath, text);
      const repaired = readHistory().entries;
      assertSamples(repaired.filter(({ label }) => label !== "equal"),
        expected.filter(({ label }) => label !== "equal"), `seed ${seed}: unrelated repair tasks`);
      const group = repaired.filter(({ label }) => label === "equal");
      assert.equal(group.length, 2);
      assert.equal(group.filter((e) => e.tags["sample"] === "changed").length, 1);
      const other = group.find((e) => e.tags["sample"] !== "changed")?.tags["sample"];
      assert.ok(other === "e1" || other === "e2", "repair lost an unrelated task");
      if (other === "e2") hidden += 1;
    }

    // From the repaired state, a rotation stops after the archive write and then completes.
    put(TASK_HISTORY_FILE, outagePass.recent);
    writeFileSync(archivePath, text);
    const late = Array.from({ length: TASK_HISTORY_MAX + 1 - outagePass.recent.length }, (_, i) => at(`l${i}`, base, newest.end + 1 + i));
    const rewrite = resume(readHistory(), late);
    assert.deepEqual([rewrite.writeRecent, rewrite.writeArchive], [true, true], `seed ${seed}: rewrite after repair`);
    put(TASK_ARCHIVE_FILE, rewrite.archive);
    const stoppedRewrite = readHistory();
    assertSamples(stoppedRewrite.entries, expected, `seed ${seed}: stop after repair`);
    const completed = resume(stoppedRewrite, late);
    put(TASK_ARCHIVE_FILE, completed.archive);
    put(TASK_HISTORY_FILE, completed.recent);
    assertSamples(readHistory().entries, [...expected, ...late], `seed ${seed}: reload after repair`);
  }
  t.diagnostic(`Tasks hidden by an ambiguous changed copy after repair: ${hidden}`);
});

function taskInodes(dataDir: string): number[] {
  return HISTORY_FILES.map(({ name }) => fs.existsSync(join(dataDir, name)) ? statSync(join(dataDir, name)).ino : 0);
}

function failIo(): never {
  throw Object.assign(new Error("simulated I/O failure"), { code: "EIO" });
}

function preloadHistory(dataDir: string): NonNullable<FreezeOptions["preloaded"]> {
  return {
    history: must(loadTaskHistory(dataDir)),
    windows: must(loadTaskWindows(dataDir)),
    rows: must(loadBucketRows(dataDir, NOW)),
  };
}

function assertHistoryChanged(result: ReturnType<typeof freezeTasks>, file: string, dataDir: string): void {
  assert.equal(code(result), "history_changed");
  assert.ok(!result.ok);
  assert.equal(result.error.file, file);
  assert.equal(readdirSync(dataDir).some((name) => name.endsWith(".tmp")), false);
}

for (const { change, file, full } of [
  { change: "restore", file: TASK_ARCHIVE_FILE, full: true },
  { change: "replace", file: TASK_ARCHIVE_FILE, full: true },
  { change: "remove", file: TASK_ARCHIVE_FILE, full: true },
  { change: "repair", file: TASK_ARCHIVE_FILE, full: true },
  { change: "edit", file: TASK_HISTORY_FILE, full: true },
  { change: "replace", file: TASK_HISTORY_FILE, full: false },
] as const) {
  test(`a ${change} of ${file} after load stops a history write with ${full ? "full" : "room in"} tasks.jsonl`, (t) => {
    const dataDir = seeded(t);
    const recent = historyLines("recent", full ? TASK_HISTORY_MAX : 1);
    const recentPath = saveLines(dataDir, TASK_HISTORY_FILE, recent);
    const archivePath = join(dataDir, TASK_ARCHIVE_FILE);
    if (change === "repair") saveLines(dataDir, TASK_ARCHIVE_FILE, ["{bad"]);
    else if (change !== "restore") saveLines(dataDir, TASK_ARCHIVE_FILE, [savedLine("saved", T8 - 2 * HOUR)]);
    const preloaded = preloadHistory(dataDir);
    const path = join(dataDir, file);
    const restored = historyLines("restored", change === "restore" ? 10_000 : 1, T8 - 2 * HOUR);
    if (change === "remove") fs.unlinkSync(path);
    else if (change === "replace") {
      const replacement = saveLines(dataDir, "replacement", file === TASK_HISTORY_FILE ? recent : restored);
      fs.renameSync(replacement, path);
    } else if (change === "edit") writeFileSync(path, ` ${recent.join("\n")}\n`);
    else saveLines(dataDir, file, restored);

    const archiveBytes = () => fs.existsSync(archivePath) ? readFileSync(archivePath, "utf8") : null;
    const expectedArchive = archiveBytes();
    const expectedRecent = readFileSync(recentPath, "utf8");
    assertHistoryChanged(freezeTasks(dataDir, NOW, true, undefined, { preloaded }), file, dataDir);
    assert.ok(archiveBytes() === expectedArchive, "archive changed");
    assert.ok(readFileSync(recentPath, "utf8") === expectedRecent, "recent history changed");
    const retry = must(freezeTasks(dataDir, NOW, true));
    const archiveCount = change === "restore" ? 10_000 : change === "remove" ? 0 : 1;
    assert.deepEqual([retry.frozen, retry.total], [1, archiveCount + recent.length + 1]);
    assert.equal(must(loadTaskHistory(dataDir)).entries.length, retry.total);
  });
}

test("a restore just as the archive opens still stops the history write", (t) => {
  const dataDir = seeded(t);
  const path = join(dataDir, TASK_ARCHIVE_FILE);
  const open = fs.openSync;
  let restored = false;
  const spy = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    if (args[0] === path && !restored) {
      restored = true;
      saveLines(dataDir, TASK_ARCHIVE_FILE, [savedLine("restored", T8)]);
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    const preloaded = preloadHistory(dataDir);
    assert.equal(preloaded.history.archive.entries.length, 1);
    assertHistoryChanged(freezeTasks(dataDir, NOW, true, undefined, { preloaded }), TASK_ARCHIVE_FILE, dataDir);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const failure of ["load", "write", "both"] as const) {
  test(`an archive stat error at ${failure} stops a history write`, (t) => {
    const dataDir = seeded(t);
    const path = join(dataDir, TASK_ARCHIVE_FILE);
    const lstat = fs.lstatSync;
    let phase: "load" | "write" = "load";
    const spy = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstat>) => {
      if (args[0] === path && (failure === "both" || failure === phase)) failIo();
      return lstat(...args);
    });
    syncBuiltinESMExports();
    try {
      const preloaded = preloadHistory(dataDir);
      phase = "write";
      assertHistoryChanged(freezeTasks(dataDir, NOW, true, undefined, { preloaded }), TASK_ARCHIVE_FILE, dataDir);
    } finally {
      spy.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test("a pass with no history write can finish after a history file changes", (t) => {
  const dataDir = prepare(t);
  const preloaded = preloadHistory(dataDir);
  const path = saveLines(dataDir, TASK_ARCHIVE_FILE, [savedLine("restored", T8)]);
  const before = readFileSync(path, "utf8");
  assert.equal(must(freezeTasks(dataDir, NOW, true, undefined, { preloaded })).frozen, 0);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(fs.existsSync(join(dataDir, TASK_HISTORY_FILE)), false);
});

test("a recent edit after the archive rename stops the second rename and the retry counts each task once", (t) => {
  const dataDir = rotationFixture(t);
  const path = join(dataDir, TASK_HISTORY_FILE);
  const userText = ` ${readFileSync(path, "utf8")}`;
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  const lock = must(acquireLock(join(dataDir, "collect.lock"), deps));
  let edited = false;
  const slow = { ...deps, suffix: () => {
    if (!edited && fs.existsSync(join(dataDir, TASK_ARCHIVE_FILE))) {
      writeFileSync(path, userText);
      edited = true;
    }
    return deps.suffix();
  } };
  try {
    assertHistoryChanged(freezeTasks(dataDir, NOW, true, slow, { lock }), TASK_HISTORY_FILE, dataDir);
    assert.ok(readFileSync(path, "utf8") === userText, "recent edit was lost");
  } finally {
    must(releaseLock(lock, deps));
  }
  const stopped = must(loadTaskHistory(dataDir));
  assert.deepEqual([stopped.recent.entries.length, stopped.archive.entries.length, stopped.entries.length],
    [TASK_HISTORY_MAX, 1002, TASK_HISTORY_MAX + 1]);
  assert.equal(new Set(stopped.entries.map(({ label }) => label)).size, stopped.entries.length);
  const retry = must(freezeTasks(dataDir, NOW, true));
  assert.deepEqual([retry.frozen, retry.total], [1, TASK_HISTORY_MAX + 2]);
  const complete = must(loadTaskHistory(dataDir));
  assert.equal(complete.recent.entries.length + complete.archive.entries.length, retry.total);
  assert.equal(new Set(complete.entries.map(({ label }) => label)).size, retry.total);
});

for (const { name, bytes } of HISTORY_FILES) {
  test(`a rotation that would exceed the byte cap of ${name} stages neither file`, (t) => {
    const dataDir = rotationFixture(t);
    const before = taskInodes(dataDir);
    const marker = name === TASK_ARCHIVE_FILE ? '"label":"moved"' : '"label":"B-1"';
    // The largest valid lines fit. Simulate an extra byte without a huge fixture.
    const size = Buffer.byteLength;
    const spy = t.mock.method(Buffer, "byteLength", (...args: Parameters<typeof size>) => {
      const [text] = args;
      return typeof text === "string" && text.includes(marker) ? bytes + 1 : size(...args);
    });
    const deps = { ...defaultDeps(), suffix: () => assert.fail("unexpected temp file") };
    try {
      const result = freezeTasks(dataDir, NOW, true, deps);
      assert.ok(!result.ok);
      assert.deepEqual(result.error, { code: "internal_error", file: name });
    } finally {
      spy.mock.restore();
    }
    assert.deepEqual(taskInodes(dataDir), before);
  });

  test(`a failure to stage ${name} keeps both files and leaves no temp file`, (t) => {
    const dataDir = rotationFixture(t);
    saveLines(dataDir, TASK_ARCHIVE_FILE, [savedLine("saved", T8 - HOUR)]);
    const before = taskInodes(dataDir);
    const open = fs.openSync;
    const spy = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      if (String(args[0]).startsWith(join(dataDir, `.${name}.`))) failIo();
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      const result = freezeTasks(dataDir, NOW, true);
      assert.ok(!result.ok);
      assert.deepEqual(result.error, { code: "internal_error", file: name });
    } finally {
      spy.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(taskInodes(dataDir), before);
    assert.equal(readdirSync(dataDir).some((entry) => entry.endsWith(".tmp")), false);
  });
}

for (const point of ["archive rename", "folder sync", "recent rename", "first stage lock", "second rename lock"] as const) {
  test(`a stop at ${point} leaves recent bytes intact before a retry`, (t) => {
    const dataDir = rotationFixture(t);
    const archivePath = saveLines(dataDir, TASK_ARCHIVE_FILE, [savedLine("saved", T8 - HOUR)]);
    const archiveBytes = readFileSync(archivePath, "utf8");
    const path = join(dataDir, TASK_HISTORY_FILE);
    const lockDeps = { ...defaultDeps(), nowMs: () => NOW };
    const lock = must(acquireLock(join(dataDir, "collect.lock"), lockDeps));
    const rival = { ...lockDeps, nowMs: () => NOW + LOCK_STALE_MS + 1 };
    let replacement: typeof lock | undefined;
    const takeOver = (): void => { replacement = must(acquireLock(lock.path, rival)); };
    const deps = point === "first stage lock" ? { ...lockDeps, suffix: () => {
      if (replacement === undefined) takeOver();
      return lockDeps.suffix();
    } } : lockDeps;
    const rename = fs.renameSync;
    const fsync = fs.fsyncSync;
    const renames = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
      if (args[1] === join(dataDir, TASK_ARCHIVE_FILE) && point === "archive rename") failIo();
      if (args[1] === path && point === "recent rename") failIo();
      return rename(...args);
    });
    const syncs = t.mock.method(fs, "fsyncSync", (fd: number) => {
      if (fs.fstatSync(fd).isDirectory()) {
        if (point === "folder sync") failIo();
        if (point === "second rename lock") takeOver();
      }
      return fsync(fd);
    });
    const before = readFileSync(path, "utf8");
    const beforeArchive = point === "archive rename" || point === "first stage lock";
    syncBuiltinESMExports();
    try {
      const result = freezeTasks(dataDir, NOW, true, deps, { lock });
      assert.equal(code(result), replacement === undefined ? "internal_error" : "lock_held");
    } finally {
      renames.mock.restore();
      syncs.mock.restore();
      syncBuiltinESMExports();
      if (replacement !== undefined) must(releaseLock(replacement, rival));
      else must(releaseLock(lock, lockDeps));
    }
    assert.ok(readFileSync(path, "utf8") === before, "recent bytes changed");
    assert.equal(readFileSync(archivePath, "utf8") === archiveBytes, beforeArchive, "archive bytes");
    assert.equal(readdirSync(dataDir).some((name) => name.startsWith(".tasks")), false);
    const stopped = must(loadTaskHistory(dataDir));
    assert.equal(stopped.entries.length, TASK_HISTORY_MAX + (beforeArchive ? 1 : 2));
    assert.equal(stopped.entries.some(({ label }) => label === "moved"), !beforeArchive);
    const retry = must(freezeTasks(dataDir, NOW, true));
    assert.deepEqual([retry.frozen, retry.total], [beforeArchive ? 2 : 1, TASK_HISTORY_MAX + 3]);
    const finished = must(loadTaskHistory(dataDir));
    assert.equal(finished.entries.length, TASK_HISTORY_MAX + 3);
    assert.equal(finished.archive.entries.length + finished.recent.entries.length, finished.entries.length);
    const inodes = taskInodes(dataDir);
    assert.equal(must(freezeTasks(dataDir, NOW, true)).frozen, 0);
    assert.deepEqual(taskInodes(dataDir), inodes);
  });
}

test("a takeover during the second lock refresh keeps the new holder's task and lock", (t) => {
  const dataDir = rotationFixture(t);
  const deps = { ...defaultDeps(), nowMs: () => NOW };
  const lock = must(acquireLock(join(dataDir, "collect.lock"), deps));
  const rival = { ...deps, nowMs: () => NOW + LOCK_STALE_MS + 1 };
  let replacement: typeof lock | undefined;
  // After the archive rename, the old holder must stage its next lock refresh.
  const slow = { ...deps, suffix: () => {
    if (replacement === undefined && fs.existsSync(join(dataDir, TASK_ARCHIVE_FILE))) {
      replacement = must(acquireLock(lock.path, rival));
      const extraWindows = [window({ label: "rival" })];
      must(freezeTasks(dataDir, NOW, true, rival, { lock: replacement, extraWindows }));
    }
    return deps.suffix();
  } };
  try {
    const result = freezeTasks(dataDir, NOW, true, slow, { lock });
    assert.equal(code(result), "lock_held");
    assert.ok(replacement !== undefined);
    const history = must(loadTaskHistory(dataDir));
    assert.equal(history.entries.length, TASK_HISTORY_MAX + 3);
    assert.ok(history.entries.some(({ label }) => label === "rival"));
    assert.equal(readdirSync(dataDir).some((name) => name.endsWith(".tmp")), false);
  } finally {
    if (replacement !== undefined) assert.ok(must(releaseLock(replacement, rival)));
    else must(releaseLock(lock, deps));
  }
});

test("a second rotation can stop after its archive rename without losing tasks from either pass", (t) => {
  const dataDir = rotationFixture(t);
  const first = must(freezeTasks(dataDir, NOW, true));
  const path = join(dataDir, TASK_HISTORY_FILE);
  const text = readFileSync(path, "utf8").trimEnd().split("\n");
  saveLines(dataDir, TASK_HISTORY_FILE, [...text, ...historyLines("more", TASK_HISTORY_MAX - text.length)]);
  must(sync(dataDir, input([win({ label: "last" })]), NOW));

  const rename = fs.renameSync;
  const recentRename = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    if (args[1] === path) failIo();
    return rename(...args);
  });
  const before = readFileSync(path, "utf8");
  syncBuiltinESMExports();
  try {
    const result = freezeTasks(dataDir, NOW, true);
    assert.equal(result.ok, false);
    if (!result.ok) assert.deepEqual(result.error, { code: "internal_error", file: TASK_HISTORY_FILE });
  } finally {
    recentRename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(readFileSync(path, "utf8") === before, "recent bytes changed");
  assert.equal(readdirSync(dataDir).some((name) => name.endsWith(".tmp")), false, "a temp file stays");
  const retry = must(freezeTasks(dataDir, NOW, true));
  assert.deepEqual([retry.frozen, retry.total], [1, first.total + TASK_HISTORY_MAX - text.length + 1]);
  const labels = new Set(retry.history.map(({ label }) => label));
  assert.equal(labels.size, retry.total);
  assert.ok(first.history.every(({ label }) => labels.has(label)), "the second rotation lost a task from the first");
});

// ---------------------------------------------------------------------------
// A parent folder and a sibling that extends its name
// ---------------------------------------------------------------------------

// Invented rows. Window L-P is on folder p1, window L-S on folder p1-x. Both
// folders make keys that start with the same text, so the key of the sibling
// also looks like a sub folder of p1.
const SIBLING_ROWS: ReadonlyArray<readonly [number, Provider, string, readonly number[]]> = [
  [T8 + 15 * 60_000, "claude", "-work-p1", [100, 0, 0, 0, 0]],
  [T8 + 15 * 60_000, "claude", "-work-p1-x", [10, 0, 0, 0, 0]],
  [T8 + 15 * 60_000, "claude", "-work-p1-x-sub", [1, 0, 0, 0, 0]],
  [T8 + 15 * 60_000, "claude", "-work-p1-sub", [1000, 0, 0, 0, 0]],
];

function siblingWindows(): string {
  return input([
    win({ label: "L-P", match: { folders: ["/work/p1"] } }),
    win({ label: "L-S", match: { folders: ["/work/p1-x"] } }),
  ]);
}

test("TP-7: a parent folder and a sibling that extends its name each keep their own rows; a real sub folder goes to its parent", (t) => {
  const dataDir = prepare(t);
  seed(dataDir, siblingWindows(), SIBLING_ROWS);
  must(freezeTasks(dataDir, NOW, true));
  const history = must(loadTaskHistory(dataDir)).entries;
  // L-P: its own folder and the sub folder p1/sub. L-S: its own folder and the sub folder p1-x/sub.
  assert.deepEqual(
    history.map((e) => [e.label, e.totals.claude.input, e.shared]),
    [
      ["L-P", 1100, false],
      ["L-S", 11, false],
    ],
  );
});

test("TP-7: a frozen row keeps its stored value when the folder rule would give another", (t) => {
  const dataDir = prepare(t);
  // The row of L-P as an earlier build froze it: the sibling rows were split into it.
  const frozen = JSON.stringify({
    version: 1,
    label: "L-P",
    tags: { type: "feature" },
    start: T8,
    end: T8 + HOUR,
    shared: true,
    claude: [1105, 0, 0, 0, 0],
    codex: [0, 0, 0, 0, 0],
  });
  writeFileSync(join(dataDir, TASK_HISTORY_FILE), `${frozen}\n`, { mode: 0o600 });
  seed(dataDir, siblingWindows(), SIBLING_ROWS);
  assert.partialDeepStrictEqual(must(freezeTasks(dataDir, NOW, true)), { frozen: 1, total: 2 });
  const lines = readFileSync(join(dataDir, TASK_HISTORY_FILE), "utf8").trim().split("\n");
  const stored = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
  assert.equal(stored["label"], "L-P");
  assert.deepEqual(stored["claude"], [1105, 0, 0, 0, 0]);
  assert.equal(stored["shared"], true);
  const history = must(loadTaskHistory(dataDir)).entries;
  assert.deepEqual(history.map((e) => [e.label, e.totals.claude.input]), [["L-P", 1105], ["L-S", 11]]);
});

// ---------------------------------------------------------------------------
// Features in the store files
// ---------------------------------------------------------------------------

const STORED_FEATURES = { issue_bytes: 1234, churn: 0.123457, files: 0, commits: 1e12 };

test("TP-1: features survive sync, the window file, the freeze, the history file and a reload", (t) => {
  const dataDir = prepare(t);
  const features = { issue_bytes: 1234, churn: 0.1234567, files: 0, commits: 1e12 };
  seed(dataDir, input([win({ features })], [{ key: "B-9", tags: { type: "bug" }, features }]), [
    [T8 + 15 * 60_000, "claude", "-work-proj", [10, 0, 0, 0, 0]],
  ]);
  const stored = must(loadTaskWindows(dataDir));
  assert.deepEqual(stored.windows[0]?.features, STORED_FEATURES);
  assert.deepEqual(stored.open[0]?.features, STORED_FEATURES);
  assert.equal(stored.featuresRefused, 0);

  assert.partialDeepStrictEqual(must(freezeTasks(dataDir, NOW, true)), { frozen: 1, total: 1 });
  const text = readFileSync(join(dataDir, TASK_HISTORY_FILE), "utf8");
  assert.ok(text.includes('"churn":0.123457'), "six decimal places are in the file");
  assert.ok(!text.includes("0.1234567"), "a seventh decimal place is in the file");
  const history = must(loadTaskHistory(dataDir));
  assert.deepEqual(only(history.entries).features, STORED_FEATURES);
  assert.equal(history.featuresRefused, 0);
});

test("TP-2: old lines and old window files without features read back with empty features", (t) => {
  const dataDir = prepare(t);
  const oldLine = {
    version: 1,
    label: "B-1",
    tags: { type: "bug" },
    start: T8,
    end: T8 + HOUR,
    shared: false,
    claude: [1, 0, 0, 0, 0],
    codex: [0, 0, 0, 0, 0],
  };
  writeFileSync(join(dataDir, TASK_HISTORY_FILE), `${JSON.stringify(oldLine)}\n`, { mode: 0o600 });
  const oldWindow = { label: "B-1", tags: {}, start: T8, end: null, folderKeys: ["-work-proj"] };
  writeFileSync(
    join(dataDir, TASK_WINDOWS_FILE),
    JSON.stringify({ version: 1, windows: [oldWindow], open: [{ key: "B-9", tags: {} }] }),
    { mode: 0o600 },
  );
  const history = must(loadTaskHistory(dataDir));
  assert.deepEqual(only(history.entries).features, {});
  assert.equal(history.featuresRefused, 0);
  const stored = must(loadTaskWindows(dataDir));
  assert.deepEqual(stored.windows[0]?.features, {});
  assert.deepEqual(stored.open[0]?.features, {});
  assert.equal(stored.featuresRefused, 0);
});

test("TP-42: a stored task line with a bad feature loads, keeps its row, and counts the feature", (t) => {
  const dataDir = prepare(t);
  const line = (label: string, features: unknown): string =>
    JSON.stringify({
      version: 1,
      label,
      tags: {},
      start: T8,
      end: T8 + HOUR,
      shared: false,
      claude: [1, 0, 0, 0, 0],
      codex: [0, 0, 0, 0, 0],
      features,
    });
  const lines = [
    line("B-1", { issue_bytes: 5, Bad: 1, churn: -3, elapsed_hours: 2 }),
    line("B-2", [1, 2]),
    line("B-3", { files: 4 }),
  ];
  writeFileSync(join(dataDir, TASK_HISTORY_FILE), `${lines.join("\n")}\n`, { mode: 0o600 });
  const history = must(loadTaskHistory(dataDir));
  assert.deepEqual(
    history.entries.map((e) => [e.label, e.totals.claude.input, e.features]),
    [
      ["B-1", 1, { issue_bytes: 5 }],
      ["B-2", 1, {}],
      ["B-3", 1, { files: 4 }],
    ],
  );
  // Three bad features in the first line, and one bad features value in the second.
  assert.equal(history.featuresRefused, 4);
});

test("TP-56: a stored task line with the feature spent loads, counts one refused feature, and keeps its other features", (t) => {
  const dataDir = prepare(t);
  const stored = {
    version: 1,
    label: "B-1",
    tags: {},
    start: T8,
    end: T8 + HOUR,
    shared: false,
    claude: [1, 0, 0, 0, 0],
    codex: [0, 0, 0, 0, 0],
    features: { spent: 5, files: 4, churn: 2 },
  };
  writeFileSync(join(dataDir, TASK_HISTORY_FILE), `${JSON.stringify(stored)}\n`, { mode: 0o600 });
  const history = must(loadTaskHistory(dataDir));
  assert.deepEqual(history.entries.map((e) => [e.label, e.features]), [["B-1", { churn: 2, files: 4 }]]);
  assert.equal(history.featuresRefused, 1);
});

test("TP-42: a stored window or open item with a bad feature loads and counts the feature", (t) => {
  const dataDir = prepare(t);
  const storedWindow = { label: "B-1", tags: {}, start: T8, end: null, folderKeys: ["-work-proj"], features: { files: 2, Bad: 1 } };
  const storedItem = { key: "B-9", tags: {}, features: { churn: -1, commits: 3 } };
  writeFileSync(join(dataDir, TASK_WINDOWS_FILE), JSON.stringify({ version: 1, windows: [storedWindow], open: [storedItem] }), {
    mode: 0o600,
  });
  const stored = must(loadTaskWindows(dataDir));
  assert.deepEqual(stored.windows[0]?.features, { files: 2 });
  assert.deepEqual(stored.open[0]?.features, { commits: 3 });
  assert.equal(stored.featuresRefused, 2);
});

// The worst case of the history file. Each field of a line has the largest size
// that the readers accept. The fixture and the computed worst case are both built
// from these constants.
const WORST_COUNT = Number.MAX_SAFE_INTEGER;
// "false" is one character longer than "true".
const WORST_SHARED = false;
// A label, a tag key and a tag value.
const WORST_LABEL_CHARS = 64;
// An epoch time in milliseconds.
const WORST_TIME_DIGITS = 13;
// The longest text that a feature value takes after the rounding to six decimal
// places: 17 digits and a point.
const WORST_FEATURE_VALUE = 140737488355.12344;
const WORST_FEATURE_VALUE_CHARS = 18;
const WORST_COLUMNS = Array.from({ length: Object.keys(ZERO).length }, () => WORST_COUNT);
const WORST_TAGS: Tags = Object.fromEntries(
  Array.from({ length: MAX_TAGS }, (_, i) => [`${"k".repeat(WORST_LABEL_CHARS - 1)}${i}`, "v".repeat(WORST_LABEL_CHARS)]),
);
const WORST_FEATURES: Features = Object.fromEntries(
  Array.from({ length: MAX_FEATURES }, (_, i) => [
    `${"a".repeat(FEATURE_NAME_MAX - 2)}${String(i + 1).padStart(2, "0")}`,
    WORST_FEATURE_VALUE,
  ]),
);
const OLD_START = Date.parse("2026-10-26T00:00:00Z");

function worstLabel(i: number): string {
  return `${"L".repeat(WORST_LABEL_CHARS - 5)}${String(i).padStart(5, "0")}`;
}

function worstLine(label: string, start: number): string {
  return JSON.stringify({
    version: 1,
    label,
    tags: WORST_TAGS,
    start,
    end: start + 1000,
    shared: WORST_SHARED,
    claude: WORST_COLUMNS,
    codex: WORST_COLUMNS,
    proxy: WORST_COLUMNS,
    kimi: WORST_COLUMNS,
    features: WORST_FEATURES,
  });
}

// Every line has the same size, so the file is the line size times the line cap.
const WORST_LINE_BYTES = Buffer.byteLength(worstLine(worstLabel(0), 10 ** (WORST_TIME_DIGITS - 1)), "utf8") + 1;
const TASK_LINE_MAX_BYTES = 2516;

test("a maximal task line keeps the highest cost model, with ties by name", (t) => {
  const model = (suffix: string) => `claude-opus-4-1-${suffix}`.padEnd(64, "x");
  const high = 10 ** 15;
  const low = 10 ** 14;
  const counts = (count: number) => Array<number>(5).fill(count);
  const cheaper = Array.from({ length: 18 }, (_, i): SeedRow => [T8, "claude", "-work-w0", counts(low), model(`a${i}`)]);
  for (const tie of [false, true]) {
    const dataDir = prepare(t);
    const runnerUp = tie ? high : low;
    seed(dataDir, input([worstWindows()[0]]), [
      [T8, "claude", "-work-w0", counts(high), model("z")],
      [T8, "claude", "-work-w0", counts(runnerUp), model("y")],
      ...cheaper,
      [T8, "claude", "-work-w0", counts(WORST_COUNT - high - runnerUp - cheaper.length * low), "other"],
      [T8, "codex", "-work-w0", counts(high), "ordinary-".padEnd(64, "x")],
      [T8, "codex", "-work-w0", counts(WORST_COUNT - high), "other"],
      [T8, "proxy", "-work-w0", WORST_COLUMNS, "kimi-k3.1-pro"],
    ]);
    const frozen = only(must(freezeTasks(dataDir, NOW, true)).history);
    const text = readFileSync(join(dataDir, TASK_HISTORY_FILE), "utf8");
    assert.ok(Buffer.byteLength(text) <= TASK_LINE_MAX_BYTES);
    assert.deepEqual(assertHistoryFormat012(text), [worstLabel(10_000)]);
    assert.deepEqual(frozen.models, { claude: new Map([[model(tie ? "y" : "z"), counts(high)]]), codex: new Map() });
    assert.deepEqual(only(must(loadTaskHistory(dataDir)).entries), frozen);
  }
});

// The longest time text that the sync input takes: nine decimals and an offset.
function longestTime(ms: number): string {
  return `${iso(ms).slice(0, -1)}000000+00:00`;
}

// The windows of the worst case, as they arrive in a sync.
function worstWindows(): Array<Record<string, unknown>> {
  return Array.from({ length: SYNC_MAX_WINDOWS }, (_, i) =>
    win({
      label: worstLabel(10_000 + i),
      start: longestTime(T8),
      end: longestTime(T8 + HOUR),
      match: { folders: [`/work/w${i}`] },
      tags: WORST_TAGS,
      features: WORST_FEATURES,
    }),
  );
}

test("the worst-case constants are the largest values that the readers accept", () => {
  assert.ok(isLabel("x".repeat(WORST_LABEL_CHARS)));
  assert.equal(isLabel("x".repeat(WORST_LABEL_CHARS + 1)), false);
  const names = Object.keys(WORST_FEATURES);
  assert.equal(names.length, MAX_FEATURES);
  assert.ok(names.every((name) => name.length === FEATURE_NAME_MAX && isFeatureName(name)));
  assert.equal(isFeatureName(`${names[0]}a`), false);
  assert.deepEqual(sanitizeFeature(WORST_FEATURE_VALUE), { ok: true, value: WORST_FEATURE_VALUE });
  assert.equal(JSON.stringify(WORST_FEATURE_VALUE).length, WORST_FEATURE_VALUE_CHARS);
  assert.ok(isCount(WORST_COUNT));
  assert.equal(isCount(WORST_COUNT + 1), false);
  assert.equal(String(OLD_START).length, WORST_TIME_DIGITS);
  assert.equal(String(NOW).length, WORST_TIME_DIGITS);
});

// The 500 windows that freeze now arrive in a sync. The body test below checks
// that sync against its limit.
const IO_SANITY_MS = 10_000;

test("rotation keeps both files private and within their caps with maximal saved lines", (t) => {
  const dataDir = seeded(t);
  const lines = Array.from({ length: TASK_HISTORY_TOTAL_MAX }, (_, i) => worstLine(worstLabel(i), OLD_START + i));
  const archive = saveLines(dataDir, TASK_ARCHIVE_FILE, lines.slice(0, -TASK_HISTORY_MAX));
  const recent = saveLines(dataDir, TASK_HISTORY_FILE, lines.slice(-TASK_HISTORY_MAX));
  assert.equal(must(freezeTasks(dataDir, NOW, true)).total, TASK_HISTORY_TOTAL_MAX);
  const loaded = must(loadTaskHistory(dataDir));
  assert.equal(loaded.archiveError, null);
  assert.equal(loaded.archive.entries.length, TASK_HISTORY_TOTAL_MAX - TASK_HISTORY_KEEP);
  assert.equal(loaded.recent.entries.length, TASK_HISTORY_KEEP);
  assert.ok(TASK_LINE_MAX_BYTES * TASK_HISTORY_TOTAL_MAX <= FILE_CAPS.tasksArchive);
  const recentStat = statSync(recent);
  const archiveStat = statSync(archive);
  assert.equal(archiveStat.size, (TASK_HISTORY_TOTAL_MAX - TASK_HISTORY_KEEP) * WORST_LINE_BYTES);
  assert.ok(recentStat.size <= FILE_CAPS.tasks);
  assert.deepEqual([archiveStat.mode & 0o777, recentStat.mode & 0o777], [0o600, 0o600]);
});

test("a worst-case history at 5000 lines stays under the byte cap and reads back", (t) => {
  const dataDir = prepare(t);
  // 4500 old lines, in the shape of the file, and 500 windows that freeze now.
  const lines: string[] = [];
  for (let i = 0; i < TASK_HISTORY_MAX - SYNC_MAX_WINDOWS; i += 1) lines.push(worstLine(worstLabel(i), OLD_START + i * 2000));
  const path = join(dataDir, TASK_HISTORY_FILE);
  writeFileSync(path, `${lines.join("\n")}\n`, { mode: 0o600 });
  const rows: SeedRow[] = Array.from({ length: SYNC_MAX_WINDOWS }, (_, i) => i).flatMap(
    (i) => (["claude", "codex", "proxy"] as const).map((route) => [T8 + SLOT_MS, route, `-work-w${i}`, WORST_COLUMNS, "kimi-k3.1-pro"]),
  );
  seed(dataDir, input(worstWindows()), rows, 2);

  const freezeStart = performance.now();
  const result = must(freezeTasks(dataDir, NOW, true));
  const freezeMs = performance.now() - freezeStart;
  assert.equal(result.frozen, SYNC_MAX_WINDOWS);
  assert.equal(result.total, TASK_HISTORY_MAX);

  const size = statSync(path).size;
  assert.ok(size <= FILE_CAPS.tasks, `the file has ${size} bytes`);
  assert.ok(size > TASK_HISTORY_MAX * WORST_LINE_BYTES, "the new rows take more bytes");
  const text = readFileSync(path, "utf8");
  assert.equal(assertHistoryFormat012(text).length, 5_000);
  const written = text.split("\n").filter((line) => line !== "");
  assert.equal(written.findIndex((line) => Buffer.byteLength(line, "utf8") + 1 > TASK_LINE_MAX_BYTES), -1,
    "index of the first line above the byte cap");

  const loadStart = performance.now();
  const history = must(loadTaskHistory(dataDir));
  const loadMs = performance.now() - loadStart;
  t.diagnostic(`Freeze and write ${TASK_HISTORY_MAX} history lines (${size} bytes): ${freezeMs.toFixed(3)} ms`);
  t.diagnostic(`Load ${TASK_HISTORY_MAX} history lines (${size} bytes): ${loadMs.toFixed(3)} ms`);
  assert.ok(Math.max(freezeMs, loadMs) < IO_SANITY_MS);
  assert.equal(history.entries.length, TASK_HISTORY_MAX);
  assert.equal(history.featuresRefused, 0);
  assert.ok(history.entries.every((e) => Object.keys(e.features).length === MAX_FEATURES));
  assert.deepEqual(history.entries[TASK_HISTORY_MAX - 1]?.features, WORST_FEATURES);
});

test("attribution at the made-window cap keeps each covered row on one window", (t) => {
  const start = Date.UTC(2026, 9, 1);
  const slots = (Date.UTC(2026, 11, 1) - start) / SLOT_MS;
  for (const count of [1, 4]) {
    const folderKeys = Array.from({ length: count }, (_, i) => `-work-proj-${i}`);
    const rows = Array.from({ length: slots }, (_, i) => start + i * SLOT_MS).flatMap((at) =>
      folderKeys.flatMap((key) => [row(at, key, { input: 1 }), row(at, key, { input: 2 }, "codex")]));
    const windows = Array.from({ length: MADE_RECORDS_MAX }, (_, i) => {
      const at = start + Math.floor(i * slots / MADE_RECORDS_MAX) * SLOT_MS;
      const folderTimes = new Map(folderKeys.map((key) => [key, { start: at, end: at + SLOT_MS }]));
      return window({ label: `made:${at.toString(36)}`, start: at, end: at + SLOT_MS, folderKeys, folderTimes, tags: { made: "1" } });
    });
    const measureStart = performance.now();
    const usage = attribute(windows, rows, undefined, new Map());
    const elapsed = performance.now() - measureStart;
    t.diagnostic(`Attribute ${windows.length} made windows and ${rows.length} rows on ${count} folders: ${elapsed.toFixed(3)} ms`);
    assert.ok(elapsed < IO_SANITY_MS);
    assert.equal(usage.length, MADE_RECORDS_MAX);
    assert.ok(usage.every(({ totals, shared }) => totals.claude.input === count && totals.codex.input === 2 * count && !shared));
  }
});

// The body holds windows only. Open items add to a real sync, and the room that
// they have under the limit is a stated limit, not a case that this test checks.
test("the sync body of the worst-case windows, with no open items, stays within the sync limit, and every window keeps all its features", () => {
  const body = input(worstWindows());
  const size = Buffer.byteLength(body, "utf8");
  assert.ok(size <= SYNC_MAX_BYTES, `the body has ${size} bytes`);
  const parsed = must(parseSyncInput(body, NOW));
  assert.equal(parsed.windows.length, SYNC_MAX_WINDOWS);
  assert.deepEqual(parsed.refused, { windows: 0, open: 0, features: 0 });
  assert.ok(parsed.windows.every((w) => Object.keys(w.features).length === MAX_FEATURES));
});

// ---------------------------------------------------------------------------
// Shares (B3)
// ---------------------------------------------------------------------------

function ready(perPctWeighted: number): Calibration {
  return { ready: true, perPctWeighted, confidence: "medium", intervals: 3, label: CALIBRATION_LABEL };
}

const NOT_READY: Calibration = { ready: false, label: NOT_READY_LABEL };

function totalsOf(claudeWeighted: number, codexWeighted: number): Record<Provider, TokenRecord & { weighted: number }> {
  return { claude: flatTotals([claudeWeighted]), codex: flatTotals([codexWeighted]) };
}

test("TP-6: a finished task gets a share on each subscription it used, from that calibration", () => {
  const shares = taskShares(totalsOf(300, 100), { claude: ready(100), codex: ready(50) });
  assert.deepEqual(
    shares.map((s) => [s.provider, s.weighted, s.share.ready ? s.share.pct : null]),
    [
      ["claude", 300, 3],
      ["codex", 100, 2],
    ],
  );
});

test("TP-6: the main share is the subscription with the most weighted tokens", () => {
  const shares = taskShares(totalsOf(100, 300), { claude: ready(100), codex: ready(50) });
  assert.deepEqual(shares.map((s) => [s.provider, s.main]), [
    ["codex", true],
    ["claude", false],
  ]);
});

test("TP-6: the second share shows only at 10 percent of the task's weighted tokens or more", () => {
  const cal = { claude: ready(100), codex: ready(100) };
  const at = (claude: number, codex: number): readonly boolean[] => taskShares(totalsOf(claude, codex), cal).map((s) => s.shown);
  assert.deepEqual(at(90, 10), [true, true]);
  assert.deepEqual(at(91, 9), [true, false]);
  assert.deepEqual(at(50, 50), [true, true]);
  assert.deepEqual(at(999, 1), [true, false]);
});

test("a subscription the task did not use has no share; a task with no tokens has none", () => {
  const cal = { claude: ready(100), codex: ready(100) };
  assert.deepEqual(taskShares(totalsOf(100, 0), cal).map((s) => s.provider), ["claude"]);
  assert.deepEqual(taskShares(totalsOf(0, 100), cal).map((s) => s.provider), ["codex"]);
  assert.deepEqual(taskShares(totalsOf(0, 0), cal), []);
});

test("equal weighted tokens: claude is the main share", () => {
  const shares = taskShares(totalsOf(50, 50), { claude: ready(100), codex: ready(100) });
  assert.deepEqual(shares.map((s) => s.provider), ["claude", "codex"]);
  assert.equal(shares[0]?.main, true);
  assert.equal(shares[1]?.main, false);
});

// Totals from the five columns of each subscription. The weighted value follows.
function totalsFrom(claude: Partial<TokenRecord>, codex: Partial<TokenRecord> = {}): Record<Provider, TokenRecord & { weighted: number }> {
  const make = (part: Partial<TokenRecord>): TokenRecord & { weighted: number } => {
    const record = tokens(part);
    return flatTotals(TOKEN_BUCKETS.map((bucket) => record[bucket]));
  };
  return { claude: make(claude), codex: make(codex) };
}

test("a share has the raw tokens of the task: the five columns added with no weight", () => {
  const totals = totalsFrom(
    { input: 10, cacheWrite5m: 8, cacheWrite1h: 5, cacheRead: 100, output: 2 },
    { input: 40, cacheRead: 60, output: 4 },
  );
  const shares = taskShares(totals, { claude: ready(100), codex: ready(100) });
  // Weighted: Codex 66 and Claude 50, so Codex is the main share. Raw: 104 and 125.
  assert.deepEqual(shares.map((s) => [s.provider, s.weighted, s.raw]), [
    ["codex", 66, 104],
    ["claude", 50, 125],
  ]);
});

test("the raw tokens of windows that share hours are split evenly", () => {
  const [a, b] = attribute(
    [window({ label: "A", end: null }), window({ label: "B", end: null })],
    [row(T8, "-a-b", { input: 100, output: 10 })],
  );
  assert.ok(a !== undefined && b !== undefined);
  const cal = { claude: ready(100), codex: ready(100) };
  assert.equal(taskShares(a.totals, cal)[0]?.raw, 55);
  assert.equal(taskShares(b.totals, cal)[0]?.raw, 55);
});

test("with no ready calibration the share is 'not ready yet', per subscription", () => {
  const shares = taskShares(totalsOf(300, 100), { claude: NOT_READY, codex: ready(50) });
  assert.deepEqual(shares[0]?.share, { ready: false, label: SHARE_NOT_READY_LABEL });
  assert.equal(SHARE_NOT_READY_LABEL, "not ready yet");
  assert.deepEqual(shares[1]?.share, { ready: true, pct: 2 });
});

// ---------------------------------------------------------------------------
// Estimates (B1)
// ---------------------------------------------------------------------------

function entry(label: string, type: string | null, claude: number, codex = 0, over: Partial<TaskEntry> = {}): TaskEntry {
  const totals = totalsOf(claude, codex);
  return {
    label,
    tags: type === null ? {} : { type },
    start: T8,
    end: T8 + HOUR,
    shared: false,
    totals,
    routes: { proxy: { ...ZERO, weighted: 0 } },
    features: {},
    ...over,
  };
}

function openItem(key: string, tags: Tags = {}, features: Features = {}): OpenItem {
  return { key, tags, features };
}

const CAL = { claude: ready(100), codex: ready(100) };

function only1(estimates: readonly SignalEstimate[]): SignalEstimate {
  return only(estimates);
}

type Ranged = Extract<SignalEstimate, { basis: "similar" | "wide" }>;

// The one estimate of a call, which must have a basis.
function rangedOnly(estimates: readonly SignalEstimate[]): Ranged {
  const result = only1(estimates);
  if (result.basis === "none") return assert.fail("a basis was expected");
  return result;
}

function close(actual: number, expected: number, message?: string): void {
  assert.ok(Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected)), `${message ?? ""} ${actual} is not close to ${expected}`);
}

// Every task has the same type and no feature, so the type scores the same as all
// and the tie goes to all.
test("3 or more finished tasks give the 10th to 90th percentile range of their cost, basis wide, named all", () => {
  const history = [100, 200, 300, 400, 500].map((w, i) => entry(`T-${i}`, "feature", w));
  const result = rangedOnly(estimateFromSignals([openItem("B-9", { type: "feature" })], history, CAL));
  assert.deepEqual([result.key, result.subscription, result.basis, result.basisName, result.label, result.count], [
    "B-9",
    "claude",
    "wide",
    "all",
    "wide, low confidence",
    5,
  ]);
  // Ranks 0.4 and 3.6 of 100, 200, 300, 400, 500, with 100 weighted tokens for 1 percent.
  close(result.lowPct, 1.4);
  close(result.highPct, 4.6);
  close(result.rawLow, 140);
  close(result.rawHigh, 460);
});

test("the percentile range interpolates between ranks", () => {
  const history = [100, 200, 400].map((w, i) => entry(`T-${i}`, "bug", w));
  const result = rangedOnly(estimateFromSignals([openItem("B-9", { type: "bug" })], history, CAL));
  assert.equal(result.basis, "wide");
  close(result.lowPct, 1.2);
  close(result.highPct, 3.6);
  assert.equal(result.count, 3);
});

test("a type whose tasks cost far less spread than the rest wins: basis wide, named type, the range of its own tasks", () => {
  const bugs = [100_000, 110_000, 120_000, 130_000].map((w, i) => entry(`B-${i}`, "bug", w));
  const docs = [100, 200, 300, 400, 500, 600].map((w, i) => entry(`D-${i}`, "docs", w));
  const result = rangedOnly(estimateFromSignals([openItem("B-9", { type: "bug" })], [...bugs, ...docs], CAL));
  assert.deepEqual([result.basis, result.basisName, result.count], ["wide", "type", 4]);
  close(result.lowPct, 1030);
  close(result.highPct, 1270);
});

// A finished task whose raw tokens differ from its weighted tokens. With the
// calibration of 110 weighted tokens for 1 percent, task n has n percent and
// 1010 x n raw tokens.
function rawEntry(label: string, type: string, n: number, codexN = 0): TaskEntry {
  const totals = totalsFrom({ input: 10 * n, cacheRead: 1000 * n }, { input: 10 * codexN, cacheRead: 1000 * codexN });
  return entry(label, type, 0, 0, { totals });
}

const CAL_110 = { claude: ready(110), codex: ready(110) };

test("the estimate gives the same range in raw tokens, from the raw totals of the same tasks", () => {
  const history = [1, 2, 3, 4, 5].map((n) => rawEntry(`T-${n}`, "feature", n));
  const result = rangedOnly(estimateFromSignals([openItem("B-9", { type: "feature" })], history, CAL_110));
  assert.equal(result.basis, "wide");
  close(result.lowPct, 1.4);
  close(result.highPct, 4.6);
  close(result.rawLow, 1.4 * 1010);
  close(result.rawHigh, 4.6 * 1010);
});

test("the raw range interpolates between ranks, like the percent range", () => {
  const history = [1, 2, 4].map((n) => rawEntry(`T-${n}`, "bug", n));
  const result = rangedOnly(estimateFromSignals([openItem("B-9", { type: "bug" })], history, CAL_110));
  close(result.lowPct, 1.2);
  close(result.highPct, 3.6);
  close(result.rawLow, 1.2 * 1010);
  close(result.rawHigh, 3.6 * 1010);
});

test("the wide raw range uses all finished tasks with a share, and leaves out a task that did not use the subscription", () => {
  const history = [
    rawEntry("T-1", "feature", 1),
    rawEntry("T-2", "feature", 2),
    rawEntry("T-3", "bug", 3),
    rawEntry("T-4", "bug", 4),
    rawEntry("T-5", "bug", 0, 50),
  ];
  const claude = rangedOnly(estimateFromSignals([openItem("B-9", { type: "docs" })], history, CAL_110));
  assert.equal(claude.basis, "wide");
  assert.equal(claude.count, 4);
  close(claude.rawLow, 1.3 * 1010);
  close(claude.rawHigh, 3.7 * 1010);
  const codex = only1(estimateFromSignals([openItem("B-9", { type: "docs" })], history, CAL_110, "codex"));
  assert.equal(codex.basis, "none");
});

test("the raw range of the other subscription comes from its own raw totals", () => {
  const history = [1, 2, 3].map((n) => rawEntry(`T-${n}`, "feature", 0, n));
  const result = rangedOnly(estimateFromSignals([openItem("B-9", { type: "feature" })], history, CAL_110, "codex"));
  close(result.rawLow, 1.2 * 1010);
  close(result.rawHigh, 2.8 * 1010);
});

test("with fewer than 3 of the same type but 3 or more in all, the range is over all, basis wide", () => {
  const history = [entry("T-1", "feature", 100), entry("T-2", "feature", 200), entry("T-3", "bug", 300), entry("T-4", "bug", 400)];
  const result = rangedOnly(estimateFromSignals([openItem("B-9", { type: "feature" })], history, CAL));
  assert.deepEqual([result.basis, result.basisName, result.label, result.count], ["wide", "all", "wide, low confidence", 4]);
  close(result.lowPct, 1.3);
  close(result.highPct, 3.7);
});

test("an item with no type tag, or a type nobody has done, uses the range over all", () => {
  const history = [100, 200, 300].map((w, i) => entry(`T-${i}`, "feature", w));
  const results = estimateFromSignals([openItem("B-1"), openItem("B-2", { type: "docs" })], history, CAL);
  assert.deepEqual(results.map((r) => [r.basis, r.basisName]), [["wide", "all"], ["wide", "all"]]);
});

test("with fewer than 3 finished tasks there is no basis yet", () => {
  const history = [entry("T-1", "feature", 100), entry("T-2", "feature", 200)];
  const result = only1(estimateFromSignals([openItem("B-9", { type: "feature" })], history, CAL));
  assert.deepEqual(result, { key: "B-9", subscription: "claude", basis: "none", basisName: "none", label: "no basis yet" });
  assert.deepEqual(estimateFromSignals([openItem("B-9")], [], CAL).map((r) => r.basis), ["none"]);
});

test("the basis is the tasks with a share on the subscription: tasks that did not use it are left out", () => {
  const history = [
    entry("T-1", "feature", 100),
    entry("T-2", "feature", 200),
    entry("T-3", "feature", 0, 300),
    entry("T-4", "feature", 300),
  ];
  const claude = rangedOnly(estimateFromSignals([openItem("B-9", { type: "feature" })], history, CAL));
  assert.deepEqual([claude.basis, claude.count], ["wide", 3]);
  const codex = only1(estimateFromSignals([openItem("B-9", { type: "feature" })], history, CAL, "codex"));
  assert.equal(codex.subscription, "codex");
  assert.equal(codex.basis, "none");
});

test("the estimate names the subscription and uses its calibration", () => {
  const history = [100, 200, 300].map((w, i) => entry(`T-${i}`, "feature", 0, w));
  const result = rangedOnly(
    estimateFromSignals([openItem("B-9", { type: "feature" })], history, { claude: ready(1), codex: ready(50) }, "codex"),
  );
  assert.equal(result.subscription, "codex");
  close(result.lowPct, 120 / 50);
  close(result.highPct, 280 / 50);
});

test("with no ready calibration on the subscription there is no basis", () => {
  const history = [100, 200, 300].map((w, i) => entry(`T-${i}`, "feature", w));
  const result = only1(estimateFromSignals([openItem("B-9", { type: "feature" })], history, { claude: NOT_READY, codex: ready(1) }));
  assert.equal(result.basis, "none");
});

test("one estimate per open item, in the order given; the inputs are not changed", () => {
  const items: OpenItem[] = [openItem("B-2"), openItem("B-1", { type: "bug" })];
  const history = [100, 200, 300].map((w, i) => entry(`T-${i}`, "bug", w));
  const before = JSON.stringify([items, history]);
  const results = estimateFromSignals(items, history, CAL);
  assert.deepEqual(results.map((r) => r.key), ["B-2", "B-1"]);
  assert.equal(JSON.stringify([items, history]), before);
});

test("the estimate input: subscription defaults to claude; a bad label is refused and counted; a bad envelope is usage_error", () => {
  const parsed = must(
    parseEstimateInput(JSON.stringify({ items: [{ key: "B-1", tags: { type: "bug" } }, { key: "bad key", tags: {} }] })),
  );
  assert.deepEqual(parsed, { subscription: "claude", items: [openItem("B-1", { type: "bug" })], refused: 1, featuresRefused: 0 });
  assert.equal(must(parseEstimateInput(JSON.stringify({ subscription: "codex", items: [] }))).subscription, "codex");
  for (const text of [
    "{nope",
    "[]",
    JSON.stringify({ subscription: "not-registered", items: [] }),
    JSON.stringify({ items: "x" }),
    JSON.stringify({ items: Array.from({ length: SYNC_MAX_OPEN_ITEMS + 1 }, (_, i) => ({ key: `B-${i}`, tags: {} })) }),
    " ".repeat(SYNC_MAX_BYTES + 1),
  ]) {
    assert.equal(JSON.stringify(parseEstimateInput(text)), JSON.stringify({ ok: false, error: errorRecord("usage_error") }));
  }
});

test("TP-52: estimate input accepts every registry ID", () => {
  for (const subscription of ["claude", "codex", "proxy", "cursor", "gemini", "kimi", "together", "proxy_other"]) {
    const result = parseEstimateInput(JSON.stringify({ subscription, items: [] }));
    assert.equal(result.ok ? result.value.subscription : null, subscription);
  }
});
