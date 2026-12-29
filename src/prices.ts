import { MODEL_NAME_MAX, TOKEN_BUCKETS, type TokenRecord, compareText, familyOf } from "./core.ts";

export const PRICE_RULE = 1;
// USD per million tokens for Claude, credits per million tokens for Codex.
export const PRICE_UNITS = { claude: 4, codex: 50 } as const;
export type PriceRoute = keyof typeof PRICE_UNITS;

export const PRICE_SOURCES = {
  claude: { url: "https://platform.claude.com/docs/en/about-claude/pricing", readOn: "2026-12-29" },
  codex: { url: "https://learn.chatgpt.com/docs/pricing", readOn: "2026-12-29" },
} as const;

type PriceRow = readonly [model: string, input: number, cacheRead: number, output: number];
const CLAUDE_REFERENCE = ["claude-opus-5-6", 4, 0.20, 20] as const;
const CODEX_REFERENCE = ["gpt-6.2-sol", 50, 2.5, 250] as const;

// Standard rates for the Claude models and the four Codex lines.
export const PRICE_ROWS: Readonly<Record<PriceRoute, readonly PriceRow[]>> = {
  claude: [
    ["claude-fable-5-2", 8, 0.20, 40],
    ["claude-fable-5-1", 10, 0.25, 50],
    ["claude-fable-5", 10, 1, 50],
    ["claude-mythos-5-2", 8, 0.20, 40],
    ["claude-mythos-5-1", 10, 0.25, 50],
    ["claude-mythos-5", 10, 1, 50],
    CLAUDE_REFERENCE,
    ["claude-opus-5-5", 4, 0.20, 20],
    ["claude-opus-5", 5, 0.50, 25],
    ["claude-opus-4-8", 5, 0.50, 25],
    ["claude-opus-4-7", 5, 0.50, 25],
    ["claude-opus-4-6", 5, 0.50, 25],
    ["claude-opus-4-5", 5, 0.50, 25],
    ["claude-opus-4-1", 15, 1.50, 75],
    ["claude-opus-4", 15, 1.50, 75],
    ["claude-sonnet-5-6", 2, 0.10, 10],
    ["claude-sonnet-5-5", 2, 0.10, 10],
    ["claude-sonnet-5", 2, 0.20, 10],
    ["claude-sonnet-4-6", 3, 0.30, 15],
    ["claude-sonnet-4-5", 3, 0.30, 15],
    ["claude-sonnet-4", 3, 0.30, 15],
    ["claude-haiku-5-5", 0.10, 0.01, 0.50], // Prompts up to 100,000 tokens.
    ["claude-haiku-4-5", 1, 0.10, 5],
  ],
  codex: [
    ["gpt-6.3-astra", 200, 10, 1000],
    ["gpt-6.2-astra", 200, 10, 1000],
    ["gpt-6-astra", 250, 25, 1250],
    CODEX_REFERENCE,
    ["gpt-6.1-sol", 50, 2.5, 250],
    ["gpt-6-sol", 50, 5, 250],
    ["gpt-5.6-sol", 125, 12.5, 750],
    ["gpt-6.1-terra", 25, 1.25, 125],
    ["gpt-5.6-terra", 50, 5, 300],
    ["gpt-6-luna", 2.5, 0.25, 12.5],
    ["gpt-5.6-luna", 5, 0.5, 30],
  ],
};

const VENDORS = { claude: "claude", codex: "gpt" } as const;
const LINE_WORDS = new Set(["fable", "mythos", "opus", "sonnet", "haiku", "astra", "sol", "terra", "luna"]);
const UNLISTED_PRICE_LIMIT = 256;

export interface ModelPrice {
  readonly kind: "listed" | "nearest" | "reference";
  readonly model: string;
  readonly rates: TokenRecord;
}

interface VersionPrice {
  readonly version: number;
  readonly price: ModelPrice;
}

interface PriceCard {
  readonly listed: ReadonlyMap<string, ModelPrice>;
  readonly lines: ReadonlyMap<string, readonly VersionPrice[]>;
  readonly reference: ModelPrice;
  readonly unlisted: Map<string, ModelPrice>;
}

function rowPrice(route: PriceRoute, [model, input, cacheRead, output]: PriceRow, kind: ModelPrice["kind"]): ModelPrice {
  const unit = PRICE_UNITS[route];
  const base = input / unit;
  return { kind, model, rates: {
    input: base,
    cacheWrite5m: route === "claude" ? base * 1.25 : base,
    cacheWrite1h: route === "claude" ? base * 2 : base,
    cacheRead: cacheRead / unit,
    output: output / unit,
  } };
}

