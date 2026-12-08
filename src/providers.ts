import type { RefreshableId } from "./core.ts";
import { geminiAdapter } from "./gemini-limits.ts";
import { kimiAdapter } from "./kimi-limits.ts";
import type { ProviderAdapter } from "./limits-store.ts";

export const providerAdapters: Readonly<Record<RefreshableId, ProviderAdapter>> = {
  gemini: geminiAdapter,
  kimi: kimiAdapter,
};
