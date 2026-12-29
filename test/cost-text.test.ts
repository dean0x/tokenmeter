import "./isolate.ts";

import assert from "node:assert/strict";
import { test } from "node:test";
import { errorRecord, type TokenRecord } from "../src/core.ts";
import type { CostGroup, Reason, ReasonCode, SessionCost } from "../src/cost.ts";
import type { FindFailure, ListedSession } from "../src/cost-session.ts";
import * as view from "../src/cost-text.ts";
import type { WeekShare } from "../src/cost-text.ts";
import type { Zone } from "../src/periods.ts";
import { installSuiteGuard } from "./helpers.ts";

installSuiteGuard();

const UTC: Zone = { offsetMs: () => 0 };
const NOW = Date.UTC(2026, 11, 29, 12);
const HOUR = 3_600_000;

const tokens = (input: number, write5m: number, write1h: number, read: number, output: number): TokenRecord => ({
  input, cacheWrite5m: write5m, cacheWrite1h: write1h, cacheRead: read, output,
});
const group = (requests: number, use: TokenRecord, usd: number | null, unpriced = 0): CostGroup => ({ requests, tokens: use, usd, unpriced });
const NONE = group(0, tokens(0, 0, 0, 0, 0), 0);
const claudeShare = (pct: number): WeekShare => ({ agent: "claude", pct, reason: null });
const codexShare = (pct: number): WeekShare => ({ agent: "codex", pct, reason: null });

function session(over: Partial<SessionCost> = {}): SessionCost {
  return {
    agent: "claude", id: "5f2c9a7d01be", folder: "webapp", root: null, selectedBy: "environment",
    otherSession: null, idle: false, archiveNotSearched: false, searchCut: false,
    startedAt: Date.UTC(2026, 11, 29, 9, 12), lastReplyAt: Date.UTC(2026, 11, 29, 11, 47),
    total: group(1, tokens(100, 0, 0, 0, 10), 1),
    lead: { ...group(1, tokens(100, 0, 0, 0, 10), 1), compact: null },
    subagents: { ...NONE, count: 0 },
    models: [{ model: "claude-sonnet-5-6", ...group(1, tokens(100, 0, 0, 0, 10), 1) }],
    reasons: [], partial: false, canBeTooHigh: false, copiedReplies: 0, weighted: [],
    ...over,
  };
}

// The count sets both flags from its reasons.
function withReasons(reasons: readonly Reason[], over: Partial<SessionCost> = {}): SessionCost {
  const high: ReadonlySet<ReasonCode> = new Set(["other_session_rows", "lower_price"]);
  return session({
    reasons, partial: reasons.some((reason) => !high.has(reason.code)), canBeTooHigh: reasons.some((reason) => high.has(reason.code)), ...over,
  });
}

function textOf(of: SessionCost, shares: readonly WeekShare[] = [], zone: Zone = UTC): string {
  const text = view.costText(of, shares, zone);
  assert.ok(text.ok, "the text passes its own check");
  return text.value;
}

const linesOf = (of: SessionCost, shares: readonly WeekShare[] = []): string[] => textOf(of, shares).split("\n");

// The lines below the reason heading, up to the next empty line.
function reasonLines(of: SessionCost): string[] {
  const all = linesOf(of);
  const start = all.findIndex((line) => line.endsWith(", because:"));
  assert.ok(start >= 0, "there is a reason block");
  const end = all.indexOf("", start);
  return all.slice(start + 1, end < 0 ? undefined : end);
}

function assertFits(text: string): void {
  for (const line of text.split("\n")) assert.ok(line.length <= 80, `${line.length} columns: ${line}`);
  assert.match(text, /^[\x20-\x7E\n]*$/);
}

// ---------------------------------------------------------------------------
// The five examples
// ---------------------------------------------------------------------------

