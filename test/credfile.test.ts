import "./isolate.ts";

import assert from "node:assert/strict";
import fs, { chmodSync, lstatSync, mkdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { err, ok } from "../src/core.ts";
import { checkCredentialParents, fileKey, readCredentialFile } from "../src/credfile.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const DEPS = defaultDeps();
const CAP = 16 * 1024;
const FIXTURE = "synthetic fixture";

function fixture(t: TestContext) {
  const box = makeSandbox(t);
  const parent = join(box.home, "outer");
  const dir = join(parent, "inner");
  mkdirSync(parent, { mode: 0o755 });
  mkdirSync(dir, { mode: 0o755 });
  const path = join(dir, "fixture");
  writeFileSync(path, FIXTURE, { mode: 0o600 });
  return { ...box, parent, dir, path };
}

test("TP-63: reads an exact-cap private file under parents with no group or world write bits", (t) => {
  const { path, home } = fixture(t);
  assert.deepEqual(readCredentialFile(path, home, FIXTURE.length, DEPS), ok(FIXTURE));
});

for (const [index, point] of [
  "home stat", "home realpath", "outer stat", "outer realpath", "inner stat", "inner realpath", "file open",
].entries()) {
  test(`an opt-out before the ${point} stops the credential read`, (t) => {
    const { path, home } = fixture(t);
    const stat = t.mock.method(fs, "lstatSync");
    const real = t.mock.method(fs, "realpathSync");
    const open = t.mock.method(fs, "openSync");
    syncBuiltinESMExports();
    t.after(() => { stat.mock.restore(); real.mock.restore(); open.mock.restore(); syncBuiltinESMExports(); });
    let checks = 0;
    assert.deepEqual(readCredentialFile(path, home, CAP, DEPS, () => checks++ >= index ? "off" : null), err("off"));
    assert.equal(stat.mock.callCount(), Math.ceil(index / 2));
    assert.equal(real.mock.callCount(), Math.floor(index / 2));
    assert.equal(open.mock.callCount(), 0);
  });
}

for (const mode of [0o640, 0o604, 0o644]) {
  test(`TP-63, TP-71: refuses a credential file with mode ${mode.toString(8)}`, (t) => {
    const { path, home } = fixture(t);
    chmodSync(path, mode);
    assert.deepEqual(readCredentialFile(path, home, CAP, DEPS), err("unsafe"));
    assert.deepEqual(fileKey(path, DEPS), err("unsafe"));
  });
}

test("TP-63: refuses an owned-path check with a different owner", (t) => {
  const { path, home } = fixture(t);
  const deps = { ...DEPS, uid: DEPS.uid + 1 };
  assert.deepEqual(checkCredentialParents(path, home, deps), err("unsafe"));
  assert.deepEqual(readCredentialFile(path, home, CAP, deps), err("unsafe"));
  assert.deepEqual(fileKey(path, deps), err("unsafe"));
});

for (const [level, mode] of [["home", 0o702], ["parent", 0o775], ["dir", 0o772]] as const) {
  test(`TP-63: refuses a writable ${level} folder`, (t) => {
    const box = fixture(t);
    chmodSync(box[level], mode);
    assert.deepEqual(readCredentialFile(box.path, box.home, CAP, DEPS), err("unsafe"));
  });
}

test("TP-63: refuses a symlink at the file", (t) => {
  const { path, home, dir } = fixture(t);
  const link = join(dir, "file-link");
  symlinkSync(path, link);
  assert.deepEqual(readCredentialFile(link, home, CAP, DEPS), err("unsafe"));
  assert.deepEqual(fileKey(link, DEPS), err("unsafe"));
});

test("TP-63: refuses a symlink in the parent path even inside the same home", (t) => {
  const { path, home, parent } = fixture(t);
  const moved = join(home, "moved");
  renameSync(parent, moved);
  symlinkSync(moved, parent);
  assert.deepEqual(checkCredentialParents(path, home, DEPS), err("unsafe"));
  assert.deepEqual(readCredentialFile(path, home, CAP, DEPS), err("unsafe"));
});

test("the parent check refuses a symlink above home even when home is a directory", (t) => {
  const { root } = fixture(t);
  const alias = join(root, "alias");
  symlinkSync(root, alias);
  const home = join(alias, "home");
  assert.ok(lstatSync(home).isDirectory());
  assert.deepEqual(checkCredentialParents(join(home, "outer", "inner", "fixture"), home, DEPS), err("unsafe"));
});

test("the parent check refuses a relative home", (t) => {
  const { path, home } = fixture(t);
  assert.deepEqual(checkCredentialParents(path, relative(process.cwd(), home), DEPS), err("unsafe"));
});

test("the parent check refuses a home that ends in /..", (t) => {
  const { path, parent } = fixture(t);
  assert.deepEqual(checkCredentialParents(path, `${parent}/..`, DEPS), err("unsafe"));
});

test("the parent check refuses a path equal to home", (t) => {
  const { home } = fixture(t);
  assert.deepEqual(checkCredentialParents(home, home, DEPS), err("unsafe"));
});

test("the parent check refuses a path outside the exact home", (t) => {
  const { home, xdg } = fixture(t);
  const outside = join(xdg, "fixture");
  writeFileSync(outside, FIXTURE, { mode: 0o600 });
  assert.deepEqual(readCredentialFile(outside, home, CAP, DEPS), err("unsafe"));
});

test("the parent check refuses paths with dot segments", (t) => {
  const { home, dir } = fixture(t);
  assert.deepEqual(readCredentialFile(`${dir}/../inner/fixture`, home, CAP, DEPS), err("unsafe"));
});

test("the parent check refuses a path with more than 256 parents", (t) => {
  const { home } = fixture(t);
  const path = join(home, ...Array<string>(256).fill("x"), "fixture");
  assert.deepEqual(checkCredentialParents(path, home, DEPS), err("unsafe"));
});

test("a missing parent or file gives only the missing code", (t) => {
  const { home } = fixture(t);
  const noFile = join(home, "absent");
  assert.deepEqual(readCredentialFile(join(noFile, "fixture"), home, CAP, DEPS), err("missing"));
  assert.deepEqual(readCredentialFile(noFile, home, CAP, DEPS), err("missing"));
  assert.deepEqual(fileKey(noFile, DEPS), err("missing"));
});

test("TP-63: the cap counts bytes, not characters", (t) => {
  const { path, home } = fixture(t);
  writeFileSync(path, "é".repeat(CAP / 2 + 1));
  assert.deepEqual(readCredentialFile(path, home, CAP, DEPS), err("too_large"));
});

test("the hold key is a digest of file identity, not content or path", (t) => {
  const { path, dir } = fixture(t);
  const at = new Date("2026-01-01T00:00:00Z");
  utimesSync(path, at, at);
  const key = fileKey(path, DEPS);
  assert.ok(key.ok);
  assert.match(key.value, /^[0-9a-f]{64}$/);
  const moved = join(dir, "moved");
  renameSync(path, moved);
  writeFileSync(moved, "X".repeat(FIXTURE.length));
  utimesSync(moved, at, at);
  assert.deepEqual(fileKey(moved, DEPS), key);
  utimesSync(moved, at, new Date(at.getTime() + 1_000));
  assert.notDeepEqual(fileKey(moved, DEPS), key);
});

test("the hold key changes when the file is replaced at the same size and time", (t) => {
  const { path, dir } = fixture(t);
  const at = new Date("2026-01-01T00:00:00Z");
  const replacement = join(dir, "replacement");
  writeFileSync(replacement, FIXTURE, { mode: 0o600 });
  utimesSync(path, at, at);
  utimesSync(replacement, at, at);
  const before = fileKey(path, DEPS);
  renameSync(replacement, path);
  const after = fileKey(path, DEPS);
  assert.ok(before.ok && after.ok);
  assert.notEqual(after.value, before.value);
});