function wordsOf(family: string): string[] {
  return family.split(/[^a-z0-9]+/).filter(Boolean);
}

function versionWord(word: string | undefined): number | undefined {
  return word !== undefined && /^\d{1,2}$/.test(word) ? Number(word) : undefined;
}

function versionOf(words: readonly string[], line: number): number | undefined {
  const after = versionWord(words[line + 1]);
  if (after !== undefined) return after * 100 + (versionWord(words[line + 2]) ?? 0);
  const before = versionWord(words[line - 1]);
  if (before === undefined) return undefined;
  const major = versionWord(words[line - 2]);
  return major === undefined ? before * 100 : major * 100 + before;
}

function priceCard(route: PriceRoute, reference: PriceRow): PriceCard {
  const listed = new Map<string, ModelPrice>();
  const lines = new Map<string, VersionPrice[]>();
  for (const row of PRICE_ROWS[route]) {
    const price = rowPrice(route, row, "listed");
    listed.set(price.model, price);
    const words = wordsOf(price.model);
    const at = words.findIndex((word) => LINE_WORDS.has(word));
    const line = words[at];
    const version = versionOf(words, at);
    if (line === undefined || version === undefined) continue;
    const entries = lines.get(line) ?? [];
    entries.push({ version, price: { ...price, kind: "nearest" } });
    lines.set(line, entries);
  }
  for (const entries of lines.values()) entries.sort((a, b) => b.version - a.version);
  return { listed, lines, reference: rowPrice(route, reference, "reference"), unlisted: new Map() };
}

const CARDS = { claude: priceCard("claude", CLAUDE_REFERENCE), codex: priceCard("codex", CODEX_REFERENCE) } as const;

export function isPriceRoute(route: string): route is PriceRoute {
  return route === "claude" || route === "codex";
}

export function priceOf(route: string, model: string): ModelPrice | null {
  return isPriceRoute(route) ? priceOfFamily(route, familyOf(route, model)) : null;
}

// Use this when a caller already has the family name from familyOf.
export function priceOfFamily(route: PriceRoute, family: string): ModelPrice {
  const card = CARDS[route];
  if (family.length > MODEL_NAME_MAX) return card.reference;
  const known = card.listed.get(family) ?? card.unlisted.get(family);
  if (known !== undefined) return known;
  const price = unlistedPrice(route, card, family);
  if (card.unlisted.size >= UNLISTED_PRICE_LIMIT) card.unlisted.clear();
  card.unlisted.set(family, price);
  return price;
}

function unlistedPrice(route: PriceRoute, card: PriceCard, family: string): ModelPrice {
  const words = wordsOf(family);
  if (!words.includes(VENDORS[route])) return card.reference;
  const lineWords = words.filter((word) => LINE_WORDS.has(word));
  const line = lineWords[0];
  if (lineWords.length !== 1 || line === undefined) return card.reference;
  const candidates = card.lines.get(line);
  if (candidates === undefined) return card.reference;
  const version = versionOf(words, words.indexOf(line));
  const chosen = version === undefined ? candidates[0] : candidates.find((entry) => entry.version <= version) ?? candidates.at(-1);
  return chosen?.price ?? card.reference;
}

export function tokensFromColumns(columns: readonly number[]): TokenRecord {
  return {
    input: columns[0] ?? 0,
    cacheWrite5m: columns[1] ?? 0,
    cacheWrite1h: columns[2] ?? 0,
    cacheRead: columns[3] ?? 0,
    output: columns[4] ?? 0,
  };
}

const FLAT_RATES: TokenRecord = { input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5 };

function weighted(tokens: TokenRecord, rates: TokenRecord): number {
  return tokens.input * rates.input +
    tokens.cacheWrite5m * rates.cacheWrite5m +
    tokens.cacheWrite1h * rates.cacheWrite1h +
    tokens.cacheRead * rates.cacheRead +
    tokens.output * rates.output;
}

export function flatTotals(columns: readonly number[]): TokenRecord & { readonly weighted: number } {
  const tokens = tokensFromColumns(columns);
  return { ...tokens, weighted: weighted(tokens, FLAT_RATES) };
}

function familyRates(route: string, family: string): TokenRecord {
  return isPriceRoute(route) ? priceOfFamily(route, family).rates : FLAT_RATES;
}

export function familyCost(route: string, family: string): (tokens: TokenRecord) => number {
  const rates = familyRates(route, family);
  return (tokens) => weighted(tokens, rates);
}

export function costOfFamily(route: string, family: string, columns: readonly number[]): number {
  return weighted(tokensFromColumns(columns), familyRates(route, family));
}

