// The start of the count in a limit window.
//
// A provider can set the used percent back before the reset time of the window. The
// burn then counts from that drop, not from the window start.
//
// Only a fresh reading can show a drop. An idle session or a copied rollout can repeat an
// old percent, so a lower reading that is not fresh is no proof of a reset.

export interface LimitReading {
  readonly at: number;
  readonly usedPercent: number;
}

export interface SavedReading extends LimitReading {
  // The reading came with a new API response of a session, or from the Codex app-server.
  readonly fresh?: boolean;
}

// The shortest span that a forecast counts, as a part of the window.
export const MIN_SPAN_FRACTION = 0.03;
// A drop of up to this many points is noise or rounding.
export const DROP_NOISE_POINTS = 2;

export function isDrop(fromPercent: number, toPercent: number): boolean {
  return toPercent < fromPercent - DROP_NOISE_POINTS;
}

// `readings` are those of one window in time order. Gives one part for each reset. After a
// reset, only fresh readings count: another one can be from before it.
export function splitAtResets<T extends SavedReading>(readings: readonly T[]): readonly (readonly T[])[] {
  let part: T[] = [];
  const parts = [part];
  let last: T | null = null;
  for (const reading of readings) {
    if (reading.fresh === true) {
      if (last !== null && isDrop(last.usedPercent, reading.usedPercent)) {
        part = [];
        parts.push(part);
      }
      last = reading;
    } else if (parts.length > 1) continue;
    part.push(reading);
  }
  return parts;
}

// The first reading after the last reset inside the window, or null when there was none.
export function startAfterReset(readings: readonly SavedReading[]): LimitReading | null {
  const parts = splitAtResets(readings);
  const first = parts.length > 1 ? parts.at(-1)?.[0] : undefined;
  return first === undefined ? null : { at: first.at, usedPercent: first.usedPercent };
}
