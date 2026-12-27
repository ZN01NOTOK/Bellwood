import type { HistoryEntry } from "./handover-budget.ts";
import type { MessageId } from "../../shared/domain.ts";
import { localDayFromMs } from "../../shared/memory.ts";
import { HUB_COMMAND } from "../../shared/names.ts";

export interface RecentMessage {
  id: MessageId;
  sender: "user" | "agent";
  text: string;
  generation: number;
  createdAt?: number;
}

export const generationMark = (generation: number) => `（这之前是第 ${generation} 个会话）`;

export function pickRecent(rows: Iterable<RecentMessage>, cut: MessageId, limit: number): { picked: RecentMessage[]; postCutChars: number; omittedId?: MessageId } {
  const picked: RecentMessage[] = [];
  let postCutChars = 0;
  let used = 0;
  for (const row of rows) {
    if (row.id > cut) {
      picked.push(row);
      postCutChars += row.text.length;
      continue;
    }
    const left = limit - used;
    if (left <= 0) break;
    if (row.text.length <= left) {
      picked.push(row);
      used += row.text.length;
      if (used >= limit) break;
      continue;
    }
    return { picked: picked.reverse(), postCutChars, omittedId: row.id };
  }
  return { picked: picked.reverse(), postCutChars };
}

export function recentEntriesNewestFirst(picked: readonly RecentMessage[]): HistoryEntry[] {
  const parts: HistoryEntry[] = [];
  picked.forEach((row, i) => {
    const prev = picked[i - 1];
    if (prev !== undefined && prev.generation !== row.generation) parts.push(generationMark(prev.generation));
    parts.push({ messageId: row.id, sender: row.sender, text: `${row.sender === "user" ? "用户" : "你"}：${row.text}` });
  });
  return parts.reverse();
}

export function pickUserWordsEntriesNewestFirst(
  rows: Iterable<RecentMessage>,
  limitChars: number,
  entryMaxChars: number,
): string[] {
  const entries: string[] = [];
  let used = 0;
  for (const row of rows) {
    if (row.sender !== "user") continue;
    const trimmed = row.text.trim();
    if (trimmed === "") continue;
    const body = trimmed.length > entryMaxChars && [...trimmed].length > entryMaxChars
      ? `（长消息已省略，回查用 \`${HUB_COMMAND} search --at ${row.id}\`）`
      : trimmed;
    const prefix = row.createdAt === undefined ? `[#${row.id}] ` : `[${localDayFromMs(row.createdAt)} #${row.id}] `;
    const entry = `${prefix}${body}`;
    if (used + entry.length > limitChars) break;
    entries.push(entry);
    used += entry.length;
    if (used >= limitChars) break;
  }
  return entries;
}
