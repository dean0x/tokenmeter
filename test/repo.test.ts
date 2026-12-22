import "./isolate.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_BUDGET, collect } from "../src/collect.ts";
import { defaultDeps, lstatEntry, readStrictText } from "../src/fsafe.ts";
import { loadMadeRecords } from "../src/made-tasks.ts";
import { createRepoLookup, sanitizeRepoName, type RepoFs, type RepoLookupOptions } from "../src/repo.ts";
import { makeSandbox } from "./sandbox.ts";

function fixture(t: TestContext, override?: (path: string) => ReturnType<RepoFs["lstat"]> | undefined) {
  const sb = makeSandbox(t);
  const deps = { ...defaultDeps(), nowMs: () => 1000 };
  const probes: string[] = [];
  const reads: string[] = [];
  function note(path: string, calls: string[]) {
    assert.equal(posix.normalize(path), path);
    assert.ok(path === sb.root || path.startsWith(`${sb.root}/`), "probe left the sandbox");
    calls.push(path);
  }
  const fs: RepoFs = {
    lstat(path) {
      note(path, probes);
      return override?.(path) ?? lstatEntry(path);
    },
    openSmall(path) {
      note(path, reads);
      return readStrictText(path, 1024, deps, true);
    },
  };
  return {
    sb, probes, reads, fs,
    pass(options: Partial<Pick<RepoLookupOptions, "home" | "deadlineMs" | "budget" | "knownByFolder">> = {}) {
      return createRepoLookup({ home: sb.home, deps, fs, deadlineMs: 2000, ...options });
    },
    repo(name: string) {
      const path = sb.path("home", name);
      mkdirSync(join(path, ".git"), { recursive: true });
      return path;
    },
    worktree(name: string, text: string, mode = 0o600) {
      const path = sb.path("home", name);
      mkdirSync(path);
      const git = join(path, ".git");
      writeFileSync(git, text);
      chmodSync(git, mode);
      return path;
    },
  };
}

const found = (repo: string) => ({ reason: "found", repo });
const none = { reason: "none", repo: null };
const refused = { reason: "refused", repo: null };
const skipped = { reason: "skipped", repo: null };

// Synthetic folder digests. Multiple records can share one digest.
const digest = (n: number) => n.toString(16).padStart(64, "0");

test("uses only the sanitized repo folder name and does not read config", (t) => {
  const f = fixture(t);
  const root = f.repo("my Répo");
  const config = join(root, ".git", "config");
  writeFileSync(config, '[remote "origin"]\nurl = https://marker@example.invalid/repo\n');

  assert.deepEqual(f.pass()(root, digest(1)), found("my-R-po"));
  assert.ok(!f.probes.includes(config));
  assert.deepEqual(f.reads, []);
});

test("collect saves the root name once per new span and reuses a saved folder name", (t) => {
  const f = fixture(t);
  const root = f.repo("my Répo");
  const cwd = join(root, "src");
  mkdirSync(cwd);
  const claude = f.sb.path("logs");
  const project = join(claude, "project");
  mkdirSync(project, { recursive: true });
  mkdirSync(f.sb.dataDir, { mode: 0o700 });
  const at = Date.parse("2026-11-03T08:00:00Z");
  const deps = { ...defaultDeps(), nowMs: () => at + 60_000 };
  const repo = { home: f.sb.home, fs: f.fs };
  const options = { dataDir: f.sb.dataDir, roots: { claude, codex: null }, budget: DEFAULT_BUDGET };
  const add = (id: string, offset: number) => {
    const path = join(project, `${id}.jsonl`);
    const row = { type: "assistant", timestamp: new Date(at + offset).toISOString(), cwd, requestId: id,
      message: { id, model: "claude-sonnet-5-5", usage: { input_tokens: 1, output_tokens: 1 } } };
    writeFileSync(path, `${JSON.stringify(row)}\n`);
    utimesSync(path, at / 1000, at / 1000);
  };
  const make = { mode: "make", frozen: new Set<string>() } as const;
  add("a", 0);
  const first = collect({ ...options, made: { ...make, repo } }, deps);
  assert.ok(first.ok);
  assert.equal(first.value.made?.repo.found, 1);
  const probes = [f.sb.home, root, cwd, join(cwd, ".git"), join(root, ".git")];
  assert.deepEqual(f.probes, probes);

  add("b", 1);
  const saved = collect({ ...options, made: { ...make, repo } }, deps);
  assert.ok(saved.ok);
  assert.equal(saved.value.made?.repo.found, 1);
  const records = loadMadeRecords(f.sb.dataDir, deps);
  assert.equal(records.state, "ready");
  assert.deepEqual(records.records.map((record) => record.repo), ["my-R-po", "my-R-po"]);
  assert.deepEqual(f.probes, probes);

  add("c", 2);
  const clear = collect({ ...options, made: { mode: "clear", repo } }, deps);
  assert.ok(clear.ok);
  assert.equal(clear.value.made?.repo.found, 0);
  assert.deepEqual(loadMadeRecords(f.sb.dataDir, deps), { state: "ready", records: [] });
  assert.deepEqual(f.probes, probes);
});

