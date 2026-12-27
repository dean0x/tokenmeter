import { spawn, type ChildProcessByStdio, type SpawnOptionsWithStdioTuple } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, realpathSync, statSync, type Stats } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { err, ok, type Result } from "./core.ts";
import { defaultDeps, readOwnFile, writeOwnFile } from "./fsafe.ts";

const MAX_PATH_BYTES = 64 * 1024;
const MAX_PATH_ENTRIES = 256;
const SHARED_WRITE = 0o022;

interface ResolvedTool {
  readonly path: string;
  readonly binKey: string;
  readonly searchPath: string;
}

export interface ResolvedCodex extends ResolvedTool {
  readonly tool?: "codex";
}

export interface ResolvedAgy extends ResolvedTool {
  readonly tool: "agy";
}

export interface ResolvedGrok extends ResolvedTool {
  readonly tool: "grok";
}

type Tool = "codex" | "agy" | "grok";

interface PathDeps {
  readonly uid: number;
  readonly stat?: (path: string) => Stats;
}

function privateEntry(info: Stats, uid: number): boolean {
  return (info.uid === 0 || info.uid === uid) && (info.mode & SHARED_WRITE) === 0;
}

function privateFolder(path: string, deps: PathDeps): boolean {
  try {
    const info = (deps.stat ?? statSync)(path);
    return info.isDirectory() && privateEntry(info, deps.uid);
  } catch {
    return false;
  }
}

const BASE_ENV_KEYS = [
  "HOME", "TMPDIR", "LANG", "LC_ALL",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR",
] as const;

