// 状态图标守卫：状态图形只能来自 src/web/ui/status-glyphs.tsx 这一个来源，界面代码不得回潮 lucide 状态图标、本地 SVG 或底色填充。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = resolve(".");
const WEB_DIR = resolve("src/web");
const GLYPH_SOURCE = "src/web/ui/status-glyphs.tsx";
const ICON_LIBRARY = "src/web/ui/icons.ts";
const STATUS_ICON_NAMES = ["Loader2", "LoaderCircle", "CircleCheck", "Clock", "Clock3", "Circle", "MessageCircleMore"] as const;
const STATUS_SURFACES = [
  "src/web/components/WorkStatusIcon.tsx",
  "src/web/components/GraphStepRow.tsx",
  "src/web/components/WorkerDetail.tsx",
  "src/web/components/WorkOverviewRows.tsx",
  "src/web/components/Sidebar.tsx",
  "src/web/components/ProjectList.tsx",
];
// Clock stays lucide only where it is not a Worker status; the reason is what keeps each use out of the status set.
const NON_STATUS_NAME_USES = [
  { file: "src/web/components/AppApprovalCard.tsx", name: "Clock", reason: "approval countdown text" },
  { file: "src/web/components/DesktopWork.tsx", name: "Clock", reason: "group activity header button" },
  { file: "src/web/components/Messages.tsx", name: "Clock", reason: "trigger event timeline clock" },
] as const;

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

function repoPath(file: string): string {
  return relative(REPO, file).split(sep).join("/");
}

function codeOf(file: string): string {
  const text = readFileSync(resolve(REPO, file), "utf8");
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

const sources = walk(WEB_DIR).map(repoPath).sort();
const codes = new Map(sources.map((file) => [file, codeOf(file)]));
const importsStatusGlyphs = (file: string): boolean => /from\s+["'][^"']*(WorkStatusIcon|status-glyphs)\.tsx?["']/.test(codes.get(file) ?? "");
const statusFiles = sources.filter((file) => file !== GLYPH_SOURCE && (STATUS_SURFACES.includes(file) || importsStatusGlyphs(file)));
const nameUseAllowed = (file: string, name: string): boolean => NON_STATUS_NAME_USES.some((use) => use.file === file && use.name === name);

describe("status icon single source", () => {
  it("never imports or uses lucide status names outside the glyph source and allowlisted non-status uses", () => {
    const violations: string[] = [];
    for (const file of sources) {
      if (file === GLYPH_SOURCE || file === ICON_LIBRARY) continue;
      for (const name of STATUS_ICON_NAMES) {
        if (new RegExp(`\\b${name}\\b`).test(codes.get(file)!) && !nameUseAllowed(file, name)) violations.push(`${file}: ${name}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps lucide-react behind the icon library and the icon library free of status glyph exports", () => {
    const lucideImporters = sources.filter((file) => /from\s+["']lucide-react["']/.test(codes.get(file)!));
    expect(lucideImporters).toEqual([ICON_LIBRARY]);
    const icons = codes.get(ICON_LIBRARY)!;
    const exported = STATUS_ICON_NAMES.filter((name) => new RegExp(`export const ${name}\\b`).test(icons) && name !== "Clock");
    expect(exported).toEqual([]);
  });

  it("draws no status geometry, dash patterns or inline fills in status surfaces", () => {
    const geometry = /<svg\b|<circle\b|<path\b|createElement\(\s*["'](?:svg|circle|path)["']|strokeDasharray|\sfill=(?!"none")/;
    const violations = statusFiles.filter((file) => geometry.test(codes.get(file)!));
    expect(violations).toEqual([]);
  });

  it("never fills a status with a background token outside the glyph source", () => {
    const background = /fill=\{?\s*["'`]var\(--graph-[a-z]+-bg\)|fill:\s*["'`]var\(--graph-[a-z]+-bg\)/;
    const violations = sources.filter((file) => file !== GLYPH_SOURCE && background.test(codes.get(file)!));
    expect(violations).toEqual([]);
  });
});
