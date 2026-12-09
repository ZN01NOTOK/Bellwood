import { askOf, type Message } from "./domain.ts";
import { sentFilesOf } from "./sent-files.ts";

// Keep \t (0x09) and \n (0x0A); strip NUL and other invisible C0 control characters.
const INVISIBLE_C0_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f]/g;

export function sanitizeAgentText(text: string): string {
  return text.replace(INVISIBLE_C0_CONTROL_RE, "");
}

export function normalizeAgentText(text: string): string | null {
  const clean = sanitizeAgentText(text);
  return clean.trim() === "" ? null : clean;
}

export function isBlankAgentTextMessage(message: Message): boolean {
  return (
    message.sender === "agent" &&
    message.kind === "text" &&
    normalizeAgentText(message.text) === null &&
    askOf(message) === null &&
    sentFilesOf(message).length === 0
  );
}