interface RunLimits {
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

interface ToolRule {
  // Only these variables of the caller reach the child. The fixed ones are set after them.
  readonly envKeys: readonly string[];
  readonly fixedEnv: Readonly<Record<string, string>>;
  // "lines" gives each line of stdout to the exchange. "text" gives all of stdout once.
  readonly reader: "lines" | "text";
  readonly version: RunLimits;
  readonly run: RunLimits;
  // True for a PATH folder that must not supply the tool or be in its child PATH.
  readonly skips: ((folder: string) => boolean) | null;
}

const PACKAGE_BIN = `${sep}node_modules${sep}.bin`;

// A package can put a program of any name in its bin folder. Check the written path and the real path.
function inPackageBin(folder: string): boolean {
  try {
    return [resolve(folder), realpathSync.native(folder)].some((path) => path.endsWith(PACKAGE_BIN));
  } catch {
    return true;
  }
}

const TOOL_RULES = {
  codex: {
    envKeys: [...BASE_ENV_KEYS, "CODEX_HOME"], fixedEnv: {}, reader: "lines",
    version: { timeoutMs: 2_000, maxBytes: 4 * 1024 }, run: { timeoutMs: 5_000, maxBytes: 256 * 1024 }, skips: null,
  },
  agy: {
    envKeys: BASE_ENV_KEYS, fixedEnv: {}, reader: "text",
    version: { timeoutMs: 5_000, maxBytes: 256 * 1024 }, run: { timeoutMs: 5_000, maxBytes: 256 * 1024 }, skips: null,
  },
  grok: {
    envKeys: BASE_ENV_KEYS, fixedEnv: { GROK_DISABLE_AUTOUPDATER: "1" }, reader: "text",
    version: { timeoutMs: 5_000, maxBytes: 4 * 1024 }, run: { timeoutMs: 15_000, maxBytes: 16 * 1024 }, skips: inPackageBin,
  },
} as const satisfies Record<Tool, ToolRule>;

function pathFolders(
  path: string, deps: PathDeps, mayContinue?: () => boolean, skips: ToolRule["skips"] = null,
): Result<readonly string[], "aborted"> {
  if (path.length > MAX_PATH_BYTES || Buffer.byteLength(path) > MAX_PATH_BYTES) return ok([]);
  const parts = path.split(delimiter);
  if (parts.length > MAX_PATH_ENTRIES) return ok([]);
  const folders: string[] = [];
  for (const part of new Set(parts.filter(isAbsolute))) {
    if (mayContinue?.() === false) return err("aborted");
    if (!privateFolder(part, deps)) continue;
    if (skips !== null) {
      if (mayContinue?.() === false) return err("aborted");
      if (skips(part)) continue;
    }
    folders.push(part);
  }
  return ok(folders);
}

function resolveTool(
  name: Tool, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, deps: PathDeps, mayContinue?: () => boolean,
): Result<ResolvedTool, "missing" | "aborted"> {
  if (platform === "win32") return err("missing");
  const folders = pathFolders(env["PATH"] ?? "", deps, mayContinue, TOOL_RULES[name].skips);
  if (!folders.ok) return folders;
  const searchPath = folders.value.join(delimiter);
  for (const folder of folders.value) {
    if (mayContinue?.() === false) return err("aborted");
    try {
      const path = realpathSync.native(join(folder, name));
      if (mayContinue?.() === false) return err("aborted");
      const info = (deps.stat ?? statSync)(path);
      if (!info.isFile() || !privateEntry(info, deps.uid)) continue;
      if (mayContinue?.() === false) return err("aborted");
      if (!privateFolder(dirname(path), deps)) continue;
      if (mayContinue?.() === false) return err("aborted");
      accessSync(path, constants.X_OK);
      const binKey = createHash("sha256").update(JSON.stringify([path, info.size, info.mtimeMs])).digest("hex");
      return ok({ path, binKey, searchPath });
    } catch {
      // The next PATH entry can still hold a valid executable.
    }
  }
  return err("missing");
}

export function resolveCodex(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  deps: PathDeps = defaultDeps(),
): Result<ResolvedCodex, "missing"> {
  const result = resolveTool("codex", env, platform, deps);
  return result.ok ? result : err("missing");
}

interface ToolPathOptions {
  readonly platform?: NodeJS.Platform;
  readonly deps?: PathDeps;
  readonly mayContinue?: () => boolean;
}

function resolveMarked<T extends "agy" | "grok">(
  tool: T, env: NodeJS.ProcessEnv, { platform = process.platform, deps = defaultDeps(), mayContinue }: ToolPathOptions,
): Result<ResolvedTool & { readonly tool: T }, "missing" | "aborted"> {
  const result = resolveTool(tool, env, platform, deps, mayContinue);
  return result.ok ? ok({ ...result.value, tool }) : result;
}

export function resolveAgy(env: NodeJS.ProcessEnv, options: ToolPathOptions = {}): Result<ResolvedAgy, "missing" | "aborted"> {
  return resolveMarked("agy", env, options);
}

export function resolveGrok(env: NodeJS.ProcessEnv, options: ToolPathOptions = {}): Result<ResolvedGrok, "missing" | "aborted"> {
  return resolveMarked("grok", env, options);
}

const CODEX_APP_ARGS = ["app-server"] as const;
const CODEX_VERSION_ARGS = ["--version"] as const;
export const AGY_USAGE_ARGS = Object.freeze(["usage", "--json"] as const);
export const AGY_VERSION_ARGS = Object.freeze(["--version"] as const);
export const GROK_USAGE_ARGS = Object.freeze(["usage", "--json"] as const);
export const GROK_VERSION_ARGS = Object.freeze(["--version"] as const);

type CodexArgs = typeof CODEX_APP_ARGS | typeof CODEX_VERSION_ARGS;
type AgyArgs = typeof AGY_USAGE_ARGS | typeof AGY_VERSION_ARGS;
type GrokArgs = typeof GROK_USAGE_ARGS | typeof GROK_VERSION_ARGS;
type ToolCommand =
  | { readonly tool: "codex"; readonly args: CodexArgs }
  | { readonly tool: "agy"; readonly args: AgyArgs }
  | { readonly tool: "grok"; readonly args: GrokArgs };

const LINE_BYTES = 64 * 1024;
const KILL_GRACE_MS = 500;
const INPUT_BYTES = 64 * 1024;

interface ToolRunOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  // Check the caller's current permission immediately before each child start.
  readonly mayStart?: () => boolean;
}