const EXAMPLE_A = session({
  total: group(236, tokens(110_000, 800_000, 500_000, 30_000_000, 120_000), 13.2),
  lead: {
    ...group(96, tokens(50_000, 0, 500_000, 20_300_000, 65_000), 9.56),
    compact: group(2, tokens(10_000, 0, 0, 300_000, 5_000), 0.2),
  },
  subagents: { ...group(140, tokens(60_000, 800_000, 0, 9_700_000, 55_000), 3.64), count: 3 },
  models: [
    { model: "claude-opus-5-6", ...group(96, tokens(50_000, 0, 500_000, 20_300_000, 65_000), 9.56) },
    { model: "claude-sonnet-5-6", ...group(140, tokens(60_000, 800_000, 0, 9_700_000, 55_000), 3.64) },
  ],
  reasons: [{ code: "web_calls", count: 2 }],
  partial: true,
});

test("example (a): a Claude Code session with subagents", () => {
  assert.equal(textOf(EXAMPLE_A, [claudeShare(1.5)]), [
    "The session of this agent cost at least $13.20.",
    "Claude Code 5f2c9a7d01be, folder webapp.",
    "Started 2026-12-29 09:12. Last reply 2026-12-29 11:47.",
    "API list prices of 2026-12-29. This is not a bill.",
    "",
    "                      Requests   Input Cache write Cache read  Output       Cost",
    "Main session                96     50k        500k      20.3M     65k      $9.56",
    "  of that, compacts          2     10k           0       300k      5k      $0.20",
    "Subagents (3)              140     60k        800k       9.7M     55k      $3.64",
    "Total                      236    110k        1.3M        30M    120k     $13.20",
    "",
    "claude-opus-5-6             96     50k        500k      20.3M     65k      $9.56",
    "claude-sonnet-5-6          140     60k        800k       9.7M     55k      $3.64",
    "",
    "About 1.5% of one Claude week, at the rate of this week.",
    "",
    "At least, because:",
    "- 2 web calls: the log does not show the tokens that they used.",
    "",
    "Claude Code's own total is higher: usually by about 4%, in the worst case we saw",
    "by 68% (a session with much web research).",
  ].join("\n"));
});

test("example (b): a Codex session with subagents", () => {
  const codex = session({
    agent: "codex", id: "3b90e1c47d52", folder: "api-server", selectedBy: "folder",
    startedAt: Date.UTC(2026, 11, 28, 16, 40), lastReplyAt: Date.UTC(2026, 11, 28, 19, 5),
    total: group(250, tokens(850_000, 0, 0, 32_000_000, 160_000), 7.04),
    lead: { ...group(180, tokens(500_000, 0, 0, 27_000_000, 110_000), 6), compact: null },
    subagents: { ...group(70, tokens(350_000, 0, 0, 5_000_000, 50_000), 1.04), count: 2 },
    models: [
      { model: "gpt-6.1-sol", ...group(230, tokens(650_000, 0, 0, 31_000_000, 140_000), 7) },
      { model: "gpt-6-luna", ...group(20, tokens(200_000, 0, 0, 1_000_000, 20_000), 0.04) },
    ],
  });
  assert.equal(textOf(codex, [codexShare(2)]), [
    "The newest session of this folder cost $7.04.",
    "Codex 3b90e1c47d52, folder api-server.",
    "Started 2026-12-28 16:40. Last reply 2026-12-28 19:05.",
    "API list prices of 2026-12-29. This is not a bill.",
    "",
    "                      Requests   Input Cache write Cache read  Output       Cost",
    "Main session               180    500k           0        27M    110k      $6.00",
    "Subagents (2)               70    350k           0         5M     50k      $1.04",
    "Total                      250    850k           0        32M    160k      $7.04",
    "",
    "gpt-6.1-sol                230    650k           0        31M    140k      $7.00",
    "gpt-6-luna                  20    200k           0         1M     20k      $0.04",
    "",
    "About 2% of one Codex week, at the rate of this week.",
  ].join("\n"));
});

const NO_SESSIONS: FindFailure = {
  code: "session_not_found", selectedBy: "folder", setFolder: false, compressed: false, sessions: [],
};
const failure = (over: Partial<FindFailure>): FindFailure => ({ ...NO_SESSIONS, ...over });
const LAST: readonly ListedSession[] = [
  { id: "5f2c9a7d01be", agent: "claude", folder: "webapp", last_write_at: NOW - 2 * HOUR },
  { id: "3b90e1c47d52", agent: "codex", folder: "api-server", last_write_at: NOW - 19 * HOUR },
];

