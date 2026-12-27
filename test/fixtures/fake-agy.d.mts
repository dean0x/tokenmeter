export const AGY_CANARY: "fake-agy-canary";
export const AGY_CANARY_REPLY: {
  readonly conversation_id: string;
  readonly status: string;
  readonly response: string;
  readonly duration_seconds: number;
  readonly num_turns: number;
  readonly usage: Readonly<Record<string, number>>;
  readonly command: {
    readonly name: string;
    readonly data: {
      readonly description: string;
      readonly groups: readonly {
        readonly name: string;
        readonly description: string;
        readonly buckets: readonly {
          readonly id: string;
          readonly name: string;
          readonly window: string;
          readonly remaining_fraction: number;
          readonly reset_time: string;
        }[];
      }[];
    };
  };
};
export type FakeAgyMode = "reply" | "env" | "hang";
export function writeFakeAgy(folder: string, mode?: FakeAgyMode, repliesScope?: "cwd" | "parent"): string;
export const GROK_CANARY: "fake-grok-canary";
export function grokCanaryReply(nowMs: number): {
  readonly status: string;
  readonly plan: string;
  readonly period: string;
  readonly usedPercent: number;
  readonly resetsAt: string;
  readonly payAsYouGo: { readonly mode: string; readonly usedCents: number };
  readonly partialFailure: null;
};
export function writeFakeGrok(
  folder: string, runFolder: string, mode?: FakeAgyMode, repliesScope?: "cwd" | "parent",
): string;