export type CodexRunOptions = ToolRunOptions;
export type AgyRunOptions = ToolRunOptions;
export type GrokRunOptions = Omit<ToolRunOptions, "cwd">;

type Send = (text: string) => boolean;

export interface CodexExchange<T, E> {
  // Omit input to close stdin at once. A live exchange ends when a callback returns a Result.
  readonly initialInput?: string;
  readonly onLine: (line: string, send: Send) => Result<T, E> | undefined;
  readonly onExit: () => Result<T, E>;
  readonly onStop?: (reason: CodexRunError) => Result<T, E> | undefined;
}

type ToolRunError = "missing" | "timeout" | "output_limit" | "aborted" | "error";
export type CodexRunError = ToolRunError;
export type AgyRunError = ToolRunError;
export type GrokRunError = ToolRunError;

function childEnv(searchPath: string, source: NodeJS.ProcessEnv, tool: Tool): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: searchPath };
  const rule = TOOL_RULES[tool];
  for (const key of rule.envKeys) {
    const value = source[key];
    if (value) env[key] = value;
  }
  return { ...env, ...rule.fixedEnv };
}

// Submit a refresh without pipes or a reference that keeps the caller alive.
export function startRefresh(
  ownBin: string, dataDir: string, source: NodeJS.ProcessEnv, dataDirExists: boolean,
): Result<null, "error"> {
  if (!isAbsolute(ownBin) || !isAbsolute(dataDir)) return err("error");
  try {
    const bin = realpathSync.native(ownBin);
    const cwd = dataDirExists ? dataDir : dirname(bin);
    const deps = defaultDeps();
    if (!dataDirExists && !privateFolder(cwd, deps)) return err("error");
    const folders = pathFolders(source["PATH"] ?? "", deps);
    if (!folders.ok) return err("error");
    const child = spawn(process.execPath, [bin, "refresh"], {
      shell: false, detached: true, cwd, stdio: "ignore",
      env: { ...childEnv(folders.value.join(delimiter), source, "codex"), TOKENMETER_DATA_DIR: dataDir },
    });
    // A child start can fail after submission. Do not report that to the HUD.
    child.on("error", () => undefined);
    child.unref();
    return ok(null);
  } catch {
    return err("error");
  }
}

function signalGroup(pid: number | undefined, signal: "SIGTERM" | "SIGKILL"): boolean {
  if (pid === undefined || pid <= 0) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    // The group can exit before either signal. There is no process to wait for.
    return false;
  }
}

// Reuse one line buffer. Stop as soon as the exchange settles or exceeds a cap.
function lineReceiver(maxBytes: number, accept: (text: string) => void, stopped: () => boolean) {
  const line = Buffer.allocUnsafe(Math.min(LINE_BYTES, maxBytes));
  let total = 0;
  let length = 0;
  function emit(): void {
    const end = length > 0 && line[length - 1] === 13 ? length - 1 : length;
    const text = line.toString("utf8", 0, end);
    length = 0;
    accept(text);
  }
  function receive(chunk: Buffer): boolean {
    total += chunk.length;
    if (total > maxBytes) return false;
    for (let start = 0; !stopped() && start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      if (length + end - start > line.length) return false;
      length += chunk.copy(line, length, start, end);
      if (newline >= 0) emit();
      start = end + 1;
    }
    return true;
  }
  return { receive, finish: () => { if (length > 0) emit(); } };
}

