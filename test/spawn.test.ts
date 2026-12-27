import "./isolate.ts";

import assert from "node:assert/strict";
import { ChildProcess, exec, execFile, execFileSync, execSync, fork, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate as afterIo, setTimeout as wait } from "node:timers/promises";
import { asRow, err, ok } from "../src/core.ts";
import {
  AGY_USAGE_ARGS, AGY_VERSION_ARGS, CURSOR_KEYCHAIN_ARGS, GROK_USAGE_ARGS, GROK_VERSION_ARGS,
  checkCodexVersion, readCursorKeychain, resolveAgy, resolveCodex, resolveGrok, runAgy, runCodex, runGrok, startRefresh,
} from "../src/spawn.ts";
import { writeFakeCodex, type FakeMode } from "./fixtures/fake-codex.mjs";
import {
  AGY_CANARY, AGY_CANARY_REPLY, GROK_CANARY, grokCanaryReply, writeFakeAgy, writeFakeGrok, type FakeAgyMode,
} from "./fixtures/fake-agy.mjs";
import { installSuiteGuard, makeSandbox, runGuardedBin, SANDBOX_BASE, type Sandbox } from "./helpers.ts";

const verifyGuard = installSuiteGuard();
const posix = { skip: process.platform === "win32" };
const KEYCHAIN_GUARD_MESSAGE = "Keychain access is disabled in tests";
const BLOCKED_ARGS = ["--version", "find-generic-password"];

// Without a guard, these calls can only run Node, run an echo, or fail with ENOENT.
for (const [name, attempt] of [
  ["spawn", (box: Sandbox) => spawn(process.execPath, BLOCKED_ARGS, { env: box.env })],
  ["spawnSync", (box: Sandbox) => spawnSync(box.path("security"), { env: box.env })],
  ["spawnSync with a shell", (box: Sandbox) => spawnSync("echo security", { env: box.env, shell: true })],
  ["execFile", (box: Sandbox) => execFile(process.execPath, BLOCKED_ARGS, { env: box.env })],
  ["execFileSync", (box: Sandbox) => execFileSync(process.execPath, ["--version", "security"], { env: box.env })],
  ["exec", (box: Sandbox) => exec('echo "/usr/bin/security"', { env: box.env })],
  ["execSync", (box: Sandbox) => execSync("echo find-generic-password", { env: box.env })],
  ["fork", (box: Sandbox) => fork(process.execPath, BLOCKED_ARGS, { env: box.env, execArgv: ["--version"], silent: true })],
] as const) {
  test(`the suite guard blocks a keychain reference in ${name}`, async (t) => {
    const box = makeSandbox(t);
    await verifyGuard(1, async () => {
      assert.throws(() => attempt(box), { message: KEYCHAIN_GUARD_MESSAGE });
    });
  });
}

test("the suite guard lets an unrelated child start through", (t) => {
  const box = makeSandbox(t);
  const child = spawnSync(process.execPath, ["--version", "security-check"], { env: box.env, encoding: "utf8" });
  assert.equal(child.status, 0);
  assert.equal(child.stdout.trim(), process.version);
});

const SPAWN_IMPORT = 'import { spawnSync } from "node:child_process";';
const CAUGHT_START = `try { spawnSync(process.execPath, ${JSON.stringify(BLOCKED_ARGS)}); } catch {}`;

test("the guarded CLI child fails even when code catches the guard error", (t) => {
  const box = makeSandbox(t);
  const probe = box.path("caught-start.mjs");
  writeFileSync(probe, `${SPAWN_IMPORT}\n${CAUGHT_START}`);
  const child = runGuardedBin(["config"], box.env, "", [`--import=${probe}`]);
  assert.equal(child.status, 1);
  assert.equal(child.stderr, `${KEYCHAIN_GUARD_MESSAGE}\n`);
});

test("the suite fails even when a test catches the guard error", (t) => {
  const box = makeSandbox(t);
  const probe = box.path("caught-start.test.mjs");
  const helpers = new URL("./helpers.ts", import.meta.url).href;
  writeFileSync(probe, `
    import { installSuiteGuard } from ${JSON.stringify(helpers)};
    import { test } from "node:test";
    ${SPAWN_IMPORT}
    installSuiteGuard();
    test("catches an attempt", () => { ${CAUGHT_START} });
  `);
  const child = spawnSync(process.execPath, ["--test", probe], { env: box.env, encoding: "utf8" });
  assert.equal(child.status, 1);
  assert.match(child.stdout, /A test tried to use the network or keychain/);
});

function fake(t: TestContext, mode?: FakeMode) {
  const box = makeSandbox(t);
  mkdirSync(box.dataDir, { mode: 0o700 });
  const folder = box.path("fake codex ' bin");
  const path = writeFakeCodex(folder, mode);
  const env = { ...box.env, PATH: folder };
  const resolved = resolveCodex(env);
  assert.ok(resolved.ok);
  assert.equal(resolved.value.path, path);
  return { box, folder, env, path, codex: resolved.value, cwd: box.dataDir };
}

function assertChildEnv(text: string, expected: Readonly<Record<string, string>>, cwd: string): void {
  const child = asRow(JSON.parse(text));
  assert.ok(child);
  const actual = asRow(child["env"]);
  assert.ok(actual);
  // The fixture shell and macOS can add these after the spawn.
  const { PWD, SHLVL, __CF_USER_TEXT_ENCODING, ...env } = actual;
  if (PWD !== undefined) assert.equal(PWD, cwd);
  if (SHLVL !== undefined) assert.match(String(SHLVL), /^\d+$/);
  if (__CF_USER_TEXT_ENCODING !== undefined) {
    assert.match(String(__CF_USER_TEXT_ENCODING), /^0x[0-9A-Fa-f]+:0x[0-9A-Fa-f]+:0x[0-9A-Fa-f]+$/);
  }
  assert.deepEqual({ env, cwd: child["cwd"] }, { env: expected, cwd });
}

