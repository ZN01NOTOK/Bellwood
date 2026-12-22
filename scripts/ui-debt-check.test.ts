import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { LEGACY_UI_PARTS, UI_PART_EXPORTS, UI_PARTS, UI_PARTS_TO_BUILD } from "../src/shared/ui-target.ts";
import { legacyFindings } from "../test/ui-legacy-guard.ts";
import { compareDebt, exportCommit, type DebtSnapshot } from "./ui-debt-check.ts";

const OLD = 'export const Old = () => <p className="bg-red-500" role="note">a</p>;';
const BUTTON = 'export const Button = (props) => <button className="rounded" {...props} />;';
const files = (extra: Record<string, string> = {}) =>
  new Map(Object.entries({
    "src/web/App.tsx": 'import { Sidebar } from "./components/Sidebar.tsx"; import { Old } from "./old.tsx"; export const App = () => [Sidebar, Old];',
    "src/web/components/Sidebar.tsx": 'export const Sidebar = () => <nav className="bg-side">a</nav>;',
    "src/web/old.tsx": OLD,
    [UI_PARTS.button]: BUTTON,
    ...extra,
  }));

const snapshot = (extra: Record<string, string> = {}, changes: Partial<DebtSnapshot> = {}): DebtSnapshot => ({
  files: files(extra),
  owners: UI_PART_EXPORTS,
  parts: UI_PARTS,
  toBuild: UI_PARTS_TO_BUILD,
  legacyParts: LEGACY_UI_PARTS,
  baselines: { "own parts": { "src/web/old.tsx#tsx-own-button": 1 } },
  scan: (sources, owners) => legacyFindings(sources, owners),
  ...changes,
});
const base = snapshot();
const button = (owner: (typeof UI_PART_EXPORTS)["button"]) => ({ ...UI_PART_EXPORTS, button: owner });

describe("what may change in the old UI", () => {
  it("allows no change, rewording in place, removal and new data logic", () => {
    expect(compareDebt(base, snapshot())).toEqual([]);
    expect(compareDebt(base, snapshot({ "src/web/old.tsx": OLD.replace("red", "blue") }))).toEqual([]);
    expect(compareDebt(base, snapshot({ "src/web/old.tsx": "export const Old = () => <p>a</p>;" }))).toEqual([]);
    expect(compareDebt(base, snapshot({ "src/web/rows.ts": "export const useRows = () => [1];" }))).toEqual([]);
    expect(compareDebt(base, snapshot({ "src/web/next/chat/View.tsx": "export const View = () => <p>a</p>;" }))).toEqual([]);
  });

  it.each<[string, Record<string, string>, string]>([
    ["more of one kind", { "src/web/old.tsx": OLD.replace("</p>", '<i className="bg-red-500" /></p>') }, "src/web/old.tsx appearance: 2, was 1"],
    ["one kind for another", { "src/web/old.tsx": OLD.replace('role="note"', "style={{}}") }, "src/web/old.tsx style: 1, was 0"],
    ["a new old-style file", { "src/web/extra.tsx": "export const Extra = () => <p>a</p>;" }, "src/web/extra.tsx renders: 1, was 0"],
    ["a move to another file", { "src/web/old.tsx": 'export { Old } from "./moved.tsx";', "src/web/moved.tsx": OLD }, "src/web/moved.tsx appearance: 1, was 0"],
    ["an old desktop file that mobile starts to use", { "src/web/mobile/Page.ts": 'export { Sidebar } from "../components/Sidebar.tsx";' }, "src/web/components/Sidebar.tsx appearance on mobile: 1, was 0"],
    ["a view that goes back to old code", { "src/web/components/View.tsx": "export const View = () => <p>a</p>;" }, "src/web/components/View.tsx renders: 1, was 0"],
  ])("stops %s", (_name, extra, problem) => {
    expect(compareDebt(base, snapshot(extra))).toContainEqual(expect.stringContaining(problem));
  });

  it("still counts with the scanner of the base when the change blinds its own", () => {
    const extra = { "src/web/extra.tsx": "export const Extra = () => <p>a</p>;" };
    expect(compareDebt(base, snapshot(extra, { scan: () => [] }))).toEqual([expect.stringContaining("src/web/extra.tsx renders: 1, was 0")]);
  });

  it("lets a stricter scanner find more in both commits, and counts what it finds only in the change", () => {
    const blind = snapshot({}, { scan: () => [] });
    expect(compareDebt(blind, snapshot())).toEqual([]);
    expect(compareDebt(blind, snapshot({ "src/web/extra.tsx": "export const Extra = () => <p>a</p>;" }))).toEqual([expect.stringContaining("src/web/extra.tsx renders: 1, was 0")]);
  });

  it("stops a higher count in the hand-kept lists, or a new row", () => {
    const own = (counts: Record<string, number>) => compareDebt(base, snapshot({}, { baselines: { "own parts": counts } }));
    expect(own({ "src/web/old.tsx#tsx-own-button": 2 })).toEqual(["own parts src/web/old.tsx#tsx-own-button: 2, was 1."]);
    expect(own({ "src/web/new.tsx#tsx-own-svg": 1 })).toEqual(["own parts src/web/new.tsx#tsx-own-svg: 1, was 0."]);
    expect(own({})).toEqual([]);
  });
});