// The one-shot command can return JSON with or without line breaks.
function textReceiver(maxBytes: number, accept: (text: string) => void) {
  const body = Buffer.allocUnsafe(maxBytes);
  let length = 0;
  return {
    receive(chunk: Buffer): boolean {
      if (length + chunk.length > maxBytes) return false;
      length += chunk.copy(body, length);
      return true;
    },
    finish: () => accept(body.toString("utf8", 0, length)),
  };
}

// Node supplies pipe capture and POSIX process groups without a runtime dependency.
async function runTool<T, E>(
  bin: ResolvedTool,
  { tool, args }: ToolCommand,
  options: ToolRunOptions,
  exchange: CodexExchange<T, E>,
): Promise<Result<T, E | ToolRunError>> {
  if (process.platform === "win32") return err("missing");
  if (options.signal?.aborted) return err("aborted");
  const rule = TOOL_RULES[tool];
  const { timeoutMs: maxTimeout, maxBytes } = args[0] === "--version" ? rule.version : rule.run;
  const timeout = options.timeoutMs ?? maxTimeout;
  if (!Number.isInteger(timeout) || timeout <= 0 || timeout > maxTimeout || !isAbsolute(options.cwd)) return err("error");

  return new Promise((resolve) => {
    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      const env = childEnv(bin.searchPath, options.env ?? process.env, tool);
      if (options.mayStart?.() === false || options.signal?.aborted) { resolve(err("aborted")); return; }
      child = spawn(bin.path, args, {
        shell: false, detached: true, cwd: options.cwd, stdio: ["pipe", "pipe", "ignore"], env,
      });
    } catch {
      resolve(err("error"));
      return;
    }

    let settled = false;
    let stopping = false;
    let inputBytes = 0;
    const abort = () => stop("aborted");
    const deadline = setTimeout(() => stop("timeout"), timeout);

    function settle(result: Result<T, E | CodexRunError>): void {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      options.signal?.removeEventListener("abort", abort);
      child.stdin.end();
      child.stdout.destroy();
      if (!signalGroup(child.pid, "SIGTERM")) {
        resolve(result);
        return;
      }
      setTimeout(() => {
        signalGroup(child.pid, "SIGKILL");
        resolve(result);
      }, KILL_GRACE_MS);
    }

    function stop(reason: CodexRunError): void {
      if (settled || stopping) return;
      stopping = true;
      let result: Result<T, E> | undefined;
      try {
        result = exchange.onStop?.(reason);
      } catch {
        // Keep the original stop reason if the hook fails.
      }
      settle(result ?? err(reason));
    }

    const send: Send = (text) => {
      if (settled || child.stdin.writableEnded) return false;
      const remaining = INPUT_BYTES - inputBytes;
      if (text.length > remaining) return false;
      const bytes = Buffer.byteLength(text);
      if (bytes > remaining) return false;
      inputBytes += bytes;
      child.stdin.write(text);
      return true;
    };

    const accept = (text: string) => {
      const result = exchange.onLine(text, send);
      if (result !== undefined) settle(result);
    };
    const output = rule.reader === "text" ? textReceiver(maxBytes, accept) : lineReceiver(maxBytes, accept, () => settled);

    child.stdout.on("data", (chunk: Buffer) => {
      try {
        if (!output.receive(chunk)) stop("output_limit");
      } catch {
        stop("error");
      }
    });

    const failed = () => stop("error");
    child.on("error", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    child.once("close", (code) => {
      if (settled) return;
      if (code !== 0) { failed(); return; }
      try {
        output.finish();
        if (!settled) settle(exchange.onExit());
      } catch {
        failed();
      }
    });

    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    else if (exchange.initialInput === undefined) child.stdin.end();
    else if (!send(exchange.initialInput)) failed();
  });
}

export function runCodex<T, E>(
  codex: ResolvedCodex,
  args: CodexArgs,
  options: CodexRunOptions,
  exchange: CodexExchange<T, E>,
): Promise<Result<T, E | CodexRunError>> {
  return runTool(codex, { tool: "codex", args }, options, exchange);
}