test("checks ancestors from home down and finds the nearest repo", (t) => {
  const f = fixture(t);
  const root = f.repo("outer");
  const inner = join(root, "inner");
  const cwd = join(inner, "src");
  mkdirSync(join(inner, ".git"), { recursive: true });
  mkdirSync(cwd);

  assert.deepEqual(f.pass()(cwd, digest(1)), found("inner"));
  assert.deepEqual(f.probes.slice(0, 4), [f.sb.home, root, inner, cwd]);
});

test("a private linked worktree gets the main repo name without a target probe", (t) => {
  const f = fixture(t);
  const root = f.repo("main");
  const target = join(root, ".git", "worktrees", "linked");
  const cwd = f.worktree("linked", `gitdir: ${target}\r\n`);
  mkdirSync(target, { recursive: true });

  assert.deepEqual(f.pass()(cwd, digest(1)), found("main"));
  assert.deepEqual(f.probes, [f.sb.home, cwd, join(cwd, ".git"), f.sb.home, root, join(root, ".git")]);
  assert.deepEqual(f.reads, [join(cwd, ".git")]);
});

for (const [state, expected] of [
  ["absent", none], ["a link", refused], ["a file", refused], ["owned by another user", refused],
] as const) {
  test(`a worktree gets no repo name if the main Git folder is ${state}`, (t) => {
    const f = fixture(t, (path) => state === "owned by another user" && path.endsWith("/main/.git")
      ? { ok: true, value: { uid: -1, isDirectory: () => true, isFile: () => false } } : undefined);
    const main = f.sb.path("home", "main");
    const git = join(main, ".git");
    mkdirSync(main);
    if (state === "a link") symlinkSync(f.sb.home, git, "dir");
    if (state === "a file") writeFileSync(git, "");
    if (state === "owned by another user") mkdirSync(git);
    const cwd = f.worktree("linked", `gitdir: ${git}/worktrees/linked\n`);

    assert.deepEqual(f.pass()(cwd, digest(1)), expected);
    assert.deepEqual(f.probes, [f.sb.home, cwd, join(cwd, ".git"), f.sb.home, main, git]);
    assert.deepEqual(f.reads, [join(cwd, ".git")]);
  });
}

test("a worktree file that others can read but not write gives the main repo name", (t) => {
  const f = fixture(t);
  const target = join(f.repo("main"), ".git", "worktrees", "linked");
  const lookup = f.pass();
  const real = createRepoLookup({ home: f.sb.home, deadlineMs: Date.now() + 60_000 });
  const cases = [
    [0o600, found("main")], [0o640, found("main")], [0o644, found("main")],
    [0o664, refused], [0o646, refused], [0o622, refused], [0o755, refused],
  ] as const;
  for (const [index, [mode, expected]] of cases.entries()) {
    const cwd = f.worktree(`linked-${index}`, `gitdir: ${target}\n`, mode);
    assert.deepEqual(lookup(cwd, digest(index)), expected, `mode ${mode.toString(8)}`);
    assert.deepEqual(real(cwd, digest(index)), expected, `default reader, mode ${mode.toString(8)}`);
  }
  assert.ok(!f.probes.includes(target));
});

