import { join } from "node:path";
import { PERCENT_MAX, asRow, checkWindowPoint, err, ok, ownField, parseJson, type Result } from "./core.ts";
import { checkCredentialParents, fileKey, readCredentialFile } from "./credfile.ts";
import { defaultDeps, isOwnPrivateFile, lstatEntry, type FsDeps } from "./fsafe.ts";
import { httpsGetJson, type Destination, type HttpsRequest } from "./https.ts";
import type { FetchCtx, LimitFailure, ProviderAdapter, ProviderReading, ProviderWindow } from "./limits-store.ts";

// Kimi CLI 2.6.3: the default and global slots have separate usage hosts.
const SLOTS = [
  { file: "kimi-code.json", host: "api.kimi.com", path: "/coding/v1/usages" },
  { file: "kimi-code-env-0e4f99c69cc27850.json", host: "api.kimi.ai", path: "/coding/v1/usages" },
] as const satisfies readonly (Destination & { readonly file: string })[];
const ACCESS_TOKEN = "access_token";
const CREDENTIAL_CAP = 16 * 1024;
const TOKEN = /^[A-Za-z0-9_.-]+$/;
const MAX_TEXT = 64;
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const WINDOWS = [
  ["limit_5h", "main", "five_hour"],
  ["limit_7d", "main", "week"],
  ["limit_month_total", "main", "month"],
  ["limit_month_code", "code", "month"],
] as const;

type ChosenSlot = { readonly filePath: string; readonly dest: Destination };

function mayContinue(ctx: FetchCtx): boolean {
  return !ctx.signal.aborted && ctx.mayContinue();
}

function stopped(ctx: FetchCtx): Result<never, "timeout" | "off"> {
  return err(ctx.signal.aborted ? "timeout" : "off");
}

function chooseSlot(ctx: FetchCtx, deps: FsDeps): Result<ChosenSlot, LimitFailure> {
  if (!mayContinue(ctx)) return stopped(ctx);
  const dir = join(ctx.homeDir, ".kimi-code/credentials");
  // Both slots share the same parents. Check them before either metadata probe.
  const parents = checkCredentialParents(join(dir, SLOTS[0].file), ctx.homeDir, deps);
  if (!parents.ok) return parents;

  let chosen: (ChosenSlot & { readonly privateFile: boolean }) | undefined;
  for (const dest of SLOTS) {
    if (!mayContinue(ctx)) return stopped(ctx);
    const filePath = join(dir, dest.file);
    const stat = lstatEntry(filePath);
    if (!stat.ok) {
      if (stat.error.sys === "ENOENT") continue;
      return err("unsafe");
    }
    if (chosen !== undefined) return err("unsupported");
    chosen = { filePath, dest, privateFile: isOwnPrivateFile(stat.value, deps.uid) && stat.value.nlink === 1 };
  }
  if (chosen === undefined) return err("missing");
  return chosen.privateFile ? ok(chosen) : err("unsafe");
}

function readToken(filePath: string, ctx: FetchCtx, deps: FsDeps): Result<string, LimitFailure> {
  if (!mayContinue(ctx)) return stopped(ctx);
  const text = readCredentialFile(filePath, ctx.homeDir, CREDENTIAL_CAP, deps);
  if (!text.ok) return text;
  const json = parseJson(text.value);
  const row = json.ok ? asRow(json.value) : null;
  if (row === null) return err("shape");
  const token = ownField(row, ACCESS_TOKEN);
  if (typeof token !== "string" || token.length < 16 || token.length > 8_192 || !TOKEN.test(token)) return err("bad_token");
  const expires = ownField(row, "expires_at");
  if (typeof expires !== "number" || !Number.isSafeInteger(expires)) return err("shape");
  return expires <= ctx.nowMs / 1_000 ? err("expired") : ok(token);
}

function resetMs(value: unknown): number | null {
  if (typeof value !== "string" || value.length > MAX_TEXT || !ISO_TIME.test(value)) return null;
  // Date.parse can normalize a date such as February 30. Refuse that change.
  const calendar = value.slice(0, 10);
  const midnight = new Date(`${calendar}T00:00:00Z`);
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== calendar) return null;
  return Date.parse(value);
}

function readRatio(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.length <= MAX_TEXT && DECIMAL.test(value)) return Number(value);
  return NaN;
}

function parseUsage(input: unknown, at: number): Result<ProviderReading, LimitFailure> {
  const usages = asRow(ownField(asRow(input), "usages"));
  if (usages === null) return err("shape");
  const windows: ProviderWindow[] = [];
  for (const [key, pool, window] of WINDOWS) {
    const raw = ownField(usages, key);
    if (raw === undefined) continue;
    const row = asRow(raw);
    if (row === null) return err("shape");
    const ratio = readRatio(ownField(row, "used_ratio"));
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1) return err("bad_percent");
    const point = checkWindowPoint(window, {
      unit: "percent", pct: ratio * PERCENT_MAX, resets_at: resetMs(ownField(row, "reset_time")),
    }, at);
    if (!point.ok) return point;
    windows.push({ ...point.value, pool, window, at });
  }
  return windows.length > 0 ? ok({ plan: "other", windows }) : err("shape");
}

export function createKimiAdapter(transport?: HttpsRequest): ProviderAdapter {
  return {
    holdKey(ctx) {
      const deps = defaultDeps();
      const slot = chooseSlot(ctx, deps);
      if (!slot.ok) return slot;
      if (!mayContinue(ctx)) return stopped(ctx);
      return fileKey(slot.value.filePath, deps);
    },
    async readLimits(ctx) {
      const deps = defaultDeps();
      const slot = chooseSlot(ctx, deps);
      if (!slot.ok) return slot;
      const token = readToken(slot.value.filePath, ctx, deps);
      if (!token.ok) return token;
      const reply = await httpsGetJson(slot.value.dest, `Bearer ${token.value}`, {
        signal: ctx.signal, mayContinue: () => mayContinue(ctx), ...(transport === undefined ? {} : { transport }),
      });
      if (!mayContinue(ctx)) return stopped(ctx);
      return reply.ok ? parseUsage(reply.value, ctx.nowMs) : reply;
    },
  };
}

export const kimiAdapter = createKimiAdapter();
