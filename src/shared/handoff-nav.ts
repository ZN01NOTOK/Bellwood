import { truncateChars, utf8Bytes } from "./domain.ts";
import {
  HANDOFF_NAV_CMD_MAX_CHARS,
  HANDOFF_NAV_COMMANDS_MAX,
  HANDOFF_NAV_FILES_MAX,
  HANDOFF_NAV_MAX_BYTES,
  HANDOFF_NAV_MIN_BYTES,
  HANDOFF_NAV_READS_MAX,
  HANDOFF_NAV_TOTAL_MAX_BYTES,
} from "./limits.ts";

export interface UpstreamGitNavFile {
  readonly file: string;
  readonly added: number | null;
  readonly deleted: number | null;
}

export interface UpstreamGitNav {
  readonly range: string;
  readonly scope: "branch" | "since_last_review";
  readonly baseSha: string;
  readonly headSha: string;
  readonly branchBaseSha?: string;
  readonly files: readonly UpstreamGitNavFile[];
  readonly totalFiles: number;
  readonly totalAdded: number;
  readonly totalDeleted: number;
  readonly uncommittedCount: number;
}

export interface UpstreamToolNavRead {
  readonly path: string;
  readonly count: number;
}

export interface UpstreamToolNavCommand {
  readonly cmd: string;
  readonly status: "done" | "unconfirmed";
  readonly durationSec: number | null;
}

export interface UpstreamToolNav {
  readonly topReads: readonly UpstreamToolNavRead[];
  readonly commands: readonly UpstreamToolNavCommand[];
}

export interface UpstreamNavManifest {
  readonly git: UpstreamGitNav | null;
  readonly tools: UpstreamToolNav | null;
}

export interface UpstreamNavEntry {
  readonly key: string;
  readonly title: string;
  readonly manifest: UpstreamNavManifest;
}

export const HANDOFF_NAV_HEADING = "### 交接导航（自动采集，按需查看细节）";

export function handoffNavPerSourceBudget(sourceCount: number): number {
  if (sourceCount <= 1) return HANDOFF_NAV_MAX_BYTES;
  return Math.min(HANDOFF_NAV_MAX_BYTES, Math.max(HANDOFF_NAV_MIN_BYTES, Math.floor(HANDOFF_NAV_TOTAL_MAX_BYTES / sourceCount)));
}

function shortSha(sha: string): string {
  return sha.trim().slice(0, 8);
}

function inlineCode(text: string): string {
  const cleaned = text.replace(/\s+/gu, " ").trim();
  const safe = cleaned.replaceAll("`", "'");
  return `\`${safe}\``;
}

function formatDurationSec(durationSec: number | null): string | null {
  if (durationSec === null || !Number.isFinite(durationSec) || durationSec < 0) return null;
  if (durationSec >= 10) return `${Math.round(durationSec)}s`;
  return `${Number(durationSec.toFixed(1))}s`;
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8Bytes(text) <= maxBytes) return text;
  const ellipsis = "…";
  const ellipsisBytes = utf8Bytes(ellipsis);
  if (maxBytes <= ellipsisBytes) return "";
  const budget = maxBytes - ellipsisBytes;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const chBytes = utf8Bytes(ch);
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return `${out.trimEnd()}${ellipsis}`;
}

function hasManifestContent(manifest: UpstreamNavManifest): boolean {
  if (manifest.git !== null) return true;
  if (manifest.tools === null) return false;
  return manifest.tools.topReads.length > 0 || manifest.tools.commands.length > 0;
}

function formatGitSummaryLine(git: UpstreamGitNav): string {
  const notes: string[] = [];
  if (git.scope === "since_last_review") {
    const baseNote =
      git.branchBaseSha && shortSha(git.branchBaseSha) !== shortSha(git.baseSha)
        ? `，分支基线 ${inlineCode(shortSha(git.branchBaseSha))}`
        : "";
    notes.push(`自上次审查以来增量${baseNote}`);
  }
  if (git.totalFiles === 0) {
    notes.push("无提交改动");
  } else {
    notes.push(`共 ${git.totalFiles} 个文件，+${git.totalAdded} -${git.totalDeleted}`);
  }
  if (git.uncommittedCount > 0) {
    notes.push(`未提交变更 ${git.uncommittedCount} 处`);
  }
  return `- 变更范围：${inlineCode(git.range)}（${notes.join("；")}）`;
}

function formatGitFileLine(file: UpstreamGitNavFile): string {
  const stat = file.added === null || file.deleted === null ? "(二进制)" : `(+${file.added} -${file.deleted})`;
  return `  - ${inlineCode(file.file)} ${stat}`;
}