type KeychainDeps = NonNullable<Parameters<typeof readCursorKeychain>[1]>;
type KeychainStat = ReturnType<NonNullable<KeychainDeps["lstat"]>>;
type KeychainSpawn = NonNullable<KeychainDeps["spawn"]>;
const SYSTEM_BIN = "/usr/bin";
const SECURITY = "/usr/bin/security";
const REPLY = "synthetic keychain reply";

function stockMetadata(path: string): KeychainStat {
  return {
    uid: 0, mode: 0o755, isSymbolicLink: () => false,
    isDirectory: () => path === SYSTEM_BIN, isFile: () => path === SECURITY,
  };
}

function unusedKeychain() {
  const calls: string[] = [];
  const deps = {
    platform: "darwin",
    lstat: (path) => { calls.push(path); return stockMetadata(path); },
    spawn: () => { calls.push("spawn"); throw new Error("unexpected spawn"); },
  } satisfies KeychainDeps;
  return { calls, deps };
}

function nodeKeychain(t: TestContext, script: string) {
  const box = makeSandbox(t);
  const fake = box.path("keychain.mjs");
  writeFileSync(fake, script);
  const fakeSpawn: KeychainSpawn = (file, args, options) => {
    assert.equal(file, SECURITY);
    assert.equal(args, CURSOR_KEYCHAIN_ARGS);
    assert.deepEqual(options, {
      shell: false, detached: true, cwd: "/", stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: "/usr/bin:/bin", HOME: box.home },
    });
    return spawn(process.execPath, [fake], { ...options, cwd: box.root, env: { ...box.env, ...options.env } });
  };
  return { box, deps: { platform: "darwin", lstat: stockMetadata, spawn: fakeSpawn } as const };
}

test("the runner uses only the frozen keychain command and trims one trailing LF", posix, async (t) => {
  const { box, deps } = nodeKeychain(t, `process.stdout.write(${JSON.stringify(REPLY + "\n\n")});`);
  assert.deepEqual(CURSOR_KEYCHAIN_ARGS, ["find-generic-password", "-a", "cursor-user", "-s", "cursor-access-token", "-w"]);
  assert.equal(Object.isFrozen(CURSOR_KEYCHAIN_ARGS), true);
  assert.deepEqual(await readCursorKeychain({ homeDir: box.home }, deps), ok(REPLY + "\n"));
});

for (const platform of ["linux", "win32"] as const) {
  test(`the keychain runner refuses ${platform} before it checks metadata`, async (t) => {
    const { home } = makeSandbox(t);
    const { calls, deps } = unusedKeychain();
    const result = await readCursorKeychain({ homeDir: home }, { ...deps, platform });
    assert.deepEqual({ result, calls }, { result: err("unsupported"), calls: [] });
  });
}

test("a relative keychain home gives error and has no side effect", async () => {
  const { calls, deps } = unusedKeychain();
  const result = await readCursorKeychain({ homeDir: "relative" }, deps);
  assert.deepEqual({ result, calls }, { result: err("error"), calls: [] });
});

for (const [name, allowProbes, signal] of [
  ["a pre-abort", 2, AbortSignal.abort()],
  ["an initial refusal", 0, undefined],
  ["a refusal after the folder check", 1, undefined],
  ["a refusal just before spawn", 2, undefined],
] as const) {
  test(`the keychain runner stops without more side effects after ${name}`, async (t) => {
    const { home } = makeSandbox(t);
    const { calls, deps } = unusedKeychain();
    const result = await readCursorKeychain({
      homeDir: home, ...(signal === undefined ? {} : { signal }), mayStart: () => calls.length < allowProbes,
    }, deps);
    assert.deepEqual({ result, calls }, {
      result: err("aborted"), calls: signal ? [] : [SYSTEM_BIN, SECURITY].slice(0, allowProbes),
    });
  });
}

test("an abort during the last permission check prevents the start", async (t) => {
  const { home } = makeSandbox(t);
  const { calls, deps } = unusedKeychain();
  const controller = new AbortController();
  const result = await readCursorKeychain({
    homeDir: home, signal: controller.signal,
    mayStart: () => { if (calls.length === 2) controller.abort(); return true; },
  }, deps);
  assert.deepEqual({ result, calls }, { result: err("aborted"), calls: [SYSTEM_BIN, SECURITY] });
});

for (const [path, wrongType] of [[SYSTEM_BIN, { isDirectory: () => false }], [SECURITY, { isFile: () => false }]] as const) {
  for (const [reason, fields] of [
    ["link", { isSymbolicLink: () => true }], ["non-root owner", { uid: 501 }],
    ["group-write bit", { mode: 0o775 }], ["world-write bit", { mode: 0o757 }], ["wrong type", wrongType],
  ] as const) {
    test(`a ${reason} on ${path} gives unsafe before spawn`, async (t) => {
      const { home } = makeSandbox(t);
      const { calls, deps } = unusedKeychain();
      const lstat = (name: string) => ({ ...stockMetadata(name), ...(name === path ? fields : {}) });
      const result = await readCursorKeychain({ homeDir: home }, { ...deps, lstat });
      assert.deepEqual({ result, calls }, { result: err("unsafe"), calls: [] });
    });
  }
}

test("a failed keychain binary stat gives unsafe before spawn", async (t) => {
  const { home } = makeSandbox(t);
  const { calls, deps } = unusedKeychain();
  const lstat = (name: string) => {
    if (name === SECURITY) throw new Error(REPLY);
    return stockMetadata(name);
  };
  const result = await readCursorKeychain({ homeDir: home }, { ...deps, lstat });
  assert.deepEqual({ result, calls }, { result: err("unsafe"), calls: [] });
});

test("macOS system keychain metadata passes without a real child start", { skip: process.platform !== "darwin" }, async (t) => {
  const { home } = makeSandbox(t);
  const { calls, deps: { spawn } } = unusedKeychain();
  const result = await readCursorKeychain({ homeDir: home }, { spawn });
  assert.deepEqual({ result, calls }, { result: err("error"), calls: ["spawn"] });
});