function failureText(of: FindFailure): string {
  const text = view.costErrorText(of, NOW);
  assert.ok(text.ok, "the text passes its own check");
  return text.value;
}

test("example (c): no session in this folder", () => {
  assert.equal(failureText(failure({ sessions: LAST })), [
    "No session of this folder was found. Give the ID of a session.",
    "",
    "The last sessions on this computer:",
    "Agent        ID            Folder                                   Last write",
    "Claude Code  5f2c9a7d01be  webapp                                   2h ago",
    "Codex        3b90e1c47d52  api-server                               19h ago",
    "",
    "Run: tokenmeter cost ID",
  ].join("\n"));
});

const EXAMPLE_D = withReasons([{ code: "unknown_price", count: 5 }], {
  agent: "codex", id: "71d0c3be9f24", folder: "billing", selectedBy: "argument",
  startedAt: Date.UTC(2026, 11, 27, 10, 2), lastReplyAt: Date.UTC(2026, 11, 27, 10, 48),
  total: group(85, tokens(280_000, 0, 0, 10_100_000, 102_000), 2.5, 5),
  lead: { ...group(80, tokens(250_000, 0, 0, 10_000_000, 100_000), 2.5), compact: null },
  subagents: { ...group(5, tokens(30_000, 0, 0, 100_000, 2_000), null, 5), count: 1 },
  models: [
    { model: "gpt-6.1-sol", ...group(80, tokens(250_000, 0, 0, 10_000_000, 100_000), 2.5) },
    { model: "codex-auto-review", ...group(5, tokens(30_000, 0, 0, 100_000, 2_000), null, 5) },
  ],
});

test("example (d): a model with no list price", () => {
  assert.equal(textOf(EXAMPLE_D, [{ agent: "codex", pct: null, reason: "not_collected" }]), [
    "Session 71d0c3be9f24 cost at least $2.50.",
    "Codex 71d0c3be9f24, folder billing.",
    "Started 2026-12-27 10:02. Last reply 2026-12-27 10:48.",
    "API list prices of 2026-12-29. This is not a bill.",
    "",
    "                      Requests   Input Cache write Cache read  Output       Cost",
    "Main session                80    250k           0        10M    100k      $2.50",
    "Subagents (1)                5     30k           0       100k      2k    unknown",
    "Total                       85    280k           0      10.1M    102k      $2.50",
    "",
    "gpt-6.1-sol                 80    250k           0        10M    100k      $2.50",
    "codex-auto-review            5     30k           0       100k      2k    unknown",
    "",
    "Share of the week: not known. Run tokenmeter collect first.",
    "",
    "At least, because:",
    "- 5 requests of codex-auto-review have no list price.",
  ].join("\n"));
});

test("example (e): a compressed log", () => {
  assert.equal(failureText(failure({ code: "session_unreadable", selectedBy: "argument", compressed: true })), [
    "The cost of this session is not known. Its log is compressed or archived, and",
    "this version of tokenmeter can not read it yet.",
  ].join("\n"));
});

// ---------------------------------------------------------------------------
// Line 1, the header and the notes
// ---------------------------------------------------------------------------

test("line 1 and the heading say at least, about or nothing, by the two signs", () => {
  const low = withReasons([{ code: "read_limit", count: null }]);
  const high = withReasons([{ code: "other_session_rows", count: null }]);
  const both = withReasons([{ code: "read_limit", count: null }, { code: "lower_price", count: 5 }]);
  const seen = [session(), low, high, both].map((of) => {
    const all = linesOf(of);
    return [all[0], all.find((line) => line.endsWith(", because:")) ?? null];
  });
  assert.deepEqual(seen, [
    ["The session of this agent cost $1.00.", null],
    ["The session of this agent cost at least $1.00.", "At least, because:"],
    ["The session of this agent cost about $1.00.", "Not exact, because:"],
    ["The session of this agent cost about $1.00.", "Not exact, because:"],
  ]);
});