function formatTopReadsLine(reads: readonly UpstreamToolNavRead[], limit: number): string | null {
  if (reads.length === 0 || limit <= 0) return null;
  const shown = reads.slice(0, limit);
  const parts = shown.map((item) => `${inlineCode(item.path)} (×${item.count})`);
  const omitted = reads.length - shown.length;
  const suffix = omitted > 0 ? ` 等共 ${reads.length} 个` : "";
  return `- 上游热点读取：${parts.join("、")}${suffix}`;
}

function formatCommandsLine(commands: readonly UpstreamToolNavCommand[], limit: number): string | null {
  if (commands.length === 0 || limit <= 0) return null;
  const shown = commands.slice(0, limit);
  const parts = shown.map((item) => {
    const cmdText = truncateChars(item.cmd.replace(/\s+/gu, " ").trim(), HANDOFF_NAV_CMD_MAX_CHARS);
    const dur = formatDurationSec(item.durationSec);
    const meta = dur === null ? item.status : `${item.status}, ${dur}`;
    return `${inlineCode(cmdText)} (${meta})`;
  });
  const omitted = commands.length - shown.length;
  const suffix = omitted > 0 ? `；另有 ${omitted} 条省略` : "";
  return `- 上游已跑命令：${parts.join("；")}${suffix}`;
}

function renderManifestBlock(
  heading: string,
  manifest: UpstreamNavManifest,
  counts: { files: number; reads: number; commands: number },
): string {
  const lines: string[] = [heading];
  if (manifest.git !== null) {
    lines.push(formatGitSummaryLine(manifest.git));
    const shownFiles = manifest.git.files.slice(0, counts.files);
    for (const file of shownFiles) lines.push(formatGitFileLine(file));
    const omittedFiles = Math.max(0, manifest.git.totalFiles - shownFiles.length);
    if (omittedFiles > 0) lines.push(`  - …另有 ${omittedFiles} 个文件省略`);
  }
  if (manifest.tools !== null) {
    const readsLine = formatTopReadsLine(manifest.tools.topReads, counts.reads);
    if (readsLine !== null) lines.push(readsLine);
    const cmdsLine = formatCommandsLine(manifest.tools.commands, counts.commands);
    if (cmdsLine !== null) lines.push(cmdsLine);
  }
  return lines.join("\n");
}

function fitManifestBlock(heading: string, manifest: UpstreamNavManifest, maxBytes: number): string {
  const counts = {
    files: manifest.git === null ? 0 : Math.min(manifest.git.files.length, HANDOFF_NAV_FILES_MAX),
    reads: manifest.tools === null ? 0 : Math.min(manifest.tools.topReads.length, HANDOFF_NAV_READS_MAX),
    commands: manifest.tools === null ? 0 : Math.min(manifest.tools.commands.length, HANDOFF_NAV_COMMANDS_MAX),
  };

  let rendered = renderManifestBlock(heading, manifest, counts);
  if (utf8Bytes(rendered) <= maxBytes) return rendered;

  const trim = (field: keyof typeof counts, floor: number): void => {
    while (counts[field] > floor && utf8Bytes(rendered) > maxBytes) {
      counts[field] -= 1;
      rendered = renderManifestBlock(heading, manifest, counts);
    }
  };
  trim("files", 10);
  trim("commands", 4);
  trim("reads", 6);
  trim("files", 0);
  trim("reads", 0);
  trim("commands", 0);
  return utf8Bytes(rendered) <= maxBytes ? rendered : truncateUtf8Bytes(rendered, maxBytes);
}

export function formatHandoffNav(manifest: UpstreamNavManifest, maxBytes = HANDOFF_NAV_MAX_BYTES): string | null {
  if (!hasManifestContent(manifest)) return null;
  return fitManifestBlock(HANDOFF_NAV_HEADING, manifest, maxBytes);
}

export function formatHandoffNavEntries(entries: readonly UpstreamNavEntry[]): string | null {
  const active = entries.filter((entry) => hasManifestContent(entry.manifest));
  if (active.length === 0) return null;
  if (active.length === 1) {
    return formatHandoffNav(active[0]!.manifest, HANDOFF_NAV_MAX_BYTES);
  }
  const sourceCount = active.length;
  const perBudget = handoffNavPerSourceBudget(sourceCount);
  const overhead = utf8Bytes(HANDOFF_NAV_HEADING) + sourceCount * 2;
  const totalCap = Math.max(HANDOFF_NAV_TOTAL_MAX_BYTES, overhead + sourceCount * HANDOFF_NAV_MIN_BYTES);
  const entryMaxBytes = Math.min(perBudget, Math.max(HANDOFF_NAV_MIN_BYTES, Math.floor((totalCap - overhead) / sourceCount)));

  const blocks = active.map((entry) => {
    const subHeading = `#### 「${entry.title}」（${entry.key}）`;
    return fitManifestBlock(subHeading, entry.manifest, entryMaxBytes);
  });
  return `${HANDOFF_NAV_HEADING}\n\n${blocks.join("\n\n")}`;
}