for (const [code, reason] of [[44, "missing"], [36, "denied"], [51, "denied"], [128, "denied"]] as const) {
  test(`keychain exit ${code} gives ${reason} with no reply text`, posix, async (t) => {
    const { box, deps } = nodeKeychain(t, `process.stdout.write(${JSON.stringify(REPLY)}, () => process.exit(${code}));`);
    assert.deepEqual(await readCursorKeychain({ homeDir: box.home }, deps), err(reason));
  });
}

test("a signal exit gives denied with no reply text", posix, async (t) => {
  const { box, deps } = nodeKeychain(t, `process.stdout.write(${JSON.stringify(REPLY)}, () => process.kill(process.pid, "SIGTERM"));`);
  assert.deepEqual(await readCursorKeychain({ homeDir: box.home }, deps), err("denied"));
});

for (const bytes of [8_192, 8_193]) {
  test(`the keychain runner applies its byte limit at ${bytes} bytes of stdout`, posix, async (t) => {
    const text = "é".repeat(4_096) + (bytes === 8_192 ? "" : "x");
    const { box, deps } = nodeKeychain(t, `process.stdout.write(${JSON.stringify(text)});`);
    const expected = bytes === 8_192 ? ok(text) : err("output_limit");
    assert.deepEqual(await readCursorKeychain({ homeDir: box.home }, deps), expected);
  });
}

function watchKeychainBuffer(t: TestContext): () => Buffer | undefined {
  const buffers: Buffer[] = [];
  const allocate = Buffer.alloc;
  t.mock.method(Buffer, "alloc", (...args: Parameters<typeof Buffer.alloc>) => {
    const buffer = allocate(...args);
    if (buffer.length === 8_192) buffers.push(buffer);
    return buffer;
  });
  return () => buffers[0];
}

for (const [name, result] of [
  ["success", ok(REPLY)], ["missing", err("missing")], ["denied", err("denied")],
  ["child error", err("error")], ["stream error", err("error")],
  ["aborted", err("aborted")], ["output_limit", err("output_limit")],
] as const) {
  test(`the capture buffer is zeroed after ${name}`, async (t) => {
    const { home } = makeSandbox(t);
    const buffer = watchKeychainBuffer(t);
    const controller = new AbortController();
    const stdout = new PassThrough();
    const child = Object.assign(new ChildProcess(), { stdout });
    const answer = readCursorKeychain({ homeDir: home, signal: controller.signal }, {
      platform: "darwin", lstat: stockMetadata, spawn: () => child,
    });
    stdout.write(REPLY);
    if (name === "child error") child.emit("error", new Error(REPLY));
    else if (name === "stream error") stdout.emit("error", new Error(REPLY));
    else if (name === "output_limit") stdout.write(Buffer.alloc(8_193));
    else if (name === "aborted") controller.abort();
    else child.emit("close", { success: 0, missing: 44, denied: 36 }[name]);
    assert.deepEqual(await answer, result);
    const captured = buffer();
    assert.ok(captured);
    assert.equal(captured.every((byte) => byte === 0), true);
  });
}

test("the three-second keychain timeout kills a descendant and clears stdout", posix, async (t) => {
  const { box, deps } = nodeKeychain(t, `
    import { spawn } from "node:child_process";
    process.stdout.write(${JSON.stringify(REPLY)});
    const { HOME, TOKENMETER_DATA_DIR, TMPDIR } = process.env;
    spawn(process.execPath, ["descendant.mjs"], { env: { HOME, TOKENMETER_DATA_DIR, TMPDIR }, stdio: "ignore" });
    setTimeout(() => {}, 6_000);
  `);
  writeFileSync(box.path("descendant.mjs"), `
    import { writeFileSync } from "node:fs";
    process.on("SIGTERM", () => writeFileSync("term", "1"));
    setTimeout(() => writeFileSync("survivor", "1"), 3_550);
  `);
  const buffer = watchKeychainBuffer(t);
  assert.deepEqual(await readCursorKeychain({ homeDir: box.home }, deps), err("timeout"));
  const captured = buffer();
  assert.ok(captured);
  assert.equal(captured.every((byte) => byte === 0), true);
  assert.equal(existsSync(box.path("term")), true);
  await wait(1_000);
  assert.equal(existsSync(box.path("survivor")), false);
});

test("Codex is off on Windows even if PATH is set", () => {
  assert.deepEqual(resolveCodex({ PATH: process.cwd() }, "win32"), err("missing"));
});

test("the Codex child PATH contains only eligible absolute folders", posix, async (t) => {
  const { box, folder, env, path, cwd } = fake(t, "env");
  for (const name of ["codex", "node"]) {
    writeFileSync(box.path("data", name), "#!/bin/sh\n: > marker\n", { mode: 0o700 });
  }
  const shared = box.path("shared");
  const other = box.path("other-owner");
  mkdirSync(shared);
  chmodSync(shared, 0o770);
  mkdirSync(other, { mode: 0o700 });
  const uid = statSync(folder).uid + 1;
  const stat = (name: string) => Object.assign(statSync(name), { uid: name === other ? uid + 1 : uid });
  const relativePath = relative(process.cwd(), cwd);
  const dirtyPath = [relativePath, "", shared, other, folder, folder, ""].join(delimiter);
  assert.deepEqual(resolveCodex({ PATH: relativePath }), err("missing"));
  const resolved = resolveCodex({ ...env, PATH: dirtyPath }, process.platform, { uid, stat });
  assert.ok(resolved.ok);
  assert.equal(resolved.value.path, path);
  const result = await runCodex(resolved.value, ["app-server"], { cwd, env: { ...env, PATH: dirtyPath, CODEX_HOME: "" } }, {
    onLine: (line) => ok(line),
    onExit: () => err("no_line"),
  });
  assert.ok(result.ok);
  assertChildEnv(result.value, { PATH: folder, HOME: box.home, TMPDIR: box.tmp }, cwd);
  assert.equal(resolved.value.searchPath, folder);
  assert.equal(existsSync(box.path("data", "marker")), false);
});

