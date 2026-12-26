// Shared rules for a limits reader that starts the program of the provider.
import { isAbsolute, join } from "node:path";
import { err, ok, type Result } from "./core.ts";
import { defaultDeps, readOwnFile, writeOwnFile, type FsDeps } from "./fsafe.ts";
import type { FetchCtx, LimitFailure } from "./limits-store.ts";
import type { AgyRunError, GrokRunError } from "./spawn.ts";

export const PRIVATE_MODE = 0o600;
const CACHE_BYTES = 66; // A 64-digit digest in JSON quotes.
const RESET_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export type CliRunError = AgyRunError | GrokRunError;

export function resetMs(value: unknown): number | null {
  if (typeof value !== "string" || value.length !== 20 || !RESET_TIME.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== `${value.slice(0, -1)}.000Z`) return null;
  return ms;
}

export function mayContinue(ctx: FetchCtx): boolean {
  return !ctx.signal.aborted && ctx.mayContinue();
}

export function stopped(ctx: FetchCtx): Result<never, "timeout" | "off"> {
  return err(ctx.signal.aborted ? "timeout" : "off");
}

export function runOptions(ctx: FetchCtx) {
  return { cwd: ctx.dataDir, env: ctx.env, signal: ctx.signal, mayStart: () => mayContinue(ctx) };
}

type Lookup<Bin> = (env: NodeJS.ProcessEnv, options: { readonly mayContinue: () => boolean }) => Result<Bin, "missing" | "aborted">;

export function resolveBinary<Bin>(ctx: FetchCtx, lookup: Lookup<Bin>): Result<Bin, LimitFailure> {
  if (!mayContinue(ctx)) return stopped(ctx);
  const bin = lookup(ctx.env, { mayContinue: () => mayContinue(ctx) });
  if (!bin.ok) return bin.error === "aborted" ? stopped(ctx) : err(bin.error);
  return bin;
}

export function failureOf(error: Exclude<CliRunError, "aborted">): LimitFailure {
  return error === "output_limit" ? "too_large" : error;
}

export function runFailure(error: CliRunError, ctx: FetchCtx): Result<never, LimitFailure> {
  return error === "aborted" ? stopped(ctx) : err(failureOf(error));
}

export function savePrivate(path: string, text: string, deps: FsDeps): Result<null, LimitFailure> {
  const wrote = writeOwnFile(path, text, deps);
  if (!wrote.ok) return err(wrote.error.code === "unsafe_file" ? "unsafe" : "error");
  return wrote;
}

export interface VersionCheck<Bin> {
  readonly cacheFile: string;
  readonly run: (bin: Bin, options: ReturnType<typeof runOptions>) => Promise<Result<string, CliRunError>>;
  // The outcome that refuses this version text, or null to accept it.
  readonly textRefusal: (text: string) => LimitFailure | null;
  // The outcome of a version run that gave no text.
  readonly runRefusal: (error: Exclude<CliRunError, "aborted">) => LimitFailure;
}

// An accepted program file is saved, so its version runs again only after the file changes.
export async function checkVersion<Bin extends { readonly binKey: string }>(
  bin: Bin, ctx: FetchCtx, check: VersionCheck<Bin>,
): Promise<Result<null, LimitFailure>> {
  if (!mayContinue(ctx)) return stopped(ctx);
  if (!isAbsolute(ctx.dataDir)) return err("error");
  const path = join(ctx.dataDir, check.cacheFile);
  const deps = defaultDeps();
  if (!mayContinue(ctx)) return stopped(ctx);
  const saved = readOwnFile(path, CACHE_BYTES, deps, PRIVATE_MODE);
  if (!saved.ok && saved.error !== "missing") return saved;
  const digest = JSON.stringify(bin.binKey);
  if (saved.ok && saved.value === digest) return ok(null);

  const version = await check.run(bin, runOptions(ctx));
  if (!mayContinue(ctx)) return stopped(ctx);
  if (!version.ok) return version.error === "aborted" ? stopped(ctx) : err(check.runRefusal(version.error));
  const refused = check.textRefusal(version.value);
  if (refused !== null) return err(refused);
  if (!mayContinue(ctx)) return stopped(ctx);
  return savePrivate(path, digest, deps);
}