const RULES = ["environment", "folder", "argument"] as const;
const empty = (usd: number | null): Partial<SessionCost> => ({
  total: { ...NONE, usd }, lead: { ...NONE, usd, compact: null }, subagents: { ...NONE, usd, count: 0 }, models: [], lastReplyAt: null,
});

test("a session with no reply yet costs 0 and has its own line 1 for each rule", () => {
  const firsts = RULES.map((selectedBy) => linesOf(session({ ...empty(0), selectedBy }))[0]);
  assert.deepEqual(firsts, [
    "The session of this agent has no reply yet. Its cost is $0.00.",
    "The newest session of this folder has no reply yet. Its cost is $0.00.",
    "Session 5f2c9a7d01be has no reply yet. Its cost is $0.00.",
  ]);
});

test("a session with no reply yet shows no table and no last reply", () => {
  assert.equal(textOf(session({ ...empty(0), selectedBy: "folder" })), [
    "The newest session of this folder has no reply yet. Its cost is $0.00.",
    "Claude Code 5f2c9a7d01be, folder webapp.",
    "Started 2026-12-29 09:12.",
    "API list prices of 2026-12-29. This is not a bill.",
    "",
    "Claude Code's own total is higher: usually by about 4%, in the worst case we saw",
    "by 68% (a session with much web research).",
  ].join("\n"));
});

test("a total that is not known is named as not known for each rule", () => {
  const loss = [{ code: "unreadable_file", count: 1 }] as const;
  const unpriced = session({ total: group(3, tokens(1, 0, 0, 0, 1), null, 3) });
  const firsts = RULES.map((selectedBy) => linesOf(withReasons(loss, { ...empty(null), selectedBy }))[0]);
  assert.deepEqual([...firsts, linesOf(unpriced)[0]], [
    "The cost of the session of this agent is not known.",
    "The cost of the newest session of this folder is not known.",
    "The cost of session 5f2c9a7d01be is not known.",
    "The cost of the session of this agent is not known.",
  ]);
});

test("line 2 has no folder part without a folder, and line 3 is the local time", () => {
  const east: Zone = { offsetMs: () => 2 * HOUR };
  const all = textOf(session({ folder: null }), [], east).split("\n");
  assert.deepEqual(all.slice(1, 3), ["Claude Code 5f2c9a7d01be.", "Started 2026-12-29 11:12. Last reply 2026-12-29 13:47."]);
});

test("a long folder is cut to 40 characters in a visible way", () => {
  const line = linesOf(session({ folder: "f".repeat(64) }))[1];
  assert.equal(line, `Claude Code 5f2c9a7d01be, folder ${"f".repeat(37)}....`);
});

test("the fixed notes stand below the header, each only when it applies", () => {
  const other = { id: "3b90e1c47d52", agent: "claude", last_write_at: NOW } as const;
  const active = linesOf(session({ root: "3b90e1c47d52", copiedReplies: 12, otherSession: other }));
  assert.deepEqual(active.slice(4, 10), [
    "",
    "This is one subagent. Its main session is 3b90e1c47d52.",
    "12 copied replies of another session are not counted.",
    "Another session of this folder was active in the last 30 minutes:",
    "Claude Code 3b90e1c47d52.",
    "",
  ]);
  const idle = linesOf(session({ idle: true, copiedReplies: 1, otherSession: other }));
  assert.deepEqual(idle.slice(4, 9), [
    "",
    "1 copied reply of another session is not counted.",
    "This session had no new row for 30 minutes.",
    "The newest session of this folder is Claude Code 3b90e1c47d52.",
    "",
  ]);
});

test("only a Claude answer has the line about the total of Claude Code", () => {
  const { usual, worst } = view.CLAUDE_CODE_TOTAL_HIGHER_PCT;
  assert.ok(textOf(session()).includes(`usually by about ${usual}%, in the worst case we saw\nby ${worst}% (`));
  assert.ok(!textOf(session({ agent: "codex" })).includes("own total"));
});

// ---------------------------------------------------------------------------
// The share of the week
// ---------------------------------------------------------------------------