test("Codex lookup accepts root owners and refuses a different user as the file owner", posix, (t) => {
  const { env, path, folder } = fake(t);
  const uid = statSync(path).uid + 1;
  const stat = (name: string) => Object.assign(statSync(name), { uid: name === folder ? 0 : uid + 1 });
  assert.ok(resolveCodex(env, process.platform, { uid, stat: (name) => Object.assign(statSync(name), { uid: 0 }) }).ok);
  assert.deepEqual(resolveCodex(env, process.platform, { uid, stat }), err("missing"));
});

test("the refresh does not start from a shared-write bin folder when the data folder is absent", posix, (t) => {
  const box = makeSandbox(t);
  const folder = box.path("bin");
  const bin = box.path("bin", "refresh.js");
  mkdirSync(folder);
  chmodSync(folder, 0o770);
  writeFileSync(bin, "// Fixture only.\n");
  assert.deepEqual(startRefresh(bin, box.dataDir, box.env, false), err("error"));
});

test("an executable and a symlink target in a group-writable folder are refused", posix, (t) => {
  const { box, folder, env, codex } = fake(t);
  const links = box.path("links");
  mkdirSync(links, { mode: 0o700 });
  symlinkSync(codex.path, box.path("links", "codex"));
  const linked = resolveCodex({ PATH: links });
  assert.ok(linked.ok);
  assert.equal(linked.value.path, codex.path);
  assert.equal(linked.value.binKey, codex.binKey);
  chmodSync(folder, 0o770);
  assert.deepEqual(resolveCodex(env), err("missing"));
  assert.deepEqual(resolveCodex({ PATH: links }), err("missing"));
});

test("candidates must be regular executable files", posix, (t) => {
  const { box, env, path } = fake(t);
  for (const mode of [0o600, 0o770, 0o707]) {
    chmodSync(path, mode);
    assert.deepEqual(resolveCodex(env), err("missing"));
  }
  mkdirSync(box.path("directory"), { mode: 0o700 });
  mkdirSync(box.path("directory", "codex"), { mode: 0o700 });
  assert.deepEqual(resolveCodex({ PATH: box.path("directory") }), err("missing"));
});

test("the child has only the allowed environment and uses the data folder", posix, async (t) => {
  const { box, codex, env, cwd } = fake(t, "env");
  const allowed = {
    HOME: box.home, CODEX_HOME: box.home, TMPDIR: box.tmp, LANG: "C", LC_ALL: "C",
    HTTP_PROXY: "http://proxy.invalid", HTTPS_PROXY: "http://proxy.invalid", NO_PROXY: "localhost",
    ALL_PROXY: "http://proxy.invalid", http_proxy: "http://proxy.invalid", https_proxy: "http://proxy.invalid",
    no_proxy: "localhost", all_proxy: "http://proxy.invalid", SSL_CERT_FILE: box.path("ca"), SSL_CERT_DIR: box.root,
    PATH: env.PATH,
  };
  const child = await runCodex(codex, ["app-server"], {
    cwd,
    env: {
      ...allowed, CANARY_SECRET: "canary", NODE_OPTIONS: "not-a-node-option",
      OPENAI_API_KEY: "canary", CODEX_API_KEY: "canary", RUST_LOG: "trace",
    },
  }, { onLine: (line) => ok(line), onExit: () => err("no_line") });
  assert.ok(child.ok);
  assertChildEnv(child.value, allowed, cwd);
});

test("the app-server exits cleanly on stdin EOF, as in Codex 0.165.0", posix, async (t) => {
  const { codex, cwd, env } = fake(t);
  const lines: string[] = [];
  const result = await runCodex(codex, ["app-server"], { cwd, env }, {
    onLine: (line) => { lines.push(line); },
    onExit: () => ok(lines),
  });
  assert.deepEqual(result, ok(["eof"]));
});

test("the session can send another request and read split UTF-8 lines", posix, async (t) => {
  const { codex, cwd, env } = fake(t, "split");
  const lines: string[] = [];
  const result = await runCodex(codex, ["app-server"], { cwd, env }, {
    initialInput: "initialize\n",
    onLine: (line, send) => {
      lines.push(line);
      if (lines.length === 2) return ok(lines);
      return send("follow-up\n") ? undefined : err("write_failed");
    },
    onExit: () => err("ended_early"),
  });
  assert.deepEqual(result, ok(["aé", "b"]));
});

for (const [mode, error] of [["hang", "timeout"], ["wide", "output_limit"]] as const) {
  test(`the ${error} path stops descendants that ignore SIGTERM`, posix, async (t) => {
    const { box, codex, cwd, env } = fake(t, mode);
    const result = await runCodex(codex, ["app-server"], { cwd, env, timeoutMs: 2_000 }, {
      initialInput: "initialize\n", onLine: () => undefined, onExit: () => ok(undefined),
    });
    assert.deepEqual(result, err(error));
    assert.equal(existsSync(box.path("data", "term")), true);
    await wait(350);
    assert.equal(existsSync(box.path("data", "survivor")), false);
  });
}

test("stdout has a 256 KiB total cap even when each line fits", posix, async (t) => {
  const { codex, cwd, env } = fake(t, "many");
  const result = await runCodex(codex, ["app-server"], { cwd, env }, {
    onLine: () => undefined, onExit: () => ok(undefined),
  });
  assert.deepEqual(result, err("output_limit"));
});

test("an abort stops an active session", posix, async (t) => {
  const { box, codex, cwd, env } = fake(t, "hang");
  const controller = new AbortController();
  const result = await runCodex(codex, ["app-server"], { cwd, env, signal: controller.signal }, {
    onLine: () => { controller.abort(); }, onExit: () => ok(undefined),
  });
  assert.deepEqual(result, err("aborted"));
  assert.equal(existsSync(box.path("data", "term")), true);
});