test("the strict reader refuses a 0644 file unless the caller permits shared read", (t) => {
  const f = fixture(t);
  const git = join(f.worktree("linked", "text", 0o644), ".git");
  assert.deepEqual(readStrictText(git, 1024), { ok: false, error: { code: "unsafe_file", sys: null } });
  assert.deepEqual(readStrictText(git, 1024, defaultDeps(), true), { ok: true, value: "text" });
});

function gitWorktree(t: TestContext, bare: boolean) {
  const sb = makeSandbox(t);
  const main = sb.path("home", "main");
  const bareRepo = sb.path("home", "bare.git");
  const linked = sb.path("home", "linked");
  mkdirSync(main);
  const env = { ...sb.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]) => execFileSync("git", ["-C", main, ...args], { env, stdio: "pipe" });
  git("init", "--quiet");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "first");
  if (bare) git("clone", "--quiet", "--bare", ".", bareRepo);
  git("-C", bare ? bareRepo : main, "worktree", "add", "--quiet", "--detach", linked);
  // Set the usual mode so the test does not depend on the umask.
  chmodSync(join(linked, ".git"), 0o644);
  return { home: sb.home, linked };
}

test("a worktree that git makes gets the main repo name through the default reader", (t) => {
  const { home, linked } = gitWorktree(t, false);
  const lookup = createRepoLookup({ home, deadlineMs: Date.now() + 60_000 });
  assert.deepEqual(lookup(linked, digest(1)), found("main"));
});

test("a worktree that git makes from a bare repo gets no repo name", (t) => {
  const { home, linked } = gitWorktree(t, true);
  const lookup = createRepoLookup({ home, deadlineMs: Date.now() + 60_000 });
  assert.deepEqual(lookup(linked, digest(1)), none);
});

test("a git file with a second hard link gives no repo", (t) => {
  const f = fixture(t);
  const cwd = f.worktree("linked", "gitdir: ../.git/modules/linked\n", 0o644);
  linkSync(join(cwd, ".git"), f.sb.path("home", "other"));
  const real = createRepoLookup({ home: f.sb.home, deadlineMs: Date.now() + 60_000 });
  assert.deepEqual(real(cwd, digest(1)), refused);
  assert.deepEqual(f.pass()(cwd, digest(1)), refused);
  assert.deepEqual(f.reads, [join(cwd, ".git")]);
});

for (const [layout, path] of [
  ["bare repo", "x.git/worktrees/n"],
  ["bare repo in a folder", "x/.bare/worktrees/n"],
  ["submodule", "x/.git/modules/s/worktrees/n"],
] as const) {
  test(`a linked worktree of a ${layout} gets no repo name`, (t) => {
    const f = fixture(t);
    const cwd = f.worktree("linked", `gitdir: ${join(f.sb.home, path)}\n`);

    assert.deepEqual(f.pass()(cwd, digest(1)), none);
    assert.deepEqual(f.probes, [f.sb.home, cwd, join(cwd, ".git")]);
    assert.deepEqual(f.reads, [join(cwd, ".git")]);
  });
}

test("uses the local name for a relative gitdir, submodule or separate git folder", (t) => {
  const f = fixture(t);
  const cases = [
    ["linked", "../main/.git/worktrees/linked"],
    ["submodule", join(f.sb.home, "x/.git/modules/s")],
    ["separate", join(f.sb.home, "metadata")],
  ] as const;
  const lookup = f.pass();
  for (const [index, [name, target]] of cases.entries()) {
    const cwd = f.worktree(name, `gitdir: ${target}\n`);
    assert.deepEqual(lookup(cwd, digest(index)), found(name));
    assert.deepEqual(f.probes.slice(index * 3), [f.sb.home, cwd, join(cwd, ".git")]);
  }
});