const shareLines = (shares: readonly WeekShare[]): string[] => linesOf(session(), shares).filter((line) => / week[:,]/.test(line));

test("each share reason has its fixed text", () => {
  const texts = (["not_collected", "not_ready", "other_log_folder", "data_unreadable"] as const)
    .flatMap((reason) => shareLines([{ agent: "claude", pct: null, reason }]));
  assert.deepEqual(texts, [
    "Share of the week: not known. Run tokenmeter collect first.",
    "Share of the week: not known. There is not enough data yet.",
    "Share of the week: not known. The log folder is not the default one.",
    "Share of the week: not known. The saved data could not be read.",
  ]);
});

test("a mixed session names the agent in each share line", () => {
  assert.deepEqual(shareLines([claudeShare(1.5), { agent: "codex", pct: null, reason: "not_collected" }]), [
    "About 1.5% of one Claude week, at the rate of this week.",
    "Share of the Codex week: not known. Run tokenmeter collect first.",
  ]);
  assert.deepEqual(shareLines([{ agent: "claude", pct: null, reason: "other_log_folder" }, codexShare(3)]), [
    "Share of the Claude week: not known. The log folder is not the default one.",
    "About 3% of one Codex week, at the rate of this week.",
  ]);
});

test("a share has one decimal below 10%, and a share above 0 does not show as zero", () => {
  const shown = [0.01, 0.05, 2.04, 9.94, 9.96, 12.6, 0].map((pct) => shareLines([claudeShare(pct)])[0]?.split(" of one")[0]);
  assert.deepEqual(shown, ["Less than 0.1%", "About 0.1%", "About 2%", "About 9.9%", "About 10%", "About 13%", "About 0%"]);
});

// ---------------------------------------------------------------------------
// The reason lines
// ---------------------------------------------------------------------------

test("each reason has its fixed line for a count above 1", () => {
  const reasons: Reason[] = [
    { code: "web_calls", count: 2 }, { code: "compact_without_usage", count: 2 }, { code: "extra_price", count: 3 },
    { code: "relayed_replies", count: 4 }, { code: "bad_rows", count: 2 }, { code: "unreadable_file", count: 2 },
    { code: "read_limit", count: null }, { code: "compressed_log", count: 2 }, { code: "old_log_format", count: null },
    { code: "other_session_rows", count: null }, { code: "lower_price", count: 5 },
  ];
  assert.deepEqual(reasonLines(withReasons(reasons)), [
    "- 2 web calls: the log does not show the tokens that they used.",
    "- 2 compact requests have no token count.",
    "- 3 requests have a higher price that tokenmeter does not know.",
    "- 4 replies of Cursor or Devin are not counted.",
    "- 2 log rows could not be used.",
    "- 2 log files or folders could not be read.",
    "- A read limit stopped the count, so a part of the use is missing.",
    "- 2 compressed or archived logs could not be read.",
    "- The log has an old format that does not show the compact requests.",
    "- The number can include use of the session that this one came from.",
    "- 5 requests have a lower price (Flex) that tokenmeter does not know.",
  ]);
});

test("one count of 1 uses the singular", () => {
  const codes = ["web_calls", "compact_without_usage", "extra_price", "relayed_replies", "bad_rows", "unreadable_file",
    "compressed_log", "lower_price"] as const;
  const one = session().models.map((row) => ({ ...row, unpriced: 1 }));
  const reasons = [...codes, "unknown_price" as const].map((code): Reason => ({ code, count: 1 }));
  assert.deepEqual(reasonLines(withReasons(reasons, { models: one })), [
    "- 1 web call: the log does not show the tokens that it used.",
    "- 1 compact request has no token count.",
    "- 1 request has a higher price that tokenmeter does not know.",
    "- 1 reply of Cursor or Devin is not counted.",
    "- 1 log row could not be used.",
    "- 1 log file or folder could not be read.",
    "- 1 compressed or archived log could not be read.",
    "- 1 request has a lower price (Flex) that tokenmeter does not know.",
    "- 1 request of claude-sonnet-5-6 has no list price.",
  ]);
});

