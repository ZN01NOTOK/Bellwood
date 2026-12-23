import { formatTime } from "../../../format.ts";
import { completedDayLabel, localMidnight } from "../../../work-panel-model.ts";

/** `14:32`, whatever the day. */
export const clockOf = (at: number): string => formatTime(at, new Date(at));

/** `Today`, `Yesterday` or `Nov 22`. `today` is any moment of the current day. */
export const dayOf = (at: number, today: number): string => completedDayLabel(localMidnight(at), today);

/** `14:32` for today and the day for anything earlier. */
export const timeOrDay = (at: number, today: number): string => (localMidnight(at) === localMidnight(today) ? clockOf(at) : dayOf(at, today));

/** `Today 14:32`. */
export const dayAndTime = (at: number, today: number): string => `${dayOf(at, today)} ${clockOf(at)}`;
