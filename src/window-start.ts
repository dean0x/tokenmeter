// The start of the count in a limit window, and the old readings after a reset.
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
// The shortest time in which the use can climb by 100 points, as a part of the window.
const FULL_CLIMB_FRACTION = 0.03;
// Two idle sessions that wake up together repeat their percents in less than this time.
const MIN_RISE_MS = 10_000;
// A drop of up to this many points is noise or rounding.
export const DROP_NOISE_POINTS = 2;

// The readings of a track, the newest first.
interface Step {
  readonly reading: LimitReading;
  readonly previous: Step | null;
}

interface Track {
  readonly level: number;
  // The time of the last reading at the level.
  readonly levelAt: number;
  // The first reading after the last reset. Null: no reset, the count is from the window start.
  readonly start: LimitReading | null;
  // The readings on the track since the last reset.
  readonly steps: Step | null;
  // The track up to the last reset.
  readonly before: Track | null;
  // The highest level before the last reset. An old reading can repeat it.
  readonly ceiling: number;
  readonly cost: number;
}

const NO_READINGS: Track = {
  level: 0, levelAt: Number.NEGATIVE_INFINITY, start: null, steps: null, before: null, ceiling: 0, cost: 0,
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
      level: usedPercent, levelAt: at, start: reading, steps: { reading, previous: null }, before: track,
      ceiling: Math.max(track.ceiling, track.level), cost: track.cost + resetCost,
    };
  }
  if (usedPercent < track.level) return track;
  return { ...track, level: usedPercent, levelAt: at, steps: { reading, previous: track.steps } };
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

function readingsOf(track: Track): readonly LimitReading[] {
  const newestFirst: LimitReading[] = [];
  for (let step = track.steps; step !== null; step = step.previous) newestFirst.push(step.reading);
  return newestFirst.reverse();
}

// The track with the lowest cost through all readings. Null: there is no reading.
function bestTrack(saved: readonly LimitReading[], windowMs: number): Track | null {
  const newest = saved.at(-1);
  if (newest === undefined) return null;
  // A repeat of the reading before it is no change. It must not cost more.
  const readings = saved.filter(
    ({ usedPercent }, index) => index === saved.length - 1 || usedPercent !== saved[index - 1]?.usedPercent,
  );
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
  return tracks.map((track) => follow(track, newest, resetCost))
    .reduce((best, track) => (isBetter(track, best) ? track : best));
}

// `readings` are those of one window in time order, up to the newest one. Gives the
// first reading after the last reset inside the window, or null when there was none.
export function startAfterReset(readings: readonly LimitReading[], windowMs: number): LimitReading | null {
  const newest = readings.at(-1);
  const track = bestTrack(readings, windowMs);
  if (newest === undefined || track === null || track.start === null || track.before === null) return null;
  const { start, before } = track;
  return newest.at - start.at < MIN_SPAN_FRACTION * windowMs ? start : firstAfterPeak(readings, start, before.levelAt);
}

// The readings of one window in time order, in one part for each reset. The old readings
// are left out, so the percent does not fall inside a part by more than noise.
export function splitAtResets(readings: readonly LimitReading[], windowMs: number): readonly (readonly LimitReading[])[] {
  const newestFirst: (readonly LimitReading[])[] = [];
  for (let track = bestTrack(readings, windowMs); track !== null; track = track.before) newestFirst.push(readingsOf(track));
  return newestFirst.reverse();
}

function canClimb(from: LimitReading, to: LimitReading, windowMs: number): boolean {
  const points = to.usedPercent - from.usedPercent;
  return points <= DROP_NOISE_POINTS || to.at - from.at >= (points / 100) * FULL_CLIMB_FRACTION * windowMs;
}

// The use counts from 0 after a reset. So a first lower percent that is too high for the
// time since the peak is an old one. The next small rise proves the reset: idle sessions
// repeat their percents at once or with wide steps.
function isResetProved(peak: LimitReading, since: readonly LimitReading[], windowMs: number): boolean {
  let previous: LimitReading = { at: peak.at, usedPercent: 0 };
  for (const [index, reading] of since.entries()) {
    if (!canClimb(previous, reading, windowMs)) return false;
    const rise = reading.usedPercent - previous.usedPercent;
    if (index > 0 && rise > 0 && rise <= DROP_NOISE_POINTS && reading.at - previous.at >= MIN_RISE_MS) return true;
    previous = reading;
  }
  return false;
}

// The first reading at the last percent since the use was as high as `next`. Idle
// sessions can repeat their percents in turns without end, and that must not hide real use.
function firstAtLevel(readings: readonly LimitReading[], last: LimitReading, next: LimitReading): LimitReading {
  const afterHigh = readings.findLastIndex(({ usedPercent }) => !isDrop(next.usedPercent, usedPercent)) + 1;
  return readings.slice(afterHigh).find(({ usedPercent }) => usedPercent === last.usedPercent) ?? last;
}

// True when `next` repeats a percent from before a reset. `readings` are the saved ones
// of the window in time order.
export function isOldReading(readings: readonly LimitReading[], next: LimitReading, windowMs: number): boolean {
  const last = readings.at(-1);
  if (last === undefined || canClimb(firstAtLevel(readings, last, next), next, windowMs)) return false;
  // The use was never this high, so it is not a repeat.
  if (readings.every(({ usedPercent }) => usedPercent < next.usedPercent)) return false;
  // Go back through the drops up to a proved reset. A drop without a proof can come from an
  // idle session. Then the use can go on from the peak before it.
  let end = readings.length;
  for (let index = readings.length - 1; index > 0; index -= 1) {
    const peak = readings[index - 1];
    const first = readings[index];
    if (peak === undefined || first === undefined || !isDrop(peak.usedPercent, first.usedPercent)) continue;
    if (isResetProved(peak, readings.slice(index, end), windowMs)) return true;
    if (!isDrop(peak.usedPercent, next.usedPercent) && canClimb(peak, next, windowMs)) return false;
    end = index;
  }
  // With no drop at all, `next` can not be from before one.
  return end < readings.length;
}
