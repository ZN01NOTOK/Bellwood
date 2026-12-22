import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { UI_PART_EXPORTS } from "../src/shared/ui-target.ts";
import { parseUiModule } from "../test/ui-graph.ts";
import type { HigGuardHit } from "../test/ui-hig-guard.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

type Owners = typeof UI_PART_EXPORTS;
type Paths = Readonly<Record<string, string>>;

type Files = ReadonlyMap<string, string>;

/** The old UI at one commit, with the file reader, the scanner and the registry that commit came with. */
export interface DebtSnapshot {
  readonly root: string;
  /** What this commit reads of its own tree. */
  readonly files: Files;
  /** Finds the files of any tree the way this commit does. */
  readonly read: (root: string) => Files;
  readonly owners: Owners;
  readonly parts: Paths;
  readonly toBuild: Paths;
  readonly legacyParts: Paths;
  /** The hand-kept counts, by name. */
  readonly baselines: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly scan: (files: Files, owners: Owners) => HigGuardHit[];
}

function countByKind(hits: readonly HigGuardHit[]): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
  for (const { file, check } of hits) {
    const [scope, kind = "renders"] = check.split(":");
    add(`${file} ${kind}`);
    // Moving an old screen onto mobile keeps it for good, so that count has its own limit.
    if (scope === "legacy-mobile") add(`${file} ${kind} on mobile`);
  }
  return counts;
}

function debtIncreases(base: DebtSnapshot, head: DebtSnapshot): string[] {
  const known = new Set(Object.values(base.parts));
  const newParts = new Set(Object.values(head.parts).filter((file) => !known.has(file)));
  const problems = new Set<string>();
  const count = ({ read, scan }: DebtSnapshot, tree: DebtSnapshot): HigGuardHit[] => scan(new Map([...read(tree.root)].filter(([file]) => /\.tsx?$/.test(file))), tree.owners);
  // Each commit finds and scans the files of both trees by itself, so a change that makes its own reader or scanner see less still meets the ones of the base.
  for (const tools of [head, base]) {
    const before = countByKind(count(tools, base));
    const hits = count(tools, head);
    const after = countByKind(tools === base ? hits.filter(({ file }) => !newParts.has(file)) : hits);
    for (const [key, count] of after) {
      const allowed = before.get(key) ?? 0;
      if (count > allowed) problems.add(`${key}: ${count}, was ${allowed}. Old UI may only shrink, and files or kinds never pay for each other.`);
    }
  }
  return [...problems];
}

const statuses = ["target", "shared", "legacy", "pending"] as const;
type Status = (typeof statuses)[number];

function statusOfNames(owners: Owners): Map<string, Status> {
  return new Map(Object.values(owners).flatMap((owner) => statuses.flatMap((status) => (owner[status] ?? []).map((name): [string, Status] => [name, status]))));
}

/** The text of a declaration without its name, so a renamed copy still matches. */
function bodiesOf(files: Files, file: string | undefined): Map<string, string> {
  const source = file === undefined ? undefined : files.get(file);
  if (source === undefined) return new Map();
  return new Map([...parseUiModule(file!, source).decls].map(([name, { start, end }]) => [name, source.slice(start, end).replace(new RegExp(`\\b${name}\\b`, "g"), "").replace(/\s+/g, " ")]));
}

function relabelledParts(base: DebtSnapshot, head: DebtSnapshot): string[] {
  const before = statusOfNames(base.owners);
  const files = base.read(head.root);
  return Object.entries(head.parts).flatMap(([key, file]) => {
    const names = (head.owners[key as keyof Owners]?.target ?? []).filter((name) => before.get(name) !== "target");
    if (names.length === 0) return [];
    const old = bodiesOf(base.files, base.parts[key]);
    const now = bodiesOf(files, file);
    return names.flatMap((name) => [...old].filter(([, body]) => body === now.get(name)).map(([was]) => `${name}: old code cannot become target by renaming ${was}.`));
  });
}