// An exit with code 0 gives all of stdout to onLine, so the exchange ends there.
const TEXT_EXCHANGE: CodexExchange<string, "error"> = {
  onLine: (text) => ok(text),
  onExit: () => err("error"),
};

export async function runAgy(agy: ResolvedAgy, args: AgyArgs, options: AgyRunOptions): Promise<Result<string, AgyRunError>> {
  let fixed: AgyArgs;
  if (args.length === 1 && args[0] === "--version") fixed = AGY_VERSION_ARGS;
  else if (args.length === 2 && args[0] === "usage" && args[1] === "--json") fixed = AGY_USAGE_ARGS;
  else return err("error");
  return runTool(agy, { tool: "agy", args: fixed }, options, TEXT_EXCHANGE);
}

// grok always starts in the root folder, so it does not start in a repo with its own settings.
const GROK_CWD = "/";

export async function runGrok(grok: ResolvedGrok, args: GrokArgs, options: GrokRunOptions): Promise<Result<string, GrokRunError>> {
  let fixed: GrokArgs;
  if (args.length === 1 && args[0] === "--version") fixed = GROK_VERSION_ARGS;
  else if (args.length === 2 && args[0] === "usage" && args[1] === "--json") fixed = GROK_USAGE_ARGS;
  else return err("error");
  return runTool(grok, { tool: "grok", args: fixed }, { ...options, cwd: GROK_CWD }, TEXT_EXCHANGE);
}

const SYSTEM_BIN = "/usr/bin";
const KEYCHAIN_BIN = "/usr/bin/security";
const KEYCHAIN_TIMEOUT_MS = 3_000;
const KEYCHAIN_OUTPUT_BYTES = 8 * 1024;
export const CURSOR_KEYCHAIN_ARGS = Object.freeze(["find-generic-password", "-a", "cursor-user", "-s", "cursor-access-token", "-w"] as const);

export type KeychainReadError = "unsupported" | "unsafe" | "missing" | "denied" | "timeout" | "output_limit" | "aborted" | "error";

interface KeychainReadOptions {
  readonly homeDir: string;
  readonly signal?: AbortSignal;
  readonly mayStart?: () => boolean;
}

type KeychainStat = (path: string) => Pick<Stats, "uid" | "mode" | "isDirectory" | "isFile" | "isSymbolicLink">;
interface KeychainChild {
  readonly pid?: number | undefined;
  readonly stdout: Readable;
  on(event: "error", listener: () => void): void;
  once(event: "close", listener: (code: number | null) => void): void;
}
interface KeychainDeps {
  readonly platform?: NodeJS.Platform;
  readonly lstat?: KeychainStat;
  readonly spawn?: (
    file: string, args: readonly string[], options: SpawnOptionsWithStdioTuple<"ignore", "pipe", "ignore">,
  ) => KeychainChild;
}

function safeKeychainEntry(lstat: KeychainStat, path: string, kind: "file" | "directory"): boolean {
  try {
    const info = lstat(path);
    return info.uid === 0 && (info.mode & SHARED_WRITE) === 0 && !info.isSymbolicLink()
      && (kind === "directory" ? info.isDirectory() : info.isFile());
  } catch {
    return false;
  }
}

