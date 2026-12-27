import { join } from "node:path";
import { asRow, err, ok, parseJson, switchKeys, type Result } from "./core.ts";
import { acquireLock, defaultDeps, readOwnFile, releaseLock, writeOwnFile, type FsDeps, type FsError } from "./fsafe.ts";

export type SwitchSetting = "on" | "off";
export const DEFAULT_APP_SERVER: SwitchSetting = "on";
const CONFIG_FILE = "config.json";
const CONFIG_LOCK = "config.lock";
const CONFIG_CAP_BYTES = 4 * 1024;
const CONFIG_VERSION = 1;
const UNKNOWN_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const UNKNOWN_KEY_CAP = 16;
export const configKeys = [...switchKeys, "repo_tags"] as const;
const configKeySet: ReadonlySet<unknown> = new Set(configKeys);

export type ConfigKey = (typeof configKeys)[number];
type Config = Result<ReadonlyMap<string, SwitchSetting>, "missing" | "invalid">;

export function isConfigKey(value: unknown): value is ConfigKey {
  return configKeySet.has(value);
}

export function isSwitchSetting(value: unknown): value is SwitchSetting {
  return value === "on" || value === "off";
}

function readConfig(path: string, deps: FsDeps): Config {
  const text = readOwnFile(path, CONFIG_CAP_BYTES, deps);
  if (!text.ok) return err(text.error === "missing" ? "missing" : "invalid");
  const parsed = parseJson(text.value);
  const row = parsed.ok ? asRow(parsed.value) : null;
  if (row === null || !Object.hasOwn(row, "version") || row["version"] !== CONFIG_VERSION) return err("invalid");

  const settings = new Map<string, SwitchSetting>();
  let unknownCount = 0;
  for (const key of Object.keys(row)) {
    if (!Object.hasOwn(row, key)) continue;
    const value = row[key];
    if (isConfigKey(key)) {
      if (!isSwitchSetting(value)) return err("invalid");
      settings.set(key, value);
    } else if (unknownCount < UNKNOWN_KEY_CAP && UNKNOWN_KEY.test(key) && isSwitchSetting(value)) {
      settings.set(key, value);
      unknownCount += 1;
    }
  }
  return ok(settings);
}

function settingOf(config: Config, key: ConfigKey): SwitchSetting {
  if (!config.ok && config.error === "invalid") return "off";
  if (!config.ok && key === "app_server") return DEFAULT_APP_SERVER;
  const saved = config.ok ? config.value.get(key) : undefined;
  return saved ?? (key === "repo_tags" || key === "grok_limits" ? "on" : "off");
}

export function readSwitch(dataDir: string, key: ConfigKey, deps: FsDeps = defaultDeps()): SwitchSetting {
  return settingOf(readConfig(join(dataDir, CONFIG_FILE), deps), key);
}

export function readSwitches(dataDir: string | null, deps: FsDeps = defaultDeps()): Readonly<Record<string, SwitchSetting>> {
  const config: Config = dataDir === null ? err("missing") : readConfig(join(dataDir, CONFIG_FILE), deps);
  return Object.fromEntries(configKeys.map((key) => [key, settingOf(config, key)]));
}

export function writeSwitch(
  dataDir: string,
  key: ConfigKey,
  setting: SwitchSetting,
  deps: FsDeps = defaultDeps(),
): Result<null, FsError> {
  const lock = acquireLock(join(dataDir, CONFIG_LOCK), deps);
  if (!lock.ok) return lock;
  try {
    const path = join(dataDir, CONFIG_FILE);
    const config = readConfig(path, deps);
    const merged = new Map<string, number | SwitchSetting>([["version", CONFIG_VERSION]]);
    for (const knownKey of configKeys) {
      merged.set(knownKey, knownKey === key ? setting : settingOf(config, knownKey));
    }
    if (config.ok) {
      for (const [savedKey, value] of config.value) {
        if (!isConfigKey(savedKey)) merged.set(savedKey, value);
      }
    }
    return writeOwnFile(path, JSON.stringify(Object.fromEntries(merged)), deps);
  } finally {
    releaseLock(lock.value, deps);
  }
}

export function readAppServerSetting(dataDir: string, deps: FsDeps = defaultDeps()): SwitchSetting {
  return readSwitch(dataDir, "app_server", deps);
}

export function writeAppServerSetting(dataDir: string, setting: SwitchSetting, deps: FsDeps = defaultDeps()): Result<null, FsError> {
  return writeSwitch(dataDir, "app_server", setting, deps);
}
