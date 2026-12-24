import { REPLY_PLAY } from "../limits.ts";

export interface PaceInput {
  /** All lengths are in em, so a full Chinese character counts one and a Latin letter about half. */
  readonly speed: number;
  readonly dtS: number;
  /** What is ready to show in this text. */
  readonly ready: number;
  /** What waits in the texts after this one. */
  readonly queued: number;
  readonly whole: boolean;
  /** The highest speed since the text was whole. */
  readonly peak: number;
  readonly hurried: boolean;
}

const towards = (from: number, goal: number, dtS: number, easeS: number) => from + (goal - from) * (1 - Math.exp(-dtS / easeS));

/** The speed of the next moment. It drifts, so that text which arrives in lumps still appears evenly. */
export function nextSpeed({ speed, dtS, ready, queued, whole, peak, hurried }: PaceInput): number {
  const { lagS, comfort, catchUp, floor, easeS, landS, landMin, hurryS, hurryEaseS } = REPLY_PLAY;
  if (hurried) return towards(speed, ready / hurryS + comfort, dtS, hurryEaseS);
  const wanted = (ready + queued) / lagS;
  let goal = wanted <= comfort ? wanted : comfort + (wanted - comfort) * catchUp;
  if (whole) goal = Math.max(goal, Math.min(comfort, Math.max(floor, peak)));
  const next = towards(speed, goal, dtS, easeS);
  return whole && queued === 0 ? Math.min(next, ready / landS + landMin) : next;
}