test("refuses a malformed git file or a main root outside the permitted tree", (t) => {
  const f = fixture(t);
  const inputs = ["other: .git", "gitdir: ", "gitdir: relative\nextra", ...[
    f.sb.home, f.sb.root, ...["Users", "home"].map((root) => `/${root}/example`), "",
  ].map((root) => `gitdir: ${root}/.git/worktrees/linked\n`)];
  const lookup = f.pass();
  for (const [index, text] of inputs.entries()) {
    const cwd = f.worktree(`tree-${index}`, text);
    assert.deepEqual(lookup(cwd, digest(index)), refused);
    assert.equal(f.reads.at(-1), join(cwd, ".git"));
  }
  assert.equal(f.reads.length, inputs.length);
});

test("does not use a git entry at home or above home", (t) => {
  const f = fixture(t);
  mkdirSync(join(f.sb.root, ".git"));
  mkdirSync(join(f.sb.home, ".git"));
  const cwd = f.sb.path("home", "plain");
  mkdirSync(cwd);
  const lookup = f.pass();

  assert.deepEqual(lookup(cwd, digest(1)), none);
  assert.deepEqual(lookup(f.sb.home, digest(2)), refused);
  assert.deepEqual(f.probes, [f.sb.home, cwd, join(cwd, ".git")]);
});

test("refuses invalid paths before any probe", (t) => {
  const f = fixture(t);
  const home = f.sb.home;
  const lookup = f.pass();
  const paths = ["relative", "/", f.sb.root, `${home}-sibling/repo`, `${home}/a//b`,
    `${home}/repo/.git/config`, `${home}/repo/.GIT/HEAD`,
    `${home}/a/../b`, `${home}/a\u0000b`, `${home}/a\u007fb`, `${home}/${"é".repeat(2048)}`];
  for (const [index, path] of paths.entries()) assert.deepEqual(lookup(path, digest(index)), refused);
  assert.deepEqual(f.pass({ home: "/" })(home, digest(1)), refused);
  assert.deepEqual(f.pass({ home: "relative" })(home, digest(1)), refused);
  assert.deepEqual(f.probes, []);
  assert.deepEqual(f.reads, []);
});

test("skips the named network roots without a probe", (t) => {
  const f = fixture(t);
  for (const [index, root] of ["/net", "/Network", "/Volumes", "/afs"].entries()) {
    assert.deepEqual(f.pass({ home: root })(`${root}/repo`, digest(index)), skipped);
  }
  assert.deepEqual(f.probes, []);
});

test("rejects a linked or foreign ancestor before probing a child", (t) => {
  const f = fixture(t, (path) => posix.basename(path) === "foreign"
    ? { ok: true, value: { uid: -1, isDirectory: () => true, isFile: () => false } } : undefined);
  const target = f.repo("actual");
  const link = join(f.sb.home, "link");
  symlinkSync(target, link, "dir");
  const foreign = join(f.sb.home, "foreign");
  const lookup = f.pass();

  assert.deepEqual(lookup(join(link, "child"), digest(1)), refused);
  assert.deepEqual(lookup(`${link}/`, digest(2)), refused);
  assert.deepEqual(lookup(join(foreign, "child"), digest(3)), refused);
  assert.deepEqual(f.probes, [f.sb.home, link, f.sb.home, link, f.sb.home, foreign]);
  assert.deepEqual(f.reads, []);
});

test("rejects a main repo with a linked ancestor and does not probe below it", (t) => {
  const f = fixture(t);
  const target = f.repo("real");
  const link = join(f.sb.home, "link");
  symlinkSync(target, link, "dir");
  const cwd = f.worktree("linked", `gitdir: ${link}/child/.git/worktrees/linked\n`);

  assert.deepEqual(f.pass()(cwd, digest(1)), refused);
  assert.equal(f.probes.at(-1), link);
});

