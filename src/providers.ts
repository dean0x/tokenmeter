import type { RefreshableId } from "./core.ts";
import { cursorAdapter } from "./cursor-limits.ts";
import { geminiAdapter } from "./gemini-limits.ts";
import { grokAdapter } from "./grok-limits.ts";
import { kimiAdapter } from "./kimi-limits.ts";
import type { ProviderAdapter } from "./limits-store.ts";

export const providerAdapters: Readonly<Record<RefreshableId, ProviderAdapter>> = {
  cursor: cursorAdapter,
  gemini: geminiAdapter,
  kimi: kimiAdapter,
  grok: grokAdapter,
};