test("web calls with no number have their own line", () => {
  assert.deepEqual(reasonLines(withReasons([{ code: "web_calls", count: null }])), [
    "- Web calls: the log does not show the tokens that they used.",
  ]);
});

test("a search limit has one line for each of its causes", () => {
  const limit = [{ code: "search_limit", count: null }] as const;
  const archive = "- Archived Codex logs were not searched, because --codex-root is set.";
  const cut = "- Not all folders were searched.";
  const seen = [[true, false], [false, true], [true, true]].map(([archiveNotSearched, searchCut]) =>
    reasonLines(withReasons(limit, { archiveNotSearched: archiveNotSearched === true, searchCut: searchCut === true })));
  assert.deepEqual(seen, [[archive], [cut], [archive, cut]]);
});

// ---------------------------------------------------------------------------
// Amounts, names and the last check
// ---------------------------------------------------------------------------

test("an amount above 0 and under one cent does not show as zero", () => {
  const small = group(1, tokens(1, 0, 0, 0, 0), 0.0000001);
  const all = linesOf(session({ total: small, lead: { ...small, compact: null }, models: [{ model: "gpt-6-luna", ...small }] }));
  assert.equal(all[0], "The session of this agent cost <$0.01.");
  assert.ok(all.filter((line) => /^(Main session|Total|gpt-6-luna) /.test(line)).every((line) => line.endsWith(" <$0.01")));
  assert.equal(all.filter((line) => line.endsWith("<$0.01")).length, 3);
});

// The longest names, large amounts and every line that can show.
function largest(): SessionCost {
  const use = tokens(9e14, 9e14, 9e14, 9e14, 9e14);
  const big = group(500_000, use, 123_456_789.123456, 500_000);
  const models = Array.from({ length: 17 }, (_, index) => ({ model: `${"m".repeat(62)}${String(index).padStart(2, "0")}`, ...big }));
  const reasons = ([
    "web_calls", "compact_without_usage", "unknown_price", "extra_price", "relayed_replies", "bad_rows", "unreadable_file",
    "search_limit", "read_limit", "compressed_log", "old_log_format", "other_session_rows", "lower_price",
  ] as const).map((code): Reason => ({ code, count: 500_000 }));
  return withReasons(reasons, {
    folder: "f".repeat(64), root: "3b90e1c47d52", idle: true, copiedReplies: 500_000,
    otherSession: { id: "3b90e1c47d52", agent: "claude", last_write_at: NOW },
    archiveNotSearched: true, searchCut: true, total: big, lead: { ...big, compact: big }, subagents: { ...big, count: 500_000 }, models,
  });
}

test("long model names and large amounts stay in 80 columns, and a cut name shows it", () => {
  const text = textOf(largest(), [{ agent: "claude", pct: null, reason: "other_log_folder" }, codexShare(123456)]);
  assertFits(text);
  const rows = text.split("\n").filter((line) => line.startsWith("mmm"));
  assert.equal(rows.length, 17);
  assert.ok(rows.every((line) => line.startsWith(`${"m".repeat(19)}... `) && line.endsWith("  $123M")), rows[0]);
});

test("a text that is not printable ASCII or is too wide is an error", () => {
  const unsafe = { ok: false, error: "unsafe_text" };
  assert.deepEqual(view.costText(session({ folder: "caf\u00e9" }), [], UTC), unsafe);
  // A value can not add a line of its own.
  assert.deepEqual(view.costText(session({ folder: "a\nTotal $0.00" }), [], UTC), unsafe);
  assert.deepEqual(view.costText(session({ id: "0".repeat(90) }), [], UTC), unsafe);
  const listed: ListedSession = { id: "\u001b[2J", agent: "codex", folder: null, last_write_at: null };
  assert.deepEqual(view.costErrorText(failure({ sessions: [listed] }), NOW), unsafe);
});

// ---------------------------------------------------------------------------
// The JSON data
// ---------------------------------------------------------------------------