export async function readCursorKeychain(
  { homeDir, signal, mayStart }: KeychainReadOptions,
  { platform = process.platform, lstat = lstatSync, spawn: start = spawn }: KeychainDeps = {},
): Promise<Result<string, KeychainReadError>> {
  if (platform !== "darwin") return err("unsupported");
  if (!isAbsolute(homeDir)) return err("error");

  let child: KeychainChild;
  const canStart = () => !signal?.aborted && mayStart?.() !== false && !signal?.aborted;
  try {
    if (!canStart()) return err("aborted");
    if (!safeKeychainEntry(lstat, SYSTEM_BIN, "directory")) return err("unsafe");
    if (!canStart()) return err("aborted");
    if (!safeKeychainEntry(lstat, KEYCHAIN_BIN, "file")) return err("unsafe");
    if (!canStart()) return err("aborted");
    child = start(KEYCHAIN_BIN, CURSOR_KEYCHAIN_ARGS, {
      shell: false, detached: true, cwd: "/", stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: "/usr/bin:/bin", HOME: homeDir },
    });
  } catch {
    return err("error");
  }

  return new Promise((resolve) => {
    const output = Buffer.alloc(KEYCHAIN_OUTPUT_BYTES);
    let length = 0;
    let settled = false;
    const abort = () => stop("aborted");
    const deadline = setTimeout(() => stop("timeout"), KEYCHAIN_TIMEOUT_MS);

    function finish(result: Result<string, KeychainReadError>, stopChild = false): void {
      if (settled) return;
      settled = true;
      output.fill(0);
      clearTimeout(deadline);
      signal?.removeEventListener("abort", abort);
      child.stdout.destroy();
      if (stopChild && signalGroup(child.pid, "SIGTERM")) {
        setTimeout(() => {
          signalGroup(child.pid, "SIGKILL");
          resolve(result);
        }, KILL_GRACE_MS);
        return;
      }
      resolve(result);
    }

    function stop(reason: KeychainReadError): void {
      finish(err(reason), true);
    }

    const failed = () => stop("error");
    child.on("error", failed);
    child.stdout.on("error", failed);
    child.stdout.on("data", (chunk: unknown) => {
      if (settled) return;
      if (!Buffer.isBuffer(chunk)) { failed(); return; }
      if (chunk.length > output.length - length) { stop("output_limit"); return; }
      length += chunk.copy(output, length);
    });
    child.once("close", (code) => {
      if (settled) return;
      if (code !== 0) { finish(err(code === 44 ? "missing" : "denied")); return; }
      const end = length > 0 && output[length - 1] === 10 ? length - 1 : length;
      finish(ok(output.toString("utf8", 0, end)));
    });

    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export type CodexVersionError = CodexRunError | "old" | "shape";
type VersionAnswer = Result<void, "old" | "shape">;
// Each HUD refresh has its own process. Keep only the supported binary's digest.
// The refresh gate caches an old or malformed answer for up to one day.
const VERSION_CACHE = "codex-version.json";
const CACHE_BYTES = 66; // 64 hex digits and the JSON quotes.
const CODEX_VERSION = /^codex-cli (0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function versionAnswer(line: string | undefined): VersionAnswer {
  const match = line?.match(CODEX_VERSION);
  if (!match) return err("shape");
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (![major, minor, patch].every(Number.isSafeInteger)) return err("shape");
  if (major === 0 && (minor < 56 || (minor === 56 && patch === 0 && match[4] !== undefined))) return err("old");
  return ok(undefined);
}

export async function checkCodexVersion(
  codex: ResolvedCodex,
  options: Omit<CodexRunOptions, "timeoutMs">,
): Promise<Result<void, CodexVersionError>> {
  if (options.signal?.aborted) return err("aborted");
  if (!isAbsolute(options.cwd)) return err("error");
  const deps = defaultDeps();
  const cache = join(options.cwd, VERSION_CACHE);
  const digest = JSON.stringify(codex.binKey);
  const saved = readOwnFile(cache, CACHE_BYTES, deps);
  if (saved.ok && saved.value === digest) return ok(undefined);
  let line: string | undefined;
  let extraLine = false;
  const answer = await runCodex<VersionAnswer, never>(codex, ["--version"], options, {
    onLine: (text) => {
      if (line === undefined) line = text;
      else extraLine = true;
    },
    onExit: () => ok(extraLine ? err("shape") : versionAnswer(line)),
  });
  if (!answer.ok) return answer;
  if (!answer.value.ok) return answer.value;
  return writeOwnFile(cache, digest, deps).ok ? ok(undefined) : err("error");
}
