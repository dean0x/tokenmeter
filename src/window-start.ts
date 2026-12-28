// The start of the count in a limit window.
//
// A provider can set the used percent back before the reset time of the window. The
// burn then counts from that drop, not from the window start.
//
// One lower reading is no proof of a reset. An idle session or a copied rollout can
// repeat an old, lower reading. After a real reset it can repeat an old, higher one.
// So the search follows each possible track of the use through the readings. A track
// climbs, and a reset starts it again at a lower level. A reading that does not fit
// costs the time that it stood, up to a limit. The limit is low for a lower reading:
// silence after it proves nothing. A reset costs more than two such readings. The limit
// is high for a higher reading, because it can be real use before a second reset. The
// track with the lowest cost wins. The newest reading must be on it.

export interface LimitReading {
  readonly at: number;
  readonly usedPercent: number;
}

// The shortest span that a forecast counts, as a part of the window.
export const MIN_SPAN_FRACTION = 0.03;
// The costs, as parts of the window: about 1, 5 and 2.5 hours of a week.
const MAX_LOWER_COST = 0.006;
const MAX_HIGHER_COST = 0.03;
const RESET_COST = 0.015;
// A drop of up to this many points is noise or rounding.
export const DROP_NOISE_POINTS = 2;

interface Track {
  readonly level: number;
  // The time of the last reading at the level.
  readonly levelAt: number;
  // The first reading after the last reset. Null: no reset, the count is from the window start.
  readonly start: LimitReading | null;
  // The time of the last reading at the level before the last reset.
  readonly peakAt: number;
  // The highest level before the last reset. An old reading can repeat it.
  readonly ceiling: number;
  readonly cost: number;
}

const NO_READINGS: Track = {
  level: 0, levelAt: Number.NEGATIVE_INFINITY, start: null, peakAt: Number.NEGATIVE_INFINITY, ceiling: 0, cost: 0,
};

export function isDrop(fromPercent: number, toPercent: number): boolean {
  return toPercent < fromPercent - DROP_NOISE_POINTS;
}

// With equal costs, no reset wins, then the later reset.
function isBetter(a: Track, b: Track): boolean {
  if (a.cost !== b.cost) return a.cost < b.cost;
  if (a.start === null || b.start === null) return a.start === null && b.start !== null;
  return a.start.at > b.start.at;
}

function follow(track: Track, reading: LimitReading, resetCost: number): Track {
  const { at, usedPercent } = reading;
  if (isDrop(track.level, usedPercent)) {
    return {
      level: usedPercent, levelAt: at, start: reading, peakAt: track.levelAt,
      ceiling: Math.max(track.ceiling, track.level), cost: track.cost + resetCost,
    };
  }
  return usedPercent >= track.level ? { ...track, level: usedPercent, levelAt: at } : track;
}

// A higher reading than any before it is real use. It can not be an old one.
function canBeOld(track: Track, { usedPercent }: LimitReading): boolean {
  return isDrop(track.level, usedPercent) || (usedPercent > track.level && usedPercent <= track.ceiling);
}

// Keeps the best track for each whole percent, so there are at most 101 tracks.
function bestByLevel(tracks: readonly Track[]): readonly Track[] {
  const best = new Map<number, Track>();
  for (const track of tracks) {
    const level = Math.floor(track.level);
    const kept = best.get(level);
    if (kept === undefined || isBetter(track, kept)) best.set(level, track);
  }
  return [...best.values()];
}

// Old, higher readings can hide the first readings after the reset from the track. Go
// back from its start to the lowest reading after the old peak.
function firstAfterPeak(readings: readonly LimitReading[], start: LimitReading, peakAt: number): LimitReading {
  return readings.reduceRight(
    (first, reading) =>
      reading.at > peakAt && reading.at < first.at && reading.usedPercent <= first.usedPercent ? reading : first,
    start,
  );
}

// `readings` are those of one window in time order, up to the newest one. Gives the
// first reading after the last reset inside the window, or null when there was none.
export function startAfterReset(readings: readonly LimitReading[], windowMs: number): LimitReading | null {
  const newest = readings.at(-1);
  if (newest === undefined) return null;
  const resetCost = RESET_COST * windowMs;
  let tracks: readonly Track[] = [NO_READINGS];
  readings.slice(0, -1).forEach((reading, index) => {
    const stoodMs = (readings[index + 1] ?? newest).at - reading.at;
    tracks = bestByLevel(tracks.flatMap((track) => {
      const followed = follow(track, reading, resetCost);
      if (!canBeOld(track, reading)) return [followed];
      const maxCost = windowMs * (reading.usedPercent < track.level ? MAX_LOWER_COST : MAX_HIGHER_COST);
      return [followed, { ...track, cost: track.cost + Math.min(stoodMs, maxCost) }];
    }));
  });
  const { start, peakAt } = tracks.map((track) => follow(track, newest, resetCost))
    .reduce((best, track) => (isBetter(track, best) ? track : best));
  if (start === null) return null;
  return newest.at - start.at < MIN_SPAN_FRACTION * windowMs ? start : firstAfterPeak(readings, start, peakAt);
}