for (const [mode, arg, reason] of [
  ["hang", "app-server", "timeout"],
  ["wide", "app-server", "output_limit"],
  ["fail", "--version", "error"],
] as const) {
  test(`the stop hook can replace ${reason} with a result`, posix, async (t) => {
    const { codex, cwd, env } = fake(t, mode);
    const result = await runCodex(codex, [arg], { cwd, env, timeoutMs: 1_000 }, {
      onLine: () => undefined, onExit: () => err("early_exit"), onStop: (stop) => ok(stop),
    });
    assert.deepEqual(result, ok(reason));
  });
}

test("the stop hook replaces abort once, even when the data handler fails after the abort", posix, async (t) => {
  const { codex, cwd, env } = fake(t, "hang");
  const controller = new AbortController();
  const reasons: string[] = [];
  const result = await runCodex(codex, ["app-server"], { cwd, env, signal: controller.signal }, {
    onLine: () => { controller.abort(); throw new Error("test callback failure"); },
    onExit: () => err("early_exit"),
    onStop: (reason) => { reasons.push(reason); return err("held_result"); },
  });
  assert.deepEqual({ result, reasons }, { result: err("held_result"), reasons: ["aborted"] });
});

test("a child error after the abort does not call the stop hook again", posix, async (t) => {
  const { box, codex, cwd, env } = fake(t);
  const controller = new AbortController();
  const reasons: string[] = [];
  const stopped = runCodex({ ...codex, path: box.path("missing", "codex") }, ["app-server"], { cwd, env, signal: controller.signal }, {
    onLine: () => undefined, onExit: () => err("early_exit"),
    onStop: (reason) => { reasons.push(reason); return ok(reason); },
  });
  controller.abort();
  const result = await stopped;
  await afterIo();
  assert.deepEqual({ result, reasons }, { result: ok("aborted"), reasons: ["aborted"] });
});

test("a stop hook that aborts the signal does not run again", posix, async (t) => {
  const { codex, cwd, env } = fake(t, "wide");
  const controller = new AbortController();
  const reasons: string[] = [];
  const result = await runCodex(codex, ["app-server"], { cwd, env, signal: controller.signal }, {
    onLine: () => undefined,
    onExit: () => err("early_exit"),
    onStop: (reason) => { reasons.push(reason); controller.abort(); return ok(reason); },
  });
  assert.deepEqual({ result, reasons }, { result: ok("output_limit"), reasons: ["output_limit"] });
});

for (const outcome of ["undefined", "throw"] as const) {
  test(`the plain stop reason survives when the stop hook gives ${outcome}`, posix, async (t) => {
    const { codex, cwd, env } = fake(t, "eof");
    const reasons: string[] = [];
    const result = await runCodex(codex, ["app-server"], { cwd, env }, {
      onLine: () => { throw new Error("test callback failure"); },
      onExit: () => err("early_exit"),
      onStop: (reason) => {
        reasons.push(reason);
        if (outcome === "throw") throw new Error("test hook failure");
        return undefined;
      },
    });
    assert.deepEqual({ result, reasons }, { result: err("error"), reasons: ["error"] });
  });
}

test("a pre-aborted session does not call the stop hook", posix, async (t) => {
  const { codex, cwd, env } = fake(t, "eof");
  const result = await runCodex(codex, ["app-server"], { cwd, env, signal: AbortSignal.abort() }, {
    onLine: () => undefined, onExit: () => err("early_exit"), onStop: () => ok("unexpected"),
  });
  assert.deepEqual(result, err("aborted"));
});

test("version support is cached by binary identity and a changed mtime ends the cache hit", posix, async (t) => {
  const { box, codex, path, cwd, env } = fake(t);
  const calls = box.path("data", "version-calls");
  assert.equal(existsSync(calls), false, "resolution alone starts no process");
  assert.match(codex.binKey, /^[0-9a-f]{64}$/);
  assert.deepEqual(await checkCodexVersion(codex, { cwd, env }), ok(undefined));
  assert.deepEqual(await checkCodexVersion(codex, { cwd, env }), ok(undefined));
  assert.equal(readFileSync(calls, "utf8"), "1\n");
  utimesSync(path, 1_700_000_000, 1_700_000_000);
  const changed = resolveCodex(env);
  assert.ok(changed.ok);
  assert.equal(changed.value.path, path);
  assert.notEqual(changed.value.binKey, codex.binKey);
  assert.deepEqual(await checkCodexVersion(changed.value, { cwd, env }), ok(undefined));
  assert.equal(readFileSync(calls, "utf8"), "1\n1\n");
});

for (const kind of ["link", "shared"] as const) {
  test(`a ${kind} version cache cannot approve an old binary`, posix, async (t) => {
    const { box, codex, cwd, env } = fake(t, "old");
    const cache = box.path("data", "codex-version.json");
    const digest = JSON.stringify(codex.binKey);
    if (kind === "link") {
      const target = box.path("digest");
      writeFileSync(target, digest, { mode: 0o600 });
      symlinkSync(target, cache);
    } else {
      writeFileSync(cache, digest);
      chmodSync(cache, 0o644);
    }
    assert.deepEqual(await checkCodexVersion(codex, { cwd, env }), err("old"));
  });
}

for (const [mode, error] of [["old", "old"], ["bad", "shape"], ["large", "output_limit"], ["fail", "error"]] as const) {
  test(`version probe returns ${error} for ${mode} output`, posix, async (t) => {
    const { codex, cwd, env } = fake(t, mode);
    assert.deepEqual(await checkCodexVersion(codex, { cwd, env }), err(error));
  });
}

function fakeAgy(t: TestContext, mode?: FakeAgyMode) {
  const box = makeSandbox(t);
  mkdirSync(box.dataDir, { mode: 0o700 });
  const folder = box.path("fake agy ' ; bin");
  const path = writeFakeAgy(folder, mode);
  const env = { ...box.env, PATH: folder };
  const resolved = resolveAgy(env);
  assert.ok(resolved.ok, "the runner resolves the sandbox executable");
  assert.equal(resolved.value.path, path);
  return { box, folder, path, env, agy: resolved.value, cwd: box.dataDir };
}