export function costOf(route: string, columns: readonly number[], modelRows?: ReadonlyMap<string, readonly number[]>): number {
  if (!isPriceRoute(route)) return weighted(tokensFromColumns(columns), FLAT_RATES);
  const reference = CARDS[route].reference.rates;
  if (modelRows === undefined || modelRows.size === 0) return weighted(tokensFromColumns(columns), reference);
  const rest = TOKEN_BUCKETS.map((_, index) => columns[index] ?? 0);
  for (const row of modelRows.values()) {
    for (let i = 0; i < rest.length; i += 1) rest[i] = (rest[i] ?? 0) - (row[i] ?? 0);
  }
  // If the named rows exceed the route count, price that column with no split.
  const fits = rest.map((value) => value >= 0);
  const allFit = fits.every(Boolean);
  let cost = 0;
  // A saved line and the live rows must give the same sum.
  for (const name of [...modelRows.keys()].sort(compareText)) {
    const row = modelRows.get(name)!;
    const split = allFit ? row : fits.map((useName, index) => useName ? row[index] ?? 0 : 0);
    cost += costOfFamily(route, name, split);
  }
  const unnamed = rest.map((value, index) => fits[index] ? value : columns[index] ?? 0);
  return cost + weighted(tokensFromColumns(unnamed), reference);
}

// Dollar prices of one request, apart from the weighted units above. Here a long request costs more, and only a listed
// model has a price. Each number was read on COST_PRICE_READ_ON from
// https://platform.claude.com/docs/en/about-claude/pricing for Claude and
// https://developers.openai.com/api/docs/pricing for GPT.
export const COST_PRICE_RULE = 1;
export const COST_PRICE_READ_ON = "2026-12-29";
// The Codex rows are credits of https://learn.chatgpt.com/docs/pricing. At this factor each row gives the API price in
// USD (compared on COST_PRICE_READ_ON).
export const CODEX_CREDITS_PER_USD = 25;
// A model of the OpenAI price page with no credit row: USD per million tokens.
export const USD_ONLY_ROWS: readonly PriceRow[] = [["gpt-5.5", 5, 0.50, 30]];

// The rates of a request with more prompt tokens than this. They apply to all tokens of the request.
interface LongPrice {
  readonly above: number;
  readonly rates: TokenRecord;
}

interface DollarPrice {
  readonly rates: TokenRecord;
  readonly long?: LongPrice | undefined;
}

function longPrice(rates: TokenRecord, above: number, inputTimes: number, outputTimes: number): LongPrice {
  return { above, rates: {
    input: rates.input * inputTimes,
    cacheWrite5m: rates.cacheWrite5m * inputTimes,
    cacheWrite1h: rates.cacheWrite1h * inputTimes,
    cacheRead: rates.cacheRead * inputTimes,
    output: rates.output * outputTimes,
  } };
}

function claudeDollars([model, input, cacheRead, output]: PriceRow): [string, DollarPrice] {
  const rates = { input, cacheWrite5m: input * 1.25, cacheWrite1h: input * 2, cacheRead, output };
  return [model, { rates, long: model === "claude-haiku-5-5" ? longPrice(rates, 100_000, 5, 5) : undefined }];
}

// codexTokens reads one count of cache writes, with no lifetime, so both write columns take the same factor.
function openAiDollars([model, input, cacheRead, output]: PriceRow, writeTimes: number): [string, DollarPrice] {
  const write = input * writeTimes;
  const rates = { input, cacheWrite5m: write, cacheWrite1h: write, cacheRead, output };
  return [model, { rates, long: longPrice(rates, 272_000, 2, 1.5) }];
}

const DOLLAR_PRICES: ReadonlyMap<string, DollarPrice> = new Map([
  ...PRICE_ROWS.claude.map(claudeDollars),
  ...PRICE_ROWS.codex.map(([model, input, cacheRead, output]) => openAiDollars(
    [model, input / CODEX_CREDITS_PER_USD, cacheRead / CODEX_CREDITS_PER_USD, output / CODEX_CREDITS_PER_USD], 1.25)),
  // These have no write price, so a write costs the input price.
  ...USD_ONLY_ROWS.map((row) => openAiDollars(row, 1)),
]);

// Dollars for one request, or null if no table lists the model. Never add requests first: the long price is per request.
export function usdOf(model: string, tokens: TokenRecord): number | null {
  // Only Cursor names have their own family rule, so one route serves the models of both tables.
  const price = DOLLAR_PRICES.get(familyOf("claude", model));
  if (price === undefined) return null;
  const prompt = tokens.input + tokens.cacheWrite5m + tokens.cacheWrite1h + tokens.cacheRead;
  const rates = price.long !== undefined && prompt > price.long.above ? price.long.rates : price.rates;
  return weighted(tokens, rates) / 1_000_000;
}
