import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { assertTestEnv } from "../sandbox.ts";

assertTestEnv(process.env);
const dataDir = process.env.TOKENMETER_DATA_DIR;
const [point, time, offset] = process.argv.slice(2);
const nowMs = Number(time);
const offsetMs = Number(offset);
assert.ok(dataDir && Number.isFinite(nowMs) && Number.isFinite(offsetMs));
assert.ok(point === "before archive" || point === "after archive" || point === "after recent");

const { withCollectLock } = await import("../../src/collect.ts");
const { defaultDeps } = await import("../../src/fsafe.ts");
const { TASK_ARCHIVE_FILE, TASK_HISTORY_FILE, freezeTasks } = await import("../../src/tasks.ts");
const archive = join(dataDir, TASK_ARCHIVE_FILE);
const recent = join(dataDir, TASK_HISTORY_FILE);
const rename = fs.renameSync;
const stop = () => {
  fs.writeSync(1, point);
  process.kill(process.pid, "SIGKILL");
};
fs.renameSync = (from, to) => {
  if (to === archive && point === "before archive") stop();
  rename(from, to);
  if ((to === archive && point === "after archive") || (to === recent && point === "after recent")) stop();
};
syncBuiltinESMExports();

const deps = { ...defaultDeps(), nowMs: () => nowMs };
const result = withCollectLock(dataDir, deps, (lock) =>
  freezeTasks(dataDir, nowMs, true, deps, { lock, conversionZone: { offsetMs: () => offsetMs } }));
assert.fail(result.ok ? "conversion did not reach the stop point" : JSON.stringify(result.error));
