import { HANDOVER_SETTING } from "../shared/limits.ts";

export function parseThreshold(input: string): number | null {
  const text = input.trim();
  if (!/^(?:\d{3}k?|\d{3},?\d{3})$/i.test(text)) return null;
  const tokens = text.length <= 4 ? Number(text.slice(0, 3)) * 1000 : Number(text.replace(",", ""));
  return tokens >= HANDOVER_SETTING.min && tokens <= HANDOVER_SETTING.max ? tokens : null;
}

export function formatThreshold(tokens: number) {
  return tokens % 1000 === 0 ? `${tokens / 1000}k` : tokens.toLocaleString("en-US");
}

export function handoverFact(setting?: number, point?: number | null) {
  if (setting === undefined || point === undefined) return [];
  const value = point === null ? "Known after next reply" : point === setting ? formatThreshold(point)
    : `${formatThreshold(point)}, ${formatThreshold(setting)} not used`;
  return [{ label: "Hand off at", value }];
}