function registryProblems(base: DebtSnapshot, head: DebtSnapshot): string[] {
  const problems: string[] = [];
  const before = statusOfNames(base.owners);
  const oldNames = new Set([...base.files].filter(([file]) => /\.tsx?$/.test(file)).flatMap(([file, source]) => [...parseUiModule(file, source).exports.keys()]));
  for (const [name, status] of statusOfNames(head.owners)) {
    const was = before.get(name);
    if (was === status) continue;
    if (status === "legacy") problems.push(`${name}: ${was ?? "new"} cannot become legacy.`);
    else if (was === "legacy" || (was === undefined && oldNames.has(name))) problems.push(`${name}: old code cannot become ${status} by changing its label.`);
    else if (was === "target" || (was === "shared" && status === "pending")) problems.push(`${name}: ${was} cannot go back to ${status}.`);
  }
  const reserved = { ...base.toBuild, ...base.parts };
  for (const [key, file] of Object.entries(head.parts)) {
    if (reserved[key] !== undefined && reserved[key] !== file) problems.push(`${key}: moved from ${reserved[key]} to ${file}.`);
    if (base.files.has(file) && base.parts[key] !== file) problems.push(`${file}: an existing file cannot become a part.`);
  }
  for (const [key, file] of Object.entries(head.legacyParts)) if (base.legacyParts[key] !== file) problems.push(`${file}: new legacy part.`);
  for (const [name, counts] of Object.entries(head.baselines)) {
    for (const [key, count] of Object.entries(counts)) {
      const allowed = base.baselines[name]?.[key] ?? 0;
      if (count > allowed) problems.push(`${name} ${key}: ${count}, was ${allowed}.`);
    }
  }
  return problems;
}

/** Says what grew in the old UI between two commits. Nothing here reads the baseline file that a change can edit. */
export const compareDebt = (base: DebtSnapshot, head: DebtSnapshot): string[] => [...debtIncreases(base, head), ...registryProblems(base, head), ...relabelledParts(base, head)];

/** Reads the sources of a base from before test/ui-graph.ts, whose own reader sat inside a test. */
function readEarlierSources(root: string): Files {
  const files = new Map<string, string>();
  for (const dir of ["src/web", "src/shared"]) {
    for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      const path = relative(root, join(entry.parentPath, entry.name)).split(sep).join("/");
      if (entry.isFile() && /\.tsx?$/.test(path) && !/\.test\.tsx?$|\/bench\/|\/(?:test|fake)-[^/]*$|fixture[^/]*$/.test(path)) files.set(path, readFileSync(join(root, path), "utf8"));
    }
  }
  return files.set("vite.config.ts", readFileSync(join(root, "vite.config.ts"), "utf8"));
}

export async function readSnapshot(root: string): Promise<DebtSnapshot> {
  const load = (path: string) => import(pathToFileURL(join(root, path)).href);
  const [target, guard, hig] = await Promise.all([load("src/shared/ui-target.ts"), load("test/ui-legacy-guard.ts"), load("test/ui-hig-guard.ts")]);
  const read: DebtSnapshot["read"] = existsSync(join(root, "test/ui-graph.ts")) ? (await load("test/ui-graph.ts")).readUiFiles : readEarlierSources;
  const required = {
    read,
    scan: guard.legacyFindings,
    owners: target.UI_PART_EXPORTS,
    parts: target.UI_PARTS,
    toBuild: target.UI_PARTS_TO_BUILD,
    legacyParts: target.LEGACY_UI_PARTS,
  };
  for (const [name, value] of Object.entries(required)) if (!value) throw new Error(`${root} has no ${name}`);
  return {
    ...required,
    root,
    files: read(root),
    baselines: { css: hig.TRANSITIONAL_CSS_BASELINE, spacing: hig.TRANSITIONAL_TSX_SPACING_BASELINE, "own parts": hig.OWN_PART_BASELINE },
  };
}

/** Unpacks one commit next to the installed packages, so its own scanner can run. */
export function exportCommit(repo: string, rev: string, packages: string): string {
  const commit = execFileSync("git", ["rev-parse", "--verify", `${rev}^{commit}`], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const dir = mkdtempSync(join(tmpdir(), "ui-debt-"));
  try {
    const tree = join(dir, "tree");
    mkdirSync(tree);
    execFileSync("git", ["archive", "--output", join(dir, "tree.tar"), commit, "--", "src/web", "src/shared", ":(glob)test/*.ts", "vite.config.ts", "package.json"], { cwd: repo });
    execFileSync("tar", ["-xf", join(dir, "tree.tar"), "-C", tree]);
    symlinkSync(packages, join(tree, "node_modules"), "dir");
    return dir;
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.length !== 2 || argv[0] !== "--base") {
    console.error("Usage: node scripts/ui-debt-check.ts --base <commit>");
    return 2;
  }
  let dir: string;
  try {
    dir = exportCommit(REPO_ROOT, argv[1]!, join(REPO_ROOT, "node_modules"));
  } catch (error) {
    console.error(`ui-debt: cannot read the base ${argv[1]}, so nothing was compared: ${String(error)}`);
    return 2;
  }
  try {
    const problems = compareDebt(await readSnapshot(join(dir, "tree")), await readSnapshot(REPO_ROOT));
    for (const problem of problems) console.error(`ui-debt: ${problem}`);
    if (problems.length === 0) console.log(`ui-debt: the old UI did not grow since ${argv[1]}`);
    return problems.length === 0 ? 0 : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
