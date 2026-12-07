import { dirname, join, resolve } from "node:path";

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "..");

export function slugifyMarkdownHeading(heading: string): string {
  return heading
    .toLowerCase()
    .trim()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

export function extractHeadingAnchors(markdown: string): Set<string> {
  const counts = new Map<string, number>();
  const anchors = new Set<string>();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#{1,6}\s+(.+)$/.exec(line);
    if (!match) continue;
    const base = slugifyMarkdownHeading(match[1]!);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return anchors;
}

function stripFencedCodeBlocks(markdown: string): string {
  const out: string[] = [];
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join("\n");
}

export function extractLocalDocTargets(markdown: string): string[] {
  const stripped = stripFencedCodeBlocks(markdown);
  const targets: string[] = [];
  for (const match of stripped.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const raw = match[1]!.trim();
    if (raw !== "" && !/^(?:https?:|mailto:)/i.test(raw)) targets.push(raw);
  }
  for (const match of stripped.matchAll(/(?:src|srcset)="([^"]+)"/g)) {
    const raw = match[1]!.trim();
    if (raw !== "" && !/^(?:https?:|data:)/i.test(raw)) targets.push(raw);
  }
  return targets;
}

export function validateUserDocLinks(input: {
  relPath: string;
  markdown: string;
  exists: (absPath: string) => boolean;
  readText: (absPath: string) => string;
  repoRoot?: string;
}): string[] {
  const root = input.repoRoot ?? DEFAULT_REPO_ROOT;
  const problems: string[] = [];
  const ownAnchors = extractHeadingAnchors(input.markdown);
  const baseDir = dirname(join(root, input.relPath));

  for (const target of extractLocalDocTargets(input.markdown)) {
    if (target.startsWith("#")) {
      const anchor = target.slice(1);
      if (!ownAnchors.has(anchor)) {
        problems.push(`${input.relPath}: broken anchor ${target}`);
      }
      continue;
    }
    const [pathPart = "", anchor] = target.split("#");
    const absTarget = resolve(baseDir, pathPart);
    if (!input.exists(absTarget)) {
      problems.push(`${input.relPath}: missing target ${target}`);
      continue;
    }
    if (anchor && absTarget.endsWith(".md")) {
      const targetAnchors = extractHeadingAnchors(input.readText(absTarget));
      if (!targetAnchors.has(anchor)) {
        problems.push(`${input.relPath}: broken cross-file anchor ${target}`);
      }
    }
  }
  return problems;
}
