import "./isolate.ts";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { withCollectLock } from "../src/collect.ts";
import { type Result, TASK_HISTORY_MAX } from "../src/core.ts";
import { DAYS_FILE } from "../src/days.ts";
import { defaultDeps, tempPathFor } from "../src/fsafe.ts";
import { TASK_ARCHIVE_FILE, TASK_HISTORY_FILE, freezeTasks, loadTaskHistory } from "../src/tasks.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";
import { assertChildEnv } from "./sandbox.ts";

installSuiteGuard();

const NOW = Date.UTC(2026, 11, 25, 12);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ZONE = { offsetMs: () => -5 * HOUR };
const DEPS = { ...defaultDeps(), nowMs: () => NOW };
const RECENT_COPY = "tasks-old-prices.jsonl";
const ARCHIVE_COPY = "tasks-archive-old-prices.jsonl";
const HAIKU = "claude-haiku-4-5";
const OPUS = "claude-opus-5-6";
const ASTRA = "gpt-6.3-astra";
const ZERO = [0, 0, 0, 0, 0];

function must<T>(result: Result<T, unknown>): T {
  if (!result.ok) assert.fail(JSON.stringify(result.error));
  return result.value;
}

function fixture(t: TestContext) {
  const { dataDir, env } = makeSandbox(t);
  fs.mkdirSync(dataDir, { mode: 0o700 });
  const path = (name: string) => join(dataDir, name);
  return { dataDir, env, path, put: (name: string, text: string | Buffer) => fs.writeFileSync(path(name), text, { mode: 0o600 }),
    read: (name: string) => fs.readFileSync(path(name), "utf8"), exists: (name: string) => fs.existsSync(path(name)) };
}

type Fixture = ReturnType<typeof fixture>;

function row(label: string, start = NOW - DAY, end = start + HOUR) {
  return { version: 2, label, start, end, tags: { project: "test" }, shared: false, claude: [100, 10, 0, 20, 30],
    codex: [100, 0, 0, 0, 0], proxy: [9, 0, 0, 0, 0], features: { size: 2 } };
}