const PLAN_JSON = "{\"session\":{\"id\":\"5f2c9a7d01be\",\"agent\":\"claude\",\"folder\":\"webapp\",\"root\":null,\"started_at\":1798535520000,\"last_reply_at\":1798544820000,\"selected_by\":\"environment\"},\"requests\":236,\"tokens\":{\"input\":110000,\"cache_write_5m\":800000,\"cache_write_1h\":500000,\"cache_read\":30000000,\"output\":120000},\"cost_usd\":13.2,\"unpriced\":0,\"partial\":true,\"can_be_too_high\":false,\"reasons\":[{\"code\":\"web_calls\",\"count\":2}],\"basis\":\"logged_requests\",\"claude_code_total_higher_pct\":{\"usual\":4,\"worst\":68},\"models\":[{\"model\":\"claude-opus-5-6\",\"requests\":96,\"tokens\":{\"input\":50000,\"cache_write_5m\":0,\"cache_write_1h\":500000,\"cache_read\":20300000,\"output\":65000},\"cost_usd\":9.56,\"unpriced\":0},{\"model\":\"claude-sonnet-5-6\",\"requests\":140,\"tokens\":{\"input\":60000,\"cache_write_5m\":800000,\"cache_write_1h\":0,\"cache_read\":9700000,\"output\":55000},\"cost_usd\":3.64,\"unpriced\":0}],\"lead\":{\"requests\":96,\"tokens\":{\"input\":50000,\"cache_write_5m\":0,\"cache_write_1h\":500000,\"cache_read\":20300000,\"output\":65000},\"cost_usd\":9.56,\"unpriced\":0,\"compact\":{\"requests\":2,\"tokens\":{\"input\":10000,\"cache_write_5m\":0,\"cache_write_1h\":0,\"cache_read\":300000,\"output\":5000},\"cost_usd\":0.2,\"unpriced\":0}},\"subagents\":{\"count\":3,\"requests\":140,\"tokens\":{\"input\":60000,\"cache_write_5m\":800000,\"cache_write_1h\":0,\"cache_read\":9700000,\"output\":55000},\"cost_usd\":3.64,\"unpriced\":0},\"copied_replies\":0,\"other_session\":null,\"week_shares\":[{\"agent\":\"claude\",\"pct\":1.5,\"reason\":null}],\"prices\":{\"rule\":1,\"read_on\":\"2026-12-29\",\"unit\":\"USD\"}}";

test("the JSON data of example (a) is the one of the plan, field for field", () => {
  assert.equal(JSON.stringify(view.costData(EXAMPLE_A, [claudeShare(1.5)])), PLAN_JSON);
});

test("the JSON rounds dollars to 6 decimals and keeps null", () => {
  const data = view.costData(session({
    total: group(2, tokens(1, 0, 0, 0, 1), 0.1 + 0.2 + 0.00000049, 1),
    subagents: { ...group(1, tokens(1, 0, 0, 0, 1), null, 1), count: 1 },
  }), []);
  assert.deepEqual([data.cost_usd, data.subagents.cost_usd, data.lead.compact, data.claude_code_total_higher_pct], [
    0.3, null, null, view.CLAUDE_CODE_TOTAL_HIGHER_PCT,
  ]);
  assert.equal(view.costData(session({ agent: "codex" }), []).claude_code_total_higher_pct, null);
});

test("the JSON has no field that is not listed", () => {
  const extra = { path: "/private/place" };
  const data = view.costData(withReasons([{ code: "bad_rows", count: 1, ...extra }], {
    otherSession: { id: "3b90e1c47d52", agent: "codex", last_write_at: NOW, ...extra },
    total: { ...group(1, { ...tokens(1, 0, 0, 0, 1), ...extra }, 1), ...extra },
    weighted: [{ agent: "claude", units: 5 }],
  }), [{ ...claudeShare(1), ...extra }]);
  assert.ok(!JSON.stringify(data).includes("private"));
  assert.ok(!JSON.stringify(data).includes("units"));
  assert.deepEqual(data.other_session, { id: "3b90e1c47d52", agent: "codex", last_write_at: NOW });
});

