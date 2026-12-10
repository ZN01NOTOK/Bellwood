import type { MessageId } from "../../shared/domain.ts";
import { localDayFromMs } from "../../shared/memory.ts";

export interface RecentMessage {
  id: MessageId;
  sender: "user" | "agent";
  text: string;
  generation: number;
  createdAt?: number;
}

export const OMITTED_MARK = "（前面略）";

export const generationMark = (generation: number) => `（这之前是第 ${generation} 个会话）`;

export function pickRecent(rows: Iterable<RecentMessage>, cut: MessageId, limit: number): { picked: RecentMessage[]; postCutChars: number } {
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
    picked.push({ ...row, text: `${OMITTED_MARK}${row.text.slice(row.text.length - left)}` });
    break;
  }
  return { picked: picked.reverse(), postCutChars };
}

export function recentEntriesNewestFirst(picked: readonly RecentMessage[]): string[] {
  const parts: string[] = [];
  picked.forEach((row, i) => {
    const prev = picked[i - 1];
    if (prev !== undefined && prev.generation !== row.generation) parts.push(generationMark(prev.generation));
    parts.push(`${row.sender === "user" ? "用户" : "你"}：${row.text}`);
  });
  return parts.reverse();
}

function truncateHeadChars(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (maxChars <= 0) return { text: "", truncated: text.length > 0 };
  if (text.length <= maxChars) return { text, truncated: false };
  const chars = [...text];
  if (chars.length <= maxChars) return { text, truncated: false };
  return { text: chars.slice(0, maxChars).join(""), truncated: true };
}

export function pickUserWordsEntriesNewestFirst(
  rows: Iterable<RecentMessage>,
  limitChars: number,
  entryMaxChars: number,
): string[] {
  if (limitChars <= 0) return [];
  const entries: string[] = [];
  let used = 0;
  for (const row of rows) {
    if (row.sender !== "user") continue;
    const trimmed = row.text.trim();
    if (trimmed === "") continue;
    const head = truncateHeadChars(trimmed, entryMaxChars);
    const body = head.truncated ? `${head.text}…（单条已截断，原消息 #${row.id}）` : head.text;
    const prefix = row.createdAt === undefined ? `[#${row.id}] ` : `[${localDayFromMs(row.createdAt)} #${row.id}] `;
    const entry = `${prefix}${body}`;
    if (used + entry.length <= limitChars) {
      entries.push(entry);
      used += entry.length;
      if (used >= limitChars) break;
      continue;
    }
    if (entries.length === 0) {
      const clipped = truncateHeadChars(entry, limitChars);
      if (clipped.text !== "") entries.push(clipped.text);
    }
    break;
  }
  return entries;
}
