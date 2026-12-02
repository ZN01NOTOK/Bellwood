const MONTHS: Readonly<Record<string, number>> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

export const futureSeconds = (seconds: number, nowMs: number): number | null =>
  Number.isFinite(seconds) && seconds * 1000 > nowMs ? seconds : null;

function wallClockFormatter(timeZone: string | undefined): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
}

function zonedWallTimeToUtc(
  year: number, month: number, day: number, hour: number, minute: number,
  timeZone: string | undefined, nowMs: number,
): number | null {
  const formatter = wallClockFormatter(timeZone);
  const partsOf = (at: number) => Object.fromEntries(formatter.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  const desired = Date.UTC(year, month - 1, day, hour, minute);
  let utc = desired;
  for (let attempt = 0; attempt < 3; attempt++) {
    const parts = partsOf(utc);
    const wall = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!);
    if (wall === desired) return futureSeconds(utc / 1000, nowMs);
    utc += desired - wall;
  }
  return null;
}

function nextClockReset(clock: RegExpExecArray, timeZone: string | undefined, nowMs: number): number | null {
  const hours = Number(clock[1]);
  const minutes = Number(clock[2] ?? 0);
  const meridiem = clock[3]?.toLowerCase();
  if (minutes > 59 || (meridiem ? hours < 1 || hours > 12 : hours > 23)) return null;
  const hour = meridiem ? hours % 12 + (meridiem === "pm" ? 12 : 0) : hours;
  const formatter = wallClockFormatter(timeZone);
  const partsOf = (at: number) => Object.fromEntries(formatter.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  const local = partsOf(nowMs);
  const midnight = Date.UTC(local.year!, local.month! - 1, local.day!);
  for (let day = 0; day <= 1; day++) {
    const desired = midnight + ((day * 24 + hour) * 60 + minutes) * 60_000;
    let utc = desired;
    for (let attempt = 0; attempt < 3; attempt++) {
      const parts = partsOf(utc);
      const wall = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour, parts.minute);
      if (wall === desired) {
        if (utc > nowMs) return utc / 1000;
        break;
      }
      utc += desired - wall;
    }
  }
  return null;
}

function parseCalendarReset(match: RegExpExecArray, fallbackTimeZone: string | undefined, nowMs: number): number | null {
  const month = MONTHS[match[1]!.toLowerCase()];
  if (month === undefined) return null;
  const day = Number(match[2]);
  const year = Number(match[3]);
  const hours = Number(match[4]);
  const minutes = Number(match[5] ?? 0);
  const meridiem = match[6]?.toLowerCase();
  if ((!match[5] && !meridiem) || minutes > 59 || (meridiem ? hours < 1 || hours > 12 : hours > 23)) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  const hour = meridiem ? hours % 12 + (meridiem === "pm" ? 12 : 0) : hours;
  try {
    return zonedWallTimeToUtc(year, month, day, hour, minutes, match[7] ?? fallbackTimeZone, nowMs);
  } catch {
    return null;
  }
}

function parseRelativeReset(reset: string, nowMs: number): number | null {
  const relative = /^in\s+((?:\d+\s*[dhms]\s*)+)(?=$|[\s.,;!?)\]])/i.exec(reset);
  if (!relative) return null;
  let totalSeconds = 0;
  for (const part of relative[1]!.matchAll(/(\d+)\s*([dhms])/gi)) {
    const amount = Number(part[1]);
    const unit = part[2]!.toLowerCase();
    totalSeconds += amount * (unit === "d" ? 86_400 : unit === "h" ? 3_600 : unit === "m" ? 60 : 1);
  }
  return totalSeconds > 0 ? futureSeconds(nowMs / 1000 + totalSeconds, nowMs) : null;
}

function parseResetTail(tail: string, nowMs: number, fallbackTimeZone?: string): number | null {
  const reset = tail.replace(/^["']/, "").replace(/^at\s+/i, "");
  const relative = parseRelativeReset(reset, nowMs);
  if (relative !== null) return relative;
  const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)/i.exec(reset)?.[0];
  if (iso) return futureSeconds(Date.parse(iso) / 1000, nowMs);
  const epoch = /^(\d{13}|\d{10})(?!\d)/.exec(reset)?.[1];
  if (epoch) return futureSeconds(Number(epoch) / (epoch.length === 13 ? 1000 : 1), nowMs);
  const calendar = /^([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\s+(?:at\s+)?(\d{1,2})(?::(\d\d))?\s*(am|pm)?\b\s*(?:\(([^)]+)\))?/i.exec(reset);
  if (calendar) return parseCalendarReset(calendar, fallbackTimeZone, nowMs);
  const clock = /^(\d{1,2})(?::(\d\d))?\s*(am|pm)?\b\s*(?:\(([^)]+)\))?/i.exec(reset);
  if (!clock || (!clock[2] && !clock[3])) return null;
  try {
    return nextClockReset(clock, clock[4] ?? fallbackTimeZone, nowMs);
  } catch {
    return null;
  }
}

export function parseQuotaResetAt(errorMessage: string, nowMs: number, fallbackTimeZone?: string): number | null {
  for (const pattern of [/\breset(?:s?[_ ]?at|s)?["']?\s*[:=]?\s*/i, /\btry again(?:\s+at|\s+after)?\s+/i]) {
    const marker = pattern.exec(errorMessage);
    if (marker === null) continue;
    const parsed = parseResetTail(errorMessage.slice(marker.index + marker[0].length), nowMs, fallbackTimeZone);
    if (parsed !== null) return parsed;
  }
  return null;
}