test("agy accepts a root-owned executable but not a file that another user owns", posix, (t) => {
  const { env, path } = fakeAgy(t);
  const deps = { uid: 125, stat: (name: string) => Object.assign(statSync(name), { uid: 0 }) };
  assert.ok(resolveAgy(env, { deps }).ok);
  const stat = (name: string) => Object.assign(statSync(name), { uid: name === path ? 126 : 0 });
  assert.deepEqual(resolveAgy(env, { deps: { ...deps, stat } }), err("missing"));
});

test("agy resolves a private executable through a link but refuses shared and non-executable targets", posix, (t) => {
  const { box, folder, path, env, agy } = fakeAgy(t);
  const links = box.path("links");
  mkdirSync(links, { mode: 0o700 });
  symlinkSync(path, box.path("links", "agy"));
  assert.deepEqual(resolveAgy({ PATH: links }), ok({ ...agy, searchPath: links }));
  chmodSync(path, 0o600);
  assert.deepEqual(resolveAgy(env), err("missing"));
  chmodSync(path, 0o700);
  chmodSync(folder, 0o770);
  assert.deepEqual(resolveAgy(env), err("missing"));
  assert.deepEqual(resolveAgy({ PATH: links }), err("missing"));
});

test("agy lookup makes no further probe after permission changes", posix, (t) => {
  const { folder, env } = fakeAgy(t);
  const probes: string[] = [];
  const stat = (path: string) => { probes.push(path); return statSync(path); };
  const result = resolveAgy(env, { deps: { stat, uid: statSync(folder).uid }, mayContinue: () => probes.length === 0 });
  assert.deepEqual({ result, probes }, { result: err("aborted"), probes: [folder] });
});

test("agy uses only its allowed environment in the data folder and gets EOF on stdin", posix, async (t) => {
  const { box, agy, env, cwd, folder } = fakeAgy(t, "env");
  const allowed = {
    PATH: folder, HOME: box.home, TMPDIR: box.tmp, LANG: "C", LC_ALL: "C",
    HTTP_PROXY: "http://proxy.invalid", HTTPS_PROXY: "http://proxy.invalid", NO_PROXY: "localhost",
    ALL_PROXY: "http://proxy.invalid", http_proxy: "http://proxy.invalid", https_proxy: "http://proxy.invalid",
    no_proxy: "localhost", all_proxy: "http://proxy.invalid", SSL_CERT_FILE: box.path("ca"), SSL_CERT_DIR: box.root,
  };
  const result = await runAgy(agy, AGY_USAGE_ARGS, {
    cwd,
    env: { ...env, ...allowed, PATH: process.cwd(), CODEX_HOME: box.home, NODE_OPTIONS: "ignored", GEMINI_API_KEY: AGY_CANARY },
  });
  assert.ok(result.ok);
  assertChildEnv(result.value, allowed, cwd);
  assert.equal(readFileSync(box.path("data", "agy-usage-calls"), "utf8"), '["usage","--json"]\n');
});

test("agy returns only stdout on success", posix, async (t) => {
  const { box, agy, env, cwd } = fakeAgy(t);
  const usage = JSON.stringify(AGY_CANARY_REPLY, null, 2) + "\n";
  writeFileSync(box.path("data", "agy-replies.json"), JSON.stringify({ usage, stderr: AGY_CANARY + "-stderr" }));
  assert.deepEqual(await runAgy(agy, AGY_USAGE_ARGS, { env, cwd }), ok(usage));
});

test("an agy failure returns a fixed code and no reply text", posix, async (t) => {
  const { box, agy, env, cwd } = fakeAgy(t);
  writeFileSync(box.path("data", "agy-replies.json"), JSON.stringify({ usage: AGY_CANARY, stderr: AGY_CANARY, exitCode: 1 }));
  assert.deepEqual(await runAgy(agy, AGY_USAGE_ARGS, { env, cwd }), err("error"));
});

test("agy does not start after a refusal or a pre-abort", posix, async (t) => {
  const { box, agy, env, cwd } = fakeAgy(t);
  for (const args of [AGY_USAGE_ARGS, AGY_VERSION_ARGS]) {
    assert.deepEqual(await runAgy(agy, args, { env, cwd, mayStart: () => false }), err("aborted"));
    assert.deepEqual(await runAgy(agy, args, { env, cwd, signal: AbortSignal.abort() }), err("aborted"));
  }
  assert.equal(existsSync(box.path("data", "agy-usage-calls")), false);
  assert.equal(existsSync(box.path("data", "agy-version-calls")), false);
});

test("agy accepts 256 KiB of stdout on one line and refuses one extra byte", posix, async (t) => {
  const { box, agy, env, cwd } = fakeAgy(t);
  const capped = "é".repeat(128 * 1024);
  const replies = box.path("data", "agy-replies.json");
  writeFileSync(replies, JSON.stringify({ usage: capped }));
  assert.deepEqual(await runAgy(agy, AGY_USAGE_ARGS, { env, cwd }), ok(capped));
  writeFileSync(replies, JSON.stringify({ usage: capped + "x" }));
  assert.deepEqual(await runAgy(agy, AGY_USAGE_ARGS, { env, cwd }), err("output_limit"));
});

test("the default agy timeout stops descendants that ignore SIGTERM", posix, async (t) => {
  const { box, agy, env, cwd } = fakeAgy(t, "hang");
  assert.deepEqual(await runAgy(agy, AGY_USAGE_ARGS, { env, cwd, timeoutMs: 5_001 }), err("error"));
  assert.deepEqual(await runAgy(agy, AGY_USAGE_ARGS, { env, cwd }), err("timeout"));
  assert.equal(existsSync(box.path("data", "agy-term")), true);
  await wait(350);
  assert.equal(existsSync(box.path("data", "agy-survivor")), false);
});

function fakeGrok(t: TestContext, mode?: FakeAgyMode) {
  const box = makeSandbox(t);
  mkdirSync(box.dataDir, { mode: 0o700 });
  const folder = box.path("fake grok ' ; bin");
  const path = writeFakeGrok(folder, box.dataDir, mode);
  const env = { ...box.env, PATH: folder };
  const resolved = resolveGrok(env);
  assert.ok(resolved.ok, "the runner resolves the sandbox executable");
  assert.equal(resolved.value.path, path);
  return { box, folder, path, env, grok: resolved.value };
}