test("the largest answer stays under 64 KiB", () => {
  const data = view.costData(largest(), [claudeShare(100), codexShare(100)]);
  assert.equal(data.models.length, 17);
  assert.ok(Buffer.byteLength(JSON.stringify({ schema: "tokenmeter.v1", ok: true, data })) < 64 * 1024);
});

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

const BY_ID = "No log of this session is in the log folders. The agent can have deleted it, or the ID is wrong.";

test("each failure has the fixed hint of its case", () => {
  const cases: [Partial<FindFailure>, string][] = [
    [{ code: "usage_error", selectedBy: "argument" }, "Give a full session ID, or the 12 characters that tokenmeter sessions shows."],
    [{ code: "usage_error", selectedBy: "environment" },
      "A session variable of Claude Code or Codex does not hold a session ID. Give the ID of the session."],
    [{ selectedBy: "argument" }, BY_ID],
    [{ selectedBy: "environment" }, BY_ID],
    [{ selectedBy: "argument", setFolder: true },
      `${BY_ID} A flag, CLAUDE_CONFIG_DIR or CODEX_HOME sets the folder, so tokenmeter searched only that folder.`],
    [{ selectedBy: "folder" }, "No session of this folder was found. Give the ID of a session."],
    [{ code: "session_ambiguous" },
      "Claude Code and Codex both give a session ID here, so tokenmeter chooses none. Give the ID of one session."],
    [{ code: "search_incomplete" }, "tokenmeter could not search all logs, so it can not name the session. The session can still exist."],
    [{ code: "log_root_unusable" },
      "A log folder from a flag, CLAUDE_CONFIG_DIR or CODEX_HOME is not an absolute path to a folder. tokenmeter used no other folder."],
    [{ code: "session_unreadable" }, "The log of this session exists, but tokenmeter could not read it or refused it as not safe."],
    [{ code: "session_unreadable", compressed: true },
      "The cost of this session is not known. Its log is compressed or archived, and this version of tokenmeter can not read it yet."],
    [{ code: "agent_not_supported" }, "This is a Kimi session. tokenmeter can not calculate the cost of a Kimi session yet."],
  ];
  for (const [over, hint] of cases) {
    const of = failure(over);
    assert.equal(view.costError(of).hint, hint);
    assert.equal(view.costError(of).code, of.code);
    const text = failureText(of);
    assertFits(text);
    assert.equal(text.replaceAll("\n", " "), hint);
  }
});

test("each new failure code has its usual hint in the shared table", () => {
  const codes = [
    "session_not_found", "session_ambiguous", "search_incomplete", "log_root_unusable", "session_unreadable", "agent_not_supported",
  ] as const;
  for (const code of codes) assert.equal(errorRecord(code).hint, view.costError(failure({ code, selectedBy: "argument" })).hint, code);
});

test("only the three codes with a list carry the sessions", () => {
  const listed = LAST.map((row) => ({ ...row, path: "/private/place" }));
  const of = (over: Partial<FindFailure>) => view.costError(failure({ sessions: listed, ...over }));
  for (const over of [{ selectedBy: "folder" }, { code: "session_ambiguous" }, { code: "search_incomplete" }] as const) {
    assert.deepEqual(of(over).sessions, LAST);
  }
  assert.equal("sessions" in of({ selectedBy: "argument" }), false);
  assert.equal("sessions" in of({ code: "session_unreadable" }), false);
});

test("an ambiguous ID lists the sessions that match, with unknown for a missing value", () => {
  const sessions: ListedSession[] = [
    { id: "5f2c9a7d01be", agent: "claude", folder: null, last_write_at: null },
    { id: "3b90e1c47d52", agent: "codex", folder: "f".repeat(64), last_write_at: NOW },
  ];
  const text = failureText(failure({ code: "session_ambiguous", selectedBy: "argument", sessions }));
  assertFits(text);
  assert.deepEqual(text.split("\n").slice(3), [
    "The sessions that match:",
    "Agent        ID            Folder                                   Last write",
    "Claude Code  5f2c9a7d01be  unknown                                  unknown",
    `Codex        3b90e1c47d52  ${"f".repeat(37)}... <1m ago`,
    "",
    "Run: tokenmeter cost ID",
  ]);
});