describe("what may change in the part registry", () => {
  const target = "export const TargetButton = (props) => <button className={props.look} {...props} />;";

  it("lets a pending part arrive in its reserved file, beside its old sibling or in a new file", () => {
    const beside = snapshot({ [UI_PARTS.button]: `${BUTTON}\n${target}` }, { owners: button({ legacy: ["Button", "buttonVariants"], target: ["TargetButton"], pending: ["TargetIconButton"] }) });
    expect(compareDebt(base, beside)).toEqual([]);
    const { loader, ...toBuild } = UI_PARTS_TO_BUILD;
    const arrived = snapshot({ [loader]: 'export const Loader = () => <svg style={{}} />;' }, { parts: { ...UI_PARTS, loader }, toBuild, owners: { ...UI_PART_EXPORTS, loader: { target: ["Loader"] } } });
    expect(compareDebt(base, { ...arrived, scan: () => [] })).toEqual([]);
  });

  it.each<[string, (typeof UI_PART_EXPORTS)["button"], string, string]>([
    ["an old part called target", { target: ["Button"], legacy: ["buttonVariants"], pending: ["TargetButton", "TargetIconButton"] }, BUTTON, "Button: old code cannot become target"],
    ["an old part called shared", { shared: ["Button"], legacy: ["buttonVariants"], pending: ["TargetButton", "TargetIconButton"] }, BUTTON, "Button: old code cannot become shared"],
    ["an old part under a target name", { target: ["TargetButton"], legacy: ["buttonVariants"], pending: ["TargetIconButton"] }, BUTTON.replace("Button", "TargetButton"), "TargetButton: old code cannot become target by renaming Button"],
    ["a new old part", { legacy: ["Button", "buttonVariants", "Another"], pending: ["TargetButton", "TargetIconButton"] }, BUTTON, "Another: new cannot become legacy"],
    ["a reserved name called old", { legacy: ["Button", "buttonVariants", "TargetButton"], pending: ["TargetIconButton"] }, BUTTON, "TargetButton: pending cannot become legacy"],
    ["old code from another file called target", { target: ["Old"], legacy: ["Button", "buttonVariants"], pending: ["TargetButton", "TargetIconButton"] }, BUTTON, "Old: old code cannot become target"],
  ])("stops %s", (_name, owner, source, problem) => {
    expect(compareDebt(base, snapshot({ [UI_PARTS.button]: source }, { owners: button(owner) }))).toContainEqual(expect.stringContaining(problem));
  });

  it("stops a target name from going back", () => {
    const before = snapshot({}, { owners: button({ target: ["TargetButton"], shared: ["Slot"] }) });
    const after = snapshot({}, { owners: button({ pending: ["TargetButton", "Slot"] }) });
    expect(compareDebt(before, after)).toEqual(expect.arrayContaining(["TargetButton: target cannot go back to pending.", "Slot: shared cannot go back to pending."]));
  });

  it("stops old files from joining the registry", () => {
    expect(compareDebt(base, snapshot({}, { parts: { ...UI_PARTS, old: "src/web/old.tsx" } }))).toEqual(["src/web/old.tsx: an existing file cannot become a part."]);
    expect(compareDebt(base, snapshot({}, { parts: { ...UI_PARTS, button: "src/web/ui/other.tsx" } }))).toEqual([`button: moved from ${UI_PARTS.button} to src/web/ui/other.tsx.`]);
    expect(compareDebt(base, snapshot({}, { legacyParts: { ...LEGACY_UI_PARTS, old: "src/web/old.tsx" } }))).toEqual(["src/web/old.tsx: new legacy part."]);
  });
});

describe("the command", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });

  it("fails when the base is missing instead of passing without a comparison", () => {
    for (const args of [["--base", "no-such-commit"], []]) {
      const result = spawnSync(process.execPath, ["scripts/ui-debt-check.ts", ...args], { encoding: "utf8" });
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.stderr).toMatch(/nothing was compared|Usage/);
    }
  });

  it("reads the files of the base commit, not the ones on disk", () => {
    const repo = mkdtempSync(join(tmpdir(), "ui-debt-test-"));
    let dir: string | undefined;
    try {
      for (const path of ["src/web/a.ts", "src/shared/a.ts", "test/a.ts", "vite.config.ts", "package.json"]) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), "before");
      }
      git(repo, "init", "-q");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "base");
      writeFileSync(join(repo, "src/web/a.ts"), "after");
      dir = exportCommit(repo, "HEAD", resolve("node_modules"));
      expect(readFileSync(join(dir, "tree/src/web/a.ts"), "utf8")).toBe("before");
      expect(existsSync(join(dir, "tree/node_modules/oxc-parser"))).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });
});