// The caller creates the .bin folder or link itself.
function packageBin(box: Sandbox, project: string): string {
  mkdirSync(box.path(project, "node_modules"), { recursive: true, mode: 0o700 });
  return box.path(project, "node_modules", ".bin");
}

test("the child guard refuses a grok outside the test sandbox", (t) => {
  const box = makeSandbox(t);
  // No file is at this path, so nothing can run here even without the guard.
  const outside = join(SANDBOX_BASE, "..", "no-such-folder", "grok");
  const env = { PATH: box.root, HOME: box.home, GROK_DISABLE_AUTOUPDATER: "1" };
  assert.throws(
    () => spawn(outside, GROK_VERSION_ARGS, { shell: false, detached: true, cwd: box.root, env }),
    /TOKENMETER_DATA_DIR must point inside the test sandbox/,
  );
});

test("the child guard lets only a sandbox grok start in /", (t) => {
  const box = makeSandbox(t);
  // No file is at these paths, so nothing can run here even without the guard.
  const env = { PATH: box.root, HOME: box.home };
  const outside = join(SANDBOX_BASE, "..", "no-such-folder", "grok");
  for (const [file, cwd] of [
    [box.path("none", "agy"), "/"], [box.path("none", "codex"), "/"], [outside, "/"],
    [box.path("none", "grok"), "//"], [box.path("none", "grok"), join(SANDBOX_BASE, "..")],
  ] as const) {
    assert.throws(
      () => spawn(file, ["--version"], { shell: false, detached: true, cwd, env }),
      /TOKENMETER_DATA_DIR must point inside the test sandbox/,
      `${file} in ${cwd}`,
    );
  }
});

test("grok in a node_modules/.bin folder is skipped, also through a trailing slash or a link", posix, (t) => {
  const box = makeSandbox(t);
  const skipped = packageBin(box, "project");
  writeFakeGrok(skipped, box.dataDir);
  const later = box.path("later");
  const expected = writeFakeGrok(later, box.dataDir);
  const linkToSkipped = box.path("link-to-package");
  symlinkSync(skipped, linkToSkipped);
  // This one has the name of a package folder, but the folder behind the link does not.
  const plain = box.path("plain");
  writeFakeGrok(plain, box.dataDir);
  const skippedName = packageBin(box, "other");
  symlinkSync(plain, skippedName);
  for (const folder of [skipped, `${skipped}/`, linkToSkipped, skippedName]) {
    assert.deepEqual(resolveGrok({ PATH: folder }), err("missing"), folder);
    const resolved = resolveGrok({ PATH: [folder, later].join(delimiter) });
    assert.ok(resolved.ok, folder);
    assert.deepEqual([resolved.value.path, resolved.value.searchPath], [expected, later], folder);
  }
});

test("grok lookup skips a PATH folder that cannot be resolved", posix, (t) => {
  const { box, folder } = fakeGrok(t);
  const gone = box.path("gone");
  const deps = { uid: statSync(folder).uid, stat: (name: string) => statSync(name === gone ? folder : name) };
  const resolved = resolveGrok({ PATH: [gone, folder].join(delimiter) }, { deps });
  assert.ok(resolved.ok);
  assert.equal(resolved.value.searchPath, folder);
});

test("grok lookup makes no further probe after permission changes", posix, (t) => {
  const { folder, env } = fakeGrok(t);
  const probes: string[] = [];
  const stat = (path: string) => { probes.push(path); return statSync(path); };
  const result = resolveGrok(env, { deps: { stat, uid: statSync(folder).uid }, mayContinue: () => probes.length === 0 });
  assert.deepEqual({ result, probes }, { result: err("aborted"), probes: [folder] });
});

test("the codex and agy lookups still use a node_modules/.bin folder", posix, (t) => {
  const box = makeSandbox(t);
  const agyFolder = packageBin(box, "agy-project");
  const codexFolder = packageBin(box, "codex-project");
  writeFakeAgy(agyFolder);
  writeFakeCodex(codexFolder);
  assert.ok(resolveAgy({ PATH: agyFolder }).ok);
  assert.ok(resolveCodex({ PATH: codexFolder }).ok);
});

test("grok gets only its allowed environment, starts in / and gets EOF on stdin", posix, async (t) => {
  const { box, folder, env } = fakeGrok(t, "env");
  const skipped = packageBin(box, "project");
  mkdirSync(skipped, { mode: 0o700 });
  const resolved = resolveGrok({ ...env, PATH: [skipped, folder].join(delimiter) });
  assert.ok(resolved.ok);
  const copied = {
    HOME: box.home, TMPDIR: box.tmp, LANG: "C", LC_ALL: "C",
    HTTP_PROXY: "http://proxy.invalid", HTTPS_PROXY: "http://proxy.invalid", NO_PROXY: "localhost",
    ALL_PROXY: "http://proxy.invalid", http_proxy: "http://proxy.invalid", https_proxy: "http://proxy.invalid",
    no_proxy: "localhost", all_proxy: "http://proxy.invalid", SSL_CERT_FILE: box.path("ca"), SSL_CERT_DIR: box.root,
  };
  // The fake answers only after the end of stdin.
  const result = await runGrok(resolved.value, GROK_USAGE_ARGS, {
    env: {
      ...copied, PATH: skipped, NODE_OPTIONS: "ignored", CODEX_HOME: box.home,
      GROK_HOME: box.home, GROK_API_KEY: GROK_CANARY, GROK_BASE_URL: "http://base.invalid", GROK_DISABLE_AUTOUPDATER: "0",
      XAI_API_KEY: GROK_CANARY, XAI_BASE_URL: "http://base.invalid", OPENAI_BASE_URL: "http://base.invalid",
    },
  });
  assert.ok(result.ok);
  assertChildEnv(result.value, { ...copied, PATH: folder, GROK_DISABLE_AUTOUPDATER: "1" }, "/");
  assert.equal(readFileSync(box.path("data", "grok-usage-calls"), "utf8"), '["usage","--json"]\n');
});