function seed(f: Fixture, file: string, ...rows: object[]): string {
  const text = `${rows.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  f.put(file, text);
  return text;
}

function days(f: Fixture, rows: Readonly<Record<string, object>> = {
  "2026-12-24": { routes: { claude: [4, 10, 0, 4, 0], codex: [8, 0, 0, 0, 0] },
    models: { [`claude|${HAIKU}`]: [3, 0, 0, 1, 0], [`claude|${OPUS}`]: [0, 10, 0, 1, 0], [`codex|${ASTRA}`]: [4, 0, 0, 0, 0] } },
}) {
  f.put(DAYS_FILE, JSON.stringify({ version: 2, days: rows, marks: {} }));
}

function freeze(f: Fixture, canFreeze = true, deps = DEPS) {
  return withCollectLock(f.dataDir, deps, (lock) => {
    const options = { lock, conversionZone: ZONE };
    return freezeTasks(f.dataDir, NOW, canFreeze, deps, options);
  });
}

function due(f: Fixture) {
  f.put("windows.json", JSON.stringify({ version: 2, windows: [{ label: "due", start: NOW - 4 * HOUR,
    end: NOW - 3 * HOUR, folderKeys: ["test"], tags: {}, features: {} }], open: [] }));
}

test("copies both files before conversion and keeps the base fields and unnamed share", (t) => {
  const f = fixture(t);
  const old = row("recent");
  // Head bytes that the task reader decodes must stay in the private copy.
  const recent = `\ufeff${seed(f, TASK_HISTORY_FILE, old)}`;
  f.put(TASK_HISTORY_FILE, recent);
  const archive = seed(f, TASK_ARCHIVE_FILE, row("archive"));
  days(f);

  const pass = must(freeze(f));

  assert.equal(f.read(RECENT_COPY), recent);
  assert.equal(f.read(ARCHIVE_COPY), archive);
  for (const name of [RECENT_COPY, ARCHIVE_COPY]) assert.equal(fs.lstatSync(f.path(name)).mode & 0o777, 0o600);
  const { models, models_from, ...base } = JSON.parse(f.read(TASK_HISTORY_FILE));
  assert.deepEqual(base, old);
  assert.equal(models_from, "days");
  assert.deepEqual(models, { claude: { [HAIKU]: [75, 0, 0, 5, 0], [OPUS]: [0, 10, 0, 5, 0] },
    codex: { [ASTRA]: [50, 0, 0, 0, 0] } });
  assert.deepEqual(pass.history, must(loadTaskHistory(f.dataDir)).entries);
});

for (const point of ["before archive", "after archive", "after recent"] as const) {
  test(`a process stop ${point} rename preserves each task and lets the next pass finish`, (t) => {
    const f = fixture(t);
    const histories = [
      { file: TASK_ARCHIVE_FILE, copy: ARCHIVE_COPY, rows: [row("archive-a"), row("archive-b")] },
      { file: TASK_HISTORY_FILE, copy: RECENT_COPY, rows: [row("recent")] },
    ].map((history) => ({ ...history, original: seed(f, history.file, ...history.rows) }));
    days(f);
    assertChildEnv(f.env);
    const child = spawnSync(process.execPath, [join(import.meta.dirname, "fixtures", "stop-task-conversion.ts"),
      point, String(NOW), String(ZONE.offsetMs())], {
      env: f.env, encoding: "utf8", maxBuffer: 32 * 1024, timeout: 60_000, killSignal: "SIGKILL",
    });
    assert.ifError(child.error);
    assert.equal(child.status, null, child.stderr);
    assert.equal(child.signal, "SIGKILL");
    assert.equal(child.stdout, point);

    const assertDisk = (archiveConverted: boolean, recentConverted: boolean) => {
      for (const { file, copy, rows, original } of histories) {
        const converted = file === TASK_ARCHIVE_FILE ? archiveConverted : recentConverted;
        assert.ok(f.read(copy) === original, `${copy}: the copy changed`);
        const lines = f.read(file).trimEnd().split("\n");
        assert.equal(lines.length, rows.length, `${file}: wrong task count`);
        for (const [i, line] of lines.entries()) {
          const saved: unknown = JSON.parse(line);
          assert.ok(saved !== null && typeof saved === "object" && !Array.isArray(saved));
          const { models, models_from, ...base } = saved as Record<string, unknown>;
          assert.ok(isDeepStrictEqual(base, rows[i]), `${file}: saved task ${i} changed`);
          assert.equal(models_from, converted ? "days" : undefined, `${file}: wrong conversion state`);
          assert.equal(models !== undefined, converted, `${file}: wrong model state`);
        }
      }
    };
    assertDisk(point !== "before archive", point === "after recent");

    // The next pass uses the same clock. Only the dead holder makes this lock stale.
    const lock: unknown = JSON.parse(f.read("collect.lock"));
    assert.ok(lock !== null && typeof lock === "object" && "pid" in lock && "startedAtMs" in lock);
    assert.equal(lock.pid, child.pid);
    assert.equal(lock.startedAtMs, NOW);
    const pass = must(freeze(f));
    assert.equal(pass.conversionNote, undefined);
    assertDisk(true, true);
    const { entries } = must(loadTaskHistory(f.dataDir));
    assert.equal(entries.length, 3);
    assert.ok(entries.every((entry) => entry.models_from === "days"), "some tasks did not convert");
    assert.equal(f.exists("collect.lock"), false);
  });
}

test("a second pass changes no inode, and a later conversion keeps the first copies", (t) => {
  const f = fixture(t);
  const old = seed(f, TASK_HISTORY_FILE, row("old"));
  days(f);
  must(freeze(f));
  const ino = fs.lstatSync(f.path(TASK_HISTORY_FILE)).ino;
  must(freeze(f));
  assert.equal(fs.lstatSync(f.path(TASK_HISTORY_FILE)).ino, ino);

  seed(f, TASK_HISTORY_FILE, row("downgrade"));
  assert.equal(must(freeze(f)).history[0]?.models_from, "days");
  assert.equal(f.read(RECENT_COPY), old);
  assert.equal(f.exists(ARCHIVE_COPY), false);
});

for (const kind of ["symlink", "history alias", "archive alias", "directory", "open mode"] as const) {
  test(`a copy name with ${kind} leaves both history files as they are and gives a note`, (t) => {
    const f = fixture(t);
    const recent = seed(f, TASK_HISTORY_FILE, row("recent"));
    const archive = seed(f, TASK_ARCHIVE_FILE, row("archive"));
    days(f);
    const target = f.path(RECENT_COPY);
    if (kind === "symlink") fs.symlinkSync(f.path(TASK_HISTORY_FILE), target);
    if (kind === "history alias") fs.linkSync(f.path(TASK_HISTORY_FILE), target);
    if (kind === "archive alias") fs.linkSync(f.path(TASK_ARCHIVE_FILE), target);
    if (kind === "directory") fs.mkdirSync(target, { mode: 0o700 });
    if (kind === "open mode") fs.writeFileSync(target, "open", { mode: 0o644 });

    assert.match(must(freeze(f)).conversionNote ?? "", /copy/i);
    assert.equal(f.read(TASK_HISTORY_FILE), recent);
    assert.equal(f.read(TASK_ARCHIVE_FILE), archive);
  });
}

test("a private copy that appears at publication keeps its bytes", (t) => {
  const f = fixture(t);
  seed(f, TASK_HISTORY_FILE, row("recent"));
  days(f);
  const link = fs.linkSync;
  t.mock.method(fs, "linkSync", (from: string, to: string) => {
    if (to === f.path(RECENT_COPY)) f.put(RECENT_COPY, "first copy\n");
    link(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(must(freeze(f)).history[0]?.models_from, "days");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(f.read(RECENT_COPY), "first copy\n");
});

for (const fault of ["link", "folder sync"] as const) {
  test(`a failed copy ${fault} leaves the unconverted file for a later pass`, (t) => {
    const f = fixture(t);
    const text = seed(f, TASK_HISTORY_FILE, row("recent"));
    days(f);
    if (fault === "link") {
      t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error("link refused"), { code: "ENOTSUP" }); });
    } else {
      const sync = fs.fsyncSync;
      t.mock.method(fs, "fsyncSync", (fd: number) => {
        if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("sync refused"), { code: "EIO" });
        sync(fd);
      });
    }
    syncBuiltinESMExports();
    try {
      assert.match(must(freeze(f)).conversionNote ?? "", /copy/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(f.read(TASK_HISTORY_FILE), text);
    assert.equal(f.exists(RECENT_COPY), fault === "folder sync");
    assert.equal(fs.readdirSync(f.dataDir).some((name) => name.endsWith(".tmp")), false);
    assert.equal(must(freeze(f)).history[0]?.models_from, "days");
    assert.equal(f.read(RECENT_COPY), text);
  });
}

test("a source change after the copy is staged stops the conversion and preserves the new source", (t) => {
  const f = fixture(t);
  seed(f, TASK_HISTORY_FILE, row("recent"));
  days(f);
  const fdSync = fs.fsyncSync;
  const copyTemp = tempPathFor(f.path(RECENT_COPY), "race");
  let changed = "";
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    fdSync(fd);
    if (fs.existsSync(copyTemp) && changed === "") changed = seed(f, TASK_HISTORY_FILE, row("replacement"));
  });

  syncBuiltinESMExports();
  try {
    const result = freeze(f, true, { ...DEPS, suffix: () => "race" });
    assert.equal(result.ok ? "ok" : result.error.code, "history_changed");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(f.exists(RECENT_COPY), false);
  assert.equal(f.read(TASK_HISTORY_FILE), changed);
});

test("a copy failure does not publish history that changed during the attempt", (t) => {
  const f = fixture(t);
  seed(f, TASK_HISTORY_FILE, row("recent"));
  days(f);
  t.mock.method(fs, "linkSync", () => {
    seed(f, TASK_HISTORY_FILE, row("replacement"));
    throw Object.assign(new Error("link refused"), { code: "ENOTSUP" });
  });
  syncBuiltinESMExports();
  try {
    const result = freeze(f);
    assert.equal(result.ok ? "ok" : result.error.code, "history_changed");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(f.exists(RECENT_COPY), false);
  assert.equal(JSON.parse(f.read(TASK_HISTORY_FILE)).label, "replacement");
});

for (const when of ["load", "copy"] as const) {
  test(`a short history read at ${when} cannot replace the complete file with its first task`, (t) => {
    const f = fixture(t);
    const text = seed(f, TASK_HISTORY_FILE, row("first"), row("second"));
    const firstBytes = text.indexOf("\n") + 1;
    const ino = fs.lstatSync(f.path(TASK_HISTORY_FILE)).ino;
    days(f);
    const read = fs.readSync;
    let pass = 0;
    t.mock.method(fs, "readSync", (fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
      if (fs.fstatSync(fd).ino === ino) {
        if (position === 0) pass += 1;
        if (pass === (when === "load" ? 1 : 2)) return position === 0 ? read(fd, buffer, offset, firstBytes, position) : 0;
      }
      return read(fd, buffer, offset, length, position);
    });
    syncBuiltinESMExports();
    try {
      const result = freeze(f);
      if (when === "load") assert.equal(result.ok ? "ok" : result.error.code, "store_corrupt");
      else assert.match(must(result).conversionNote ?? "", /copy/);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(f.read(TASK_HISTORY_FILE), text);
    assert.equal(f.exists(RECENT_COPY), false);
  });
}

for (const ordinary of [false, true]) {
  test(`a copy that loses privacy before the first rename blocks only conversion, due task: ${ordinary}`, (t) => {
    const f = fixture(t);
    const recent = seed(f, TASK_HISTORY_FILE, row("recent"));
    const archive = seed(f, TASK_ARCHIVE_FILE, row("archive"));
    days(f);
    if (ordinary) due(f);
    const sync = fs.fsyncSync;
    const temp = tempPathFor(f.path(TASK_HISTORY_FILE), "race");
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      sync(fd);
      if (fs.existsSync(temp)) fs.chmodSync(f.path(RECENT_COPY), 0o644);
    });
    syncBuiltinESMExports();
    try {
      const pass = must(freeze(f, true, { ...DEPS, suffix: () => "race" }));
      assert.match(pass.conversionNote ?? "", /copy/);
      assert.equal(pass.frozen, Number(ordinary));
      assert.ok(pass.history.every((entry) => entry.models_from === undefined));
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(f.read(TASK_ARCHIVE_FILE), archive);
    if (!ordinary) assert.equal(f.read(TASK_HISTORY_FILE), recent);
    assert.equal(must(loadTaskHistory(f.dataDir)).entries.length, 2 + Number(ordinary));
  });
}

test("a copy that loses privacy after the archive rename keeps the recent file and reloads the archive", (t) => {
  const f = fixture(t);
  const recent = seed(f, TASK_HISTORY_FILE, row("recent"));
  seed(f, TASK_ARCHIVE_FILE, row("archive"));
  days(f);
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    rename(...args);
    if (args[1] === f.path(TASK_ARCHIVE_FILE)) fs.chmodSync(f.path(RECENT_COPY), 0o644);
  });
  syncBuiltinESMExports();
  try {
    const pass = must(freeze(f));
    assert.match(pass.conversionNote ?? "", /on disk/);
    assert.deepEqual(pass.history.map((entry) => entry.models_from), ["days", undefined]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(f.read(TASK_HISTORY_FILE), recent);
});

for (const fault of ["stage", "after archive rename"] as const) {
  test(`a full disk at ${fault} still permits an ordinary freeze`, (t) => {
    const f = fixture(t);
    seed(f, TASK_HISTORY_FILE, row("recent"));
    seed(f, TASK_ARCHIVE_FILE, row("archive", NOW - DAY - HOUR));
    days(f);
    due(f);
    const open = fs.openSync;
    const rename = fs.renameSync;
    const recentTemp = tempPathFor(f.path(TASK_HISTORY_FILE), "full");
    let failed = false;
    let archiveRenamed = false;
    const full = () => {
      failed = true;
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    };
    t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      if (fault === "stage" && !failed && args[0] === recentTemp) full();
      return open(...args);
    });
    t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
      if (fault === "after archive rename" && archiveRenamed && !failed && args[1] === f.path(TASK_HISTORY_FILE)) full();
      rename(...args);
      if (args[1] === f.path(TASK_ARCHIVE_FILE)) archiveRenamed = true;
    });
    syncBuiltinESMExports();
    const saved = () => must(loadTaskHistory(f.dataDir)).entries.map(({ label, models_from }) => [label, models_from]);
    try {
      const result = freeze(f, true, { ...DEPS, suffix: () => "full" });
      assert.equal(result.ok, true, "an ordinary freeze must survive the failed conversion write");
      const pass = must(result);
      assert.equal(failed, true);
      assert.equal(archiveRenamed, fault === "after archive rename");
      assert.equal(pass.frozen, 1);
      assert.match(pass.conversionNote ?? "", /task history on disk/);
      assert.deepEqual(pass.history, must(loadTaskHistory(f.dataDir)).entries);
      assert.deepEqual(saved(), [["archive", archiveRenamed ? "days" : undefined], ["recent", undefined], ["due", undefined]]);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(fs.readdirSync(f.dataDir).some((name) => name.endsWith(".tmp")), false);
    const later = must(freeze(f));
    assert.equal(later.frozen, 0);
    assert.equal(later.conversionNote, undefined);
    assert.deepEqual(saved(), [["archive", "days"], ["recent", "days"], ["due", undefined]]);
  });
}

test("a lock refresh error stops a conversion-only write", (t) => {
  const f = fixture(t);
  const recent = seed(f, TASK_HISTORY_FILE, row("recent"));
  days(f);
  const temp = tempPathFor(f.path(TASK_HISTORY_FILE), "race");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    if (args[1] === f.path("collect.lock") && fs.existsSync(temp)) throw Object.assign(new Error("lock write"), { code: "EIO" });
    rename(...args);
  });
  syncBuiltinESMExports();
  try {
    const result = freeze(f, true, { ...DEPS, suffix: () => "race" });
    assert.equal(result.ok ? "ok" : result.error.code, "internal_error");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(f.read(TASK_HISTORY_FILE), recent);
});

test("a pass that cannot freeze leaves the reference price and makes no copy", (t) => {
  const f = fixture(t);
  const recent = seed(f, TASK_HISTORY_FILE, row("recent"));
  const archive = seed(f, TASK_ARCHIVE_FILE, row("archive", NOW - DAY - HOUR));
  const before = must(loadTaskHistory(f.dataDir)).entries.map(({ totals }) => totals);
  days(f);

  assert.equal(before.length, 2);
  assert.deepEqual(must(freeze(f, false)).history.map(({ totals }) => totals), before);
  assert.equal(f.read(TASK_HISTORY_FILE), recent);
  assert.equal(f.read(TASK_ARCHIVE_FILE), archive);
  assert.equal(f.exists(RECENT_COPY), false);
  assert.equal(f.exists(ARCHIVE_COPY), false);
});

test("recent history converts without a write or copy of the unreadable archive", (t) => {
  const f = fixture(t);
  seed(f, TASK_HISTORY_FILE, row("recent"));
  f.put(TASK_ARCHIVE_FILE, "damaged\n");
  days(f);

  must(freeze(f));

  assert.equal(must(loadTaskHistory(f.dataDir)).recent.entries[0]?.models_from, "days");
  assert.ok(f.read(TASK_ARCHIVE_FILE) === "damaged\n", "the archive bytes changed");
  assert.equal(f.exists(ARCHIVE_COPY), false);

  const text = seed(f, TASK_ARCHIVE_FILE, row("repaired"));
  must(freeze(f));
  assert.equal(must(loadTaskHistory(f.dataDir)).archive.entries[0]?.models_from, "days");
  assert.equal(f.read(ARCHIVE_COPY), text);
});

test("unreadable days and days with no route leave the task for a later pass", (t) => {
  const f = fixture(t);
  const text = seed(f, TASK_HISTORY_FILE, { ...row("recent"), codex: ZERO });
  f.put(DAYS_FILE, "damaged\n");
  must(freeze(f));
  days(f, {});
  must(freeze(f));
  assert.equal(f.read(TASK_HISTORY_FILE), text);
  days(f, { "2026-12-24": { routes: { codex: [8, 0, 0, 0, 0] }, models: { [`codex|${ASTRA}`]: [4, 0, 0, 0, 0] } } });
  must(freeze(f));
  assert.equal(f.read(TASK_HISTORY_FILE), text);
  assert.equal(f.exists(RECENT_COPY), false);
  days(f);
  const [entry] = must(freeze(f)).history;
  assert.equal(entry?.models_from, "days");
  assert.deepEqual(entry?.models?.claude?.get(HAIKU), [75, 0, 0, 5, 0]);
});

test("a day split never displaces saved rows of the other route", (t) => {
  const f = fixture(t);
  const exact = Object.fromEntries(Array.from({ length: 27 }, (_, i) => [
    `${OPUS}-${i}`.padEnd(64, "x"), [1, 0, 0, 0, 0],
  ]));
  seed(f, TASK_HISTORY_FILE, { ...row("full"), models: { claude: exact } },
    { ...row("room"), models: { claude: { [OPUS]: [100, 0, 0, 0, 0] } } });
  const models = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [
    `codex|${`${ASTRA}-${i}`.padEnd(64, "x")}`, [10, 0, 0, 0, 0],
  ]));
  days(f, { "2026-12-24": { routes: { codex: [100, 0, 0, 0, 0] }, models } });
  must(freeze(f));
  const [full, room] = must(loadTaskHistory(f.dataDir)).entries;
  assert.equal(full?.models?.claude?.size, 27);
  assert.ok(Object.keys(exact).every((name) => full?.models?.claude?.get(name)?.[0] === 1));
  assert.equal(room?.models?.claude?.get(OPUS)?.[0], 100);
  assert.equal(room?.models?.codex?.size, 10);
  assert.equal(room?.models_from, "days");
});

test("an explicit empty route waits for no day split", (t) => {
  const f = fixture(t);
  const empty = { ...row("empty"), codex: ZERO, models: { claude: {} } };
  const text = seed(f, TASK_HISTORY_FILE, empty);
  days(f);
  assert.equal(must(freeze(f)).history[0]?.models?.claude?.size, 0);
  assert.equal(f.read(TASK_HISTORY_FILE), text);
  assert.equal(f.exists(RECENT_COPY), false);
});

test("the local start and end days set the mix, with the invalid day column left unnamed", (t) => {
  const f = fixture(t);
  const midnightUtc = Date.UTC(2026, 11, 25);
  seed(f, TASK_HISTORY_FILE, row("across-midnight", midnightUtc + 4 * HOUR, midnightUtc + 6 * HOUR));
  days(f, {
    "2026-12-23": { routes: { claude: [100, 10, 0, 0, 0] }, models: { [`claude|${OPUS}`]: [100, 10, 0, 0, 0] } },
    "2026-12-24": { routes: { claude: [5, 5, 0, 0, 0] }, models: { [`claude|${HAIKU}`]: [5, 7, 0, 0, 0] } },
    "2026-12-25": { routes: { claude: [5, 5, 0, 0, 0] }, models: { [`claude|${OPUS}`]: [5, 3, 0, 0, 0] } },
  });

  const [entry] = must(freeze(f)).history;
  assert.deepEqual(Object.fromEntries(entry?.models?.claude ?? []),
    { [HAIKU]: [50, 0, 0, 0, 0], [OPUS]: [50, 3, 0, 0, 0] });
});

test("overlapping tasks in one pass get the mix of only their own days", (t) => {
  const f = fixture(t);
  const first = NOW - 2 * DAY;
  const last = NOW - DAY;
  const task = (label: string, start: number, end: number) => ({ ...row(label, start, end), codex: ZERO });
  seed(f, TASK_HISTORY_FILE, task("early", first, first + HOUR), task("late", last, last + HOUR),
    task("both", first, last + HOUR));
  const used = (name: string) => ({ routes: { claude: [5, 0, 0, 0, 0] }, models: { [`claude|${name}`]: [5, 0, 0, 0, 0] } });
  days(f, { "2026-12-23": used(OPUS), "2026-12-24": used(HAIKU), "2026-12-25": used(OPUS) });

  const inputs = Object.fromEntries(must(freeze(f)).history.map(({ label, models }) =>
    [label, Object.fromEntries([...models?.claude ?? []].map(([name, counts]) => [name, counts[0]]))]));

  assert.deepEqual(inputs, { early: { [OPUS]: 100 }, late: { [HAIKU]: 100 }, both: { [OPUS]: 50, [HAIKU]: 50 } });
});

test("conversion adds raw names of one family and keeps the saved other share unnamed", (t) => {
  const f = fixture(t);
  seed(f, TASK_HISTORY_FILE, { ...row("recent"), codex: ZERO });
  days(f, { "2026-12-24": { routes: { claude: [8, 0, 0, 0, 0] }, models: {
    [`claude|${HAIKU}`]: [2, 0, 0, 0, 0], "claude|vendor/Claude-Haiku-4-5-20251001": [2, 0, 0, 0, 0],
    "claude|other": [1, 0, 0, 0, 0],
  } } });

  const [entry] = must(freeze(f)).history;

  assert.deepEqual(Object.fromEntries(entry?.models?.claude ?? []), { [HAIKU]: [50, 0, 0, 0, 0] });
});

test("a route whose rows exceed a day total gets no split for that column", (t) => {
  const f = fixture(t);
  seed(f, TASK_HISTORY_FILE, row("recent"));
  days(f, {
    "2026-12-24": { routes: { claude: [1, 10, 0, 0, 0] },
      models: { [`claude|${HAIKU}`]: [2, 10, 0, 0, 0], [`codex|${ASTRA}`]: [1, 0, 0, 0, 0] } },
  });
  const [entry] = must(freeze(f)).history;
  assert.deepEqual(entry?.models?.claude?.get(HAIKU), [0, 10, 0, 0, 0]);
  assert.equal(entry?.models?.codex, undefined);
});

test("a long task stops at today, and a future start does not convert", (t) => {
  const f = fixture(t);
  const start = Date.UTC(2020, 0, 1);
  seed(f, TASK_HISTORY_FILE, row("long", start, Number.MAX_SAFE_INTEGER), row("long-to-now", start, NOW),
    row("future", NOW + HOUR), row("out-of-range", NOW - 401 * DAY));
  days(f);

  const began = performance.now();
  const history = must(freeze(f)).history;
  assert.ok(performance.now() - began < 5_000, "the pass exceeds five seconds");
  assert.deepEqual(Object.fromEntries(history.map(({ label, models_from }) => [label, models_from ?? null])),
    { long: "days", "long-to-now": "days", future: null, "out-of-range": null });
});

for (const rotate of [false, true]) {
  test(`a refused copy still permits an ordinary freeze ${rotate ? "with" : "without"} rotation`, (t) => {
    const f = fixture(t);
    const old = Array.from({ length: rotate ? TASK_HISTORY_MAX : 1 }, (_, index) => {
      // Use the field order that the writer saves.
      const { version, label, tags, ...rest } = row(`old-${index}`);
      return { version, label, tags, ...rest };
    });
    const oldLines = seed(f, TASK_HISTORY_FILE, ...old).split("\n").slice(0, -1);
    f.put(RECENT_COPY, "open");
    fs.chmodSync(f.path(RECENT_COPY), 0o644);
    days(f);
    due(f);

    const pass = must(freeze(f));
    assert.equal(pass.frozen, 1);
    assert.equal(pass.history.filter(({ models_from }) => models_from === "days").length, 0);
    assert.equal(pass.history.length, old.length + 1);
    assert.equal(f.exists(TASK_ARCHIVE_FILE), rotate);
    const files = rotate ? [TASK_HISTORY_FILE, TASK_ARCHIVE_FILE] : [TASK_HISTORY_FILE];
    const savedLines = new Set(files.flatMap((file) => f.read(file).split("\n")));
    assert.ok(oldLines.every((line) => savedLines.has(line)), "an old task line changed or is missing");
  });
}

test("an archive-only conversion copies both files and retains a physical copy", (t) => {
  const f = fixture(t);
  const same = { ...row("duplicate"), codex: ZERO, models: { claude: {} } };
  const recent = seed(f, TASK_HISTORY_FILE, same);
  const archive = seed(f, TASK_ARCHIVE_FILE, same, row("archive"));
  days(f);
  const pass = must(freeze(f));
  assert.equal(f.read(RECENT_COPY), recent);
  assert.equal(f.read(ARCHIVE_COPY), archive);
  assert.equal(pass.history.length, 2);
  assert.equal(must(loadTaskHistory(f.dataDir)).archive.entries.length, 2);
});

for (const archiveExists of [false, true]) {
  test(`a conversion and rotation copy only the existing files with ${archiveExists ? "an existing" : "a first"} archive`, (t) => {
    const f = fixture(t);
    const old = seed(f, TASK_HISTORY_FILE, ...Array.from({ length: TASK_HISTORY_MAX }, (_, index) => row(`old-${index}`)));
    const archive = archiveExists ? seed(f, TASK_ARCHIVE_FILE, row("archive")) : null;
    days(f);
    due(f);
    const pass = must(freeze(f));
    assert.equal(pass.frozen, 1);
    assert.equal(pass.history.filter(({ models_from }) => models_from === "days").length, TASK_HISTORY_MAX + Number(archiveExists));
    assert.ok(f.read(RECENT_COPY) === old, "the copy differs");
    assert.equal(f.exists(TASK_ARCHIVE_FILE), true);
    assert.equal(f.exists(ARCHIVE_COPY) ? f.read(ARCHIVE_COPY) : null, archive);
  });
}
