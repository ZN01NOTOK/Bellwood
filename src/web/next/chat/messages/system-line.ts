import { systemEventOf, systemNoticeText } from "../../../../shared/index.ts";
import type { Message } from "../../../../shared/index.ts";
import { describeSystemEvent } from "../../../system-events.ts";

export interface SystemLineText {
  readonly text: string;
  /** The whole message, where the line says less than that. */
  readonly title: string | null;
}

/** The words of a line that something other than the reader or the agent put into the conversation. */
export function systemLineOf(message: Message): SystemLineText {
  const event = systemEventOf(message);
  const notice = systemNoticeText(message);
  if (event?.event === "trigger.fire") {
    const match = /^【([^】]*)】([^\n]*)/u.exec(notice);
    const headline = match?.[2]?.trim() ?? "";
    // Runs stored before triggers existed keep their whole title, with the planned time, inside the brackets.
    const text = match === null ? event.name : headline === "" ? match[1]! : `${event.name} ${headline}`;
    return { text, title: null };
  }
  if (event?.event === "pm.wakeup") {
    const text = /^【([^】]*)】/u.exec(notice)?.[1] ?? notice;
    return { text, title: null };
  }
  const { text, rawTitle } = describeSystemEvent(message);
  return { text, title: rawTitle === undefined || rawTitle === text ? null : rawTitle };
}