test("refuses linked, foreign, special and oversized git entries and continues lookup", (t) => {
  const deps = defaultDeps();
  const f = fixture(t, (path) => {
    if (posix.basename(path) !== ".git") return undefined;
    const name = posix.basename(dirname(path));
    if (name === "foreign") return { ok: true, value: { uid: -1, isDirectory: () => true, isFile: () => false } };
    if (name === "fifo") return { ok: true, value: { uid: deps.uid, isDirectory: () => false, isFile: () => false } };
    return undefined;
  });
  const usable = f.repo("usable");
  const outer = f.repo("outer");
  const link = join(outer, "linked-entry");
  mkdirSync(link);
  symlinkSync(join(usable, ".git"), join(link, ".git"), "dir");
  const foreign = f.sb.path("home", "foreign");
  const fifo = f.sb.path("home", "fifo");
  mkdirSync(foreign);
  mkdirSync(fifo);
  const large = f.worktree("large", `gitdir: ${"x".repeat(1017)}`);
  const lookup = f.pass();

  for (const [index, cwd] of [link, foreign, fifo, large].entries()) assert.deepEqual(lookup(cwd, digest(index)), refused);
  assert.deepEqual(lookup(usable, digest(4)), found("usable"));
  assert.deepEqual(f.reads, [join(large, ".git")]);
});

test("probes at most 32 git entries and still finds a repo at the last one", (t) => {
  const f = fixture(t);
  const root = f.repo("root");
  const depth31 = join(root, ...Array<string>(31).fill("d"));
  const depth32 = join(depth31, "d");
  mkdirSync(depth32, { recursive: true });
  const lookup = f.pass();

  assert.deepEqual(lookup(depth32, digest(1)), none);
  const searched = f.probes.filter((path) => posix.basename(path) === ".git");
  assert.equal(searched.length, 32);
  assert.ok(!searched.includes(join(root, ".git")));
  assert.deepEqual(lookup(depth31, digest(2)), found("root"));
});

test("stops new probes after the pass cap", (t) => {
  const f = fixture(t);
  const root = f.repo("repo");
  const lookup = f.pass({ budget: 999 });
  for (let index = 0; index < 256; index += 1) assert.deepEqual(lookup(root, digest(index)), found("repo"));
  const count = f.probes.length;

  assert.deepEqual(lookup(root, digest(256)), skipped);
  assert.equal(f.probes.length, count);
});

test("uses a smaller pass budget and does not spend it on cache hits", (t) => {
  const f = fixture(t);
  const root = f.repo("repo");
  const lookup = f.pass({ budget: 2, knownByFolder: new Map([[digest(1), "saved"]]) });

  assert.deepEqual(lookup(root, digest(1)), found("saved"));
  assert.deepEqual(f.probes, []);
  assert.deepEqual(lookup(root, digest(2)), found("repo"));
  const count = f.probes.length;
  assert.deepEqual(lookup(root, digest(2)), found("repo"));
  assert.equal(f.probes.length, count);
  assert.deepEqual(lookup(root, digest(3)), found("repo"));
  assert.deepEqual(lookup(root, digest(4)), skipped);
});

test("skips when the scan deadline passes, even with a saved repo", (t) => {
  const f = fixture(t);
  const root = f.repo("repo");
  const lookup = f.pass({ deadlineMs: 1000, knownByFolder: new Map([[digest(1), "saved"]]) });

  assert.deepEqual(lookup(root, digest(1)), skipped);
  assert.deepEqual(lookup(root, digest(2)), skipped);
  assert.deepEqual(f.probes, []);
});

test("probe errors give only a fixed refusal and do not stop the pass", (t) => {
  const errors = ["EPERM", "EACCES", "ETIMEDOUT", "ELOOP"];
  const f = fixture(t, (path) => {
    const sys = posix.basename(dirname(path));
    return posix.basename(path) === ".git" && errors.includes(sys)
      ? { ok: false, error: { code: "io_error", sys } } : undefined;
  });
  const lookup = f.pass();
  for (const [index, name] of errors.entries()) assert.deepEqual(lookup(f.repo(name), digest(index)), refused);
  assert.deepEqual(lookup(f.repo("usable"), digest(5)), found("usable"));
});

test("limits repo names to 64 safe characters and preserves literal special names", () => {
  for (const [name, expected] of [
    ["__proto__", "__proto__"], ["constructor", "constructor"], ["a".repeat(300), "a".repeat(64)],
    ["aé😀\u0000\u007fb", "a----b"], ["", null], ["---", null], [".", null], ["..", null],
  ] as const) {
    assert.equal(sanitizeRepoName(name), expected);
  }
});