test("grok returns only stdout on success", posix, async (t) => {
  const { box, grok, env } = fakeGrok(t);
  const usage = JSON.stringify(grokCanaryReply(Date.parse("2026-12-08T13:20:00Z"))) + "\n";
  writeFileSync(box.path("data", "grok-replies.json"), JSON.stringify({ usage, stderr: GROK_CANARY + "-stderr" }));
  assert.deepEqual(await runGrok(grok, GROK_USAGE_ARGS, { env }), ok(usage));
});

test("grok starts only with the two fixed argument lists", posix, async (t) => {
  const { box, grok, env } = fakeGrok(t);
  for (const args of [["usage"], ["usage", "--json", "--extra"], ["--help"], ["login"], ["--version", "--json"]]) {
    const refused = await runGrok(grok, args as unknown as typeof GROK_USAGE_ARGS, { env });
    assert.deepEqual(refused, err("error"), args.join(" "));
  }
  assert.equal(existsSync(box.path("data", "grok-usage-calls")), false);
  assert.equal(existsSync(box.path("data", "grok-version-calls")), false);
  writeFileSync(box.path("data", "grok-replies.json"), JSON.stringify({ version: "grok 9.8.7\n" }));
  assert.deepEqual(await runGrok(grok, ["--version"], { env }), ok("grok 9.8.7\n"));
});

test("grok does not start after a refusal or a pre-abort", posix, async (t) => {
  const { box, grok, env } = fakeGrok(t);
  for (const args of [GROK_USAGE_ARGS, GROK_VERSION_ARGS]) {
    assert.deepEqual(await runGrok(grok, args, { env, mayStart: () => false }), err("aborted"));
    assert.deepEqual(await runGrok(grok, args, { env, signal: AbortSignal.abort() }), err("aborted"));
  }
  assert.equal(existsSync(box.path("data", "grok-usage-calls")), false);
  assert.equal(existsSync(box.path("data", "grok-version-calls")), false);
});

for (const [command, args, cap] of [
  ["usage", GROK_USAGE_ARGS, 16 * 1024], ["version", GROK_VERSION_ARGS, 4 * 1024],
] as const) {
  test(`grok accepts ${cap} bytes of ${command} stdout and refuses one extra byte`, posix, async (t) => {
    const { box, grok, env } = fakeGrok(t);
    const capped = "é".repeat(cap / 2);
    const replies = box.path("data", "grok-replies.json");
    writeFileSync(replies, JSON.stringify({ [command]: capped }));
    const passed = await runGrok(grok, args, { env });
    assert.ok(passed.ok && passed.value === capped, "the answer at the cap passes");
    writeFileSync(replies, JSON.stringify({ [command]: capped + "x" }));
    assert.deepEqual(await runGrok(grok, args, { env }), err("output_limit"));
  });
}

test("grok refuses a time limit above 15 s for usage and above 5 s for the version", posix, async (t) => {
  const { box, grok, env } = fakeGrok(t);
  writeFileSync(box.path("data", "grok-replies.json"), JSON.stringify({ usage: "u", version: "v" }));
  assert.deepEqual(await runGrok(grok, GROK_USAGE_ARGS, { env, timeoutMs: 15_001 }), err("error"));
  assert.deepEqual(await runGrok(grok, GROK_VERSION_ARGS, { env, timeoutMs: 5_001 }), err("error"));
  assert.equal(existsSync(box.path("data", "grok-usage-calls")), false);
  assert.equal(existsSync(box.path("data", "grok-version-calls")), false);
  assert.deepEqual(await runGrok(grok, GROK_USAGE_ARGS, { env, timeoutMs: 15_000 }), ok("u"));
  assert.deepEqual(await runGrok(grok, GROK_VERSION_ARGS, { env, timeoutMs: 5_000 }), ok("v"));
});

test("a hanging grok call gives timeout and is stopped with its descendants", posix, async (t) => {
  const { box, grok, env } = fakeGrok(t, "hang");
  // Two Node processes must start before the limit, also on a loaded machine.
  assert.deepEqual(await runGrok(grok, GROK_USAGE_ARGS, { env, timeoutMs: 2_000 }), err("timeout"));
  assert.equal(existsSync(box.path("data", "grok-term")), true);
  await wait(350);
  assert.equal(existsSync(box.path("data", "grok-survivor")), false);
});

test("no caller can choose the folder of a grok run", posix, async (t) => {
  const { box, grok, env } = fakeGrok(t, "env");
  const withFolder = { env, cwd: box.dataDir };
  for (const args of [GROK_VERSION_ARGS, GROK_USAGE_ARGS]) {
    const result = await runGrok(grok, args, withFolder);
    assert.ok(result.ok);
    assert.equal(asRow(JSON.parse(result.value))?.["cwd"], "/", args.join(" "));
  }
});

test("agy keeps 5 s and 256 KiB for its version run", posix, async (t) => {
  const { box, agy, env, cwd } = fakeAgy(t);
  const version = "v".repeat(4 * 1024 + 1);
  writeFileSync(box.path("data", "agy-replies.json"), JSON.stringify({ version }));
  assert.deepEqual(await runAgy(agy, AGY_VERSION_ARGS, { env, cwd, timeoutMs: 5_001 }), err("error"));
  const passed = await runAgy(agy, AGY_VERSION_ARGS, { env, cwd, timeoutMs: 5_000 });
  assert.ok(passed.ok && passed.value === version, "a version answer above 4 KiB passes");
});

test("codex refuses a version time limit above 2 s", posix, async (t) => {
  const { box, codex, env, cwd } = fake(t);
  const result = await runCodex(codex, ["--version"], { cwd, env, timeoutMs: 2_001 }, {
    onLine: () => undefined, onExit: () => ok(undefined),
  });
  assert.deepEqual(result, err("error"));
  assert.equal(existsSync(box.path("data", "version-calls")), false);
});
