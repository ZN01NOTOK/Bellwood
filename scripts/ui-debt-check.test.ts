import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
    "src/web/App.tsx": 'import "./mobile/Page.ts"; import { Old } from "./old.tsx"; export const App = () => Old; export const open = () => import("./next/index.tsx");',
    "src/web/next/index.tsx": 'export { Sidebar } from "../components/Sidebar.tsx";',
    "src/web/components/Sidebar.tsx": 'export const Sidebar = () => <nav className="bg-side">a</nav>;',
    "src/web/old.tsx": OLD,
    [UI_PARTS.button]: BUTTON,
    ...extra,
  }));

// The registry as it stood when the target buttons were only reserved.
const OWNERS: typeof UI_PART_EXPORTS = { ...UI_PART_EXPORTS, button: { legacy: ["Button", "buttonVariants"], pending: ["TargetButton", "TargetIconButton"] } };

const snapshot = (extra: Record<string, string> = {}, changes: Partial<DebtSnapshot> = {}): DebtSnapshot => ({
  root: JSON.stringify(extra),
  files: files(extra),
  read: (root) => files(JSON.parse(root) as Record<string, string>),
  owners: OWNERS,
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

  it("still finds files with the reader of the base when the change reads less", () => {
    const extra = { "src/web/extra/Row.tsx": "export const Row = () => <button>a</button>;" };
    const read = (root: string) => new Map([...files(JSON.parse(root) as Record<string, string>)].filter(([file]) => !file.includes("/extra/")));
    const head = snapshot(extra, { read, files: read(JSON.stringify(extra)) });
    expect(compareDebt(base, head)).toEqual([expect.stringContaining("src/web/extra/Row.tsx renders: 1, was 0")]);
    expect(compareDebt(snapshot(extra), snapshot({}, { read }))).toEqual([]);
  });

  it("sees a relabelled part in a file that the change no longer reads", () => {
    const owner = { target: ["TargetButton"], legacy: ["buttonVariants"], pending: ["TargetIconButton"] };
    const after = snapshot({ [UI_PARTS.button]: BUTTON.replace("Button", "TargetButton") }, { owners: button(owner), files: new Map(), read: () => new Map() });
    expect(compareDebt(base, after)).toContain("TargetButton: old code cannot become target by renaming Button.");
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
    const { loader, ...parts } = UI_PARTS;
    const empty = snapshot({}, { parts, toBuild: { ...UI_PARTS_TO_BUILD, loader }, owners: { ...OWNERS, loader: { pending: ["Loader"] } } });
    const arrived = snapshot({ [loader]: 'export const Loader = () => <svg style={{}} />;' });
    expect(compareDebt(empty, { ...arrived, scan: () => [] })).toEqual([]);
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

  const GUARDS = ["scripts/ui-debt-check.ts", "test/ui-graph.ts", "test/ui-legacy-guard.ts", "test/ui-hig-guard.ts", "test/ast-guard.ts", "test/css-guard.ts", "src/shared/ui-target.ts", "src/shared/ui-tokens.ts"];
  const ROW = { "src/web/extra/Row.tsx": "export const Row = () => <button>a</button>;" };
  // The scanner of a base from before test/ui-graph.ts.
  const EARLIER = {
    "test/ui-graph.ts": null,
    "test/ui-legacy-guard.ts": 'export const legacyFindings = (sources: Iterable<[string, string]>) => [...sources].flatMap(([file, source]) => [...source.matchAll(/<button/g)].map(() => ({ file, line: 1, check: "legacy-unknown:button", detail: "" })));',
  };
  const blindReader = { "test/ui-graph.ts": readFileSync("test/ui-graph.ts", "utf8").replace("      if (entry.isDirectory()) {\n", '      if (entry.name === "extra") continue;\n$&') };
  type Tree = Record<string, string | null>;

  async function run(before: Tree, after: Tree): Promise<{ code: number; output: string }> {
    const repo = mkdtempSync(join(tmpdir(), "ui-debt-run-"));
    const write = (tree: Tree) => {
      for (const [path, source] of Object.entries(tree)) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        if (source === null) rmSync(join(repo, path), { force: true });
        else writeFileSync(join(repo, path), source);
      }
    };
    try {
      const guards = Object.fromEntries(GUARDS.map((path) => [path, readFileSync(path, "utf8")]));
      write({ ...Object.fromEntries(files()), ...guards, "vite.config.ts": "", "package.json": '{ "type": "module" }', ...before });
      git(repo, "init", "-q");
      git(repo, "add", ".");
      git(repo, "commit", "-q", "-m", "base");
      write({ ...Object.fromEntries(Object.keys(before).map((path) => [path, guards[path] ?? null])), ...after });
      symlinkSync(resolve("node_modules"), join(repo, "node_modules"), "dir");
      return await new Promise((done) => {
        execFile(process.execPath, ["scripts/ui-debt-check.ts", "--base", "HEAD"], { cwd: repo, encoding: "utf8" }, (error, stdout, stderr) => done({ code: error ? Number(error.code) : 0, output: stdout + stderr }));
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  it.each<[string, Tree, Tree, number, string]>([
    ["passes when nothing changes", {}, {}, 0, "did not grow"],
    ["passes when old code goes away", ROW, {}, 0, "did not grow"],
    ["fails on a new old file", {}, ROW, 1, "src/web/extra/Row.tsx renders: 1, was 0"],
    ["fails on a new old file that the change hides from its own reader", {}, { ...ROW, ...blindReader }, 1, "src/web/extra/Row.tsx renders: 1, was 0"],
    ["fails when the change removes its reader", {}, { "test/ui-graph.ts": "export {};" }, 1, "SyntaxError"],
    ["fails when the change deletes its reader", {}, { "test/ui-graph.ts": null }, 1, "ERR_MODULE_NOT_FOUND"],
    ["passes on a base from before the shared reader", EARLIER, {}, 0, "did not grow"],
    ["passes when old code goes away since such a base", { ...EARLIER, ...ROW }, {}, 0, "did not grow"],
    ["fails on hidden growth since such a base", EARLIER, { ...ROW, ...blindReader }, 1, "src/web/extra/Row.tsx button: 1, was 0"],
  ])("%s", async (_name, before, after, code, output) => {
    expect(blindReader["test/ui-graph.ts"]).toContain('"extra"');
    const result = await run(before, after);
    expect(result.output).toContain(output);
    expect(result.code).toBe(code);
  });
});
