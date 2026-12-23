// 状态图标守卫：状态图形只能来自 src/web/ui/status-glyphs.tsx 这一个来源，界面代码不得回潮 lucide 状态图标、本地 SVG 或底色填充。
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = resolve(".");
const WEB_DIR = resolve("src/web");
const GLYPH_SOURCE = "src/web/ui/status-glyphs.tsx";
const ICON_LIBRARY = "src/web/ui/icons.ts";
const ICON_FILES = [ICON_LIBRARY, "src/web/ui/target-icons.ts"];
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
  { file: "src/web/next/chat/messages/Notices.tsx", name: "Clock", reason: "trigger event line" },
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

// A call site that decides whether a status word shows from the shell is the drift this rule blocks;
// the visibility policy lives in useStatusWordShown, which reads the shell itself.
const SHELL_VISIBILITY = /\b\w*(?:Show|show)\w*\s*=\s*[^;\n]*\bmobile\b/;
// Real pre-fix writings from PR #812 history; the detector must keep flagging each of them.
const PRE_FIX_SHELL_WRITINGS = [
  "  const showLabel = !mobile && (textOnly || statusWordShown(display, false));",
  "  const showStatus = statusWordShown(step.status, mobile);",
  "            const showStatus = !mobile && (entry?.ended || statusWordShown(status, false));",
  "  const showStatus = !mobile && statusWordShown(step.status);",
];

describe("status icon single source", () => {
  it("never imports or uses lucide status names outside the glyph source and allowlisted non-status uses", () => {
    const violations: string[] = [];
    for (const file of sources) {
      if (file === GLYPH_SOURCE || ICON_FILES.includes(file)) continue;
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

describe("status word visibility is decided once", () => {
  it("flags the real pre-fix call-site writings that read the shell", () => {
    for (const line of PRE_FIX_SHELL_WRITINGS) expect(SHELL_VISIBILITY.test(line), line).toBe(true);
  });

  it("keeps the shell out of status-word visibility at every status surface", () => {
    const violations = STATUS_SURFACES.filter((file) => SHELL_VISIBILITY.test(codes.get(file)!));
    expect(violations).toEqual([]);
  });
});

// Every file that renders a status glyph must decide its status word through useStatusWordShown,
// or be listed here with the reason its icon cannot show a status without its word.
const GLYPH_RENDER = /<WorkStatusIcon\b|<WorkStatusGlyph\b|\bWORK_STATUS_GLYPHS\b/;
const WORD_POLICY = /\buseStatusWordShown\(/;
const WORD_ALLOWLIST: ReadonlyArray<{ file: string; reason: string }> = [
  { file: "src/web/components/WorkStatusIcon.tsx", reason: "Defines the status icon that surfaces render; each surface's word decision is checked at its own call site." },
  { file: "src/web/components/Sidebar.tsx", reason: "Renders only the running glyph for the Router working indicator; running has no status word on any shell." },
  { file: "src/web/components/ProjectList.tsx", reason: "Renders only the running glyph beside a working project; running has no status word, and flagged cannot reach this row." },
  { file: "src/web/components/WorkOverviewRows.tsx", reason: "The row label span shows the status word for every non-running status on both shells, so flagged shows its word through that label." },
  { file: "src/web/components/WorkRecords.tsx", reason: "RecordRow always prints a status sub line (the active label or outcomeLabel), so flagged shows its label on both shells." },
  { file: "src/web/components/WorkerRolesRow.tsx", reason: "recentWorkerStatusView yields only failed, waiting_pm, running or done, so flagged cannot reach the icon; the stateText beside it always renders." },
  { file: "src/web/components/TurnProgress.tsx", reason: "Checklist items map only to done, running, pending or cancelled (CHECKLIST_WORK_STATUS), so flagged cannot reach the icon." },
  { file: "src/web/components/GraphActions.tsx", reason: "The user-action row always renders a fixed waiting icon; flagged cannot reach it." },
  { file: "src/web/components/GraphDeliveryRow.tsx", reason: "The delivery row always renders a fixed waiting_pm icon; flagged cannot reach it." },
  { file: "src/web/components/GraphSlotQueueRows.tsx", reason: "The slot queue row always renders a fixed pending icon; flagged cannot reach it." },
  { file: "src/web/components/ThreadCard.tsx", reason: "The thread card renders only a fixed done icon; flagged cannot reach it." },
  { file: "src/web/components/UserBlockerCard.tsx", reason: "The blocker card renders only done or waiting icons; flagged cannot reach it." },
];

describe("every status glyph call site decides its word", () => {
  const renderers = sources.filter((file) => file !== GLYPH_SOURCE && GLYPH_RENDER.test(codes.get(file)!));

  it("gives each glyph-rendering file a word policy or a reasoned allowlist entry", () => {
    const listed = new Set(WORD_ALLOWLIST.map((entry) => entry.file));
    const violations = renderers.filter((file) => !WORD_POLICY.test(codes.get(file)!) && !listed.has(file));
    expect(violations).toEqual([]);
  });

  it("keeps every allowlist entry real, reasoned and free of a word policy it does not need", () => {
    for (const entry of WORD_ALLOWLIST) {
      expect(renderers, entry.file).toContain(entry.file);
      expect(entry.reason.trim().length, entry.file).toBeGreaterThanOrEqual(40);
      expect(WORD_POLICY.test(codes.get(entry.file)!), entry.file).toBe(false);
    }
  });
});
