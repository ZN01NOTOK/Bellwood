import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { findServiceNpx, npmCacheDir, servicePath } from "./npm-config.ts";

const win = process.platform === "win32";
let root: string;
beforeEach(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), "npm-config-"))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const cacheOf = (label: string) => join(root, label);

function program(dir: string, name: string, body: { cache?: string; exit?: number; raw?: string } = {}) {
  mkdirSync(dir, { recursive: true });
  const line = body.raw ?? body.cache ?? "";
  const file = join(dir, win && !name.endsWith(".js") ? name + ".cmd" : name);
  writeFileSync(file, win
    ? `@echo off\r\n${line ? "echo " + line + "\r\n" : ""}exit /b ${body.exit ?? 0}\r\n`
    : `#!/bin/sh\n${line ? "echo '" + line + "'\n" : ""}exit ${body.exit ?? 0}\n`, { mode: 0o755 });
  return file;
}

const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
const query = (dirs: string[], launcherDir?: string) => npmCacheDir({ ...baseEnv, PATH: dirs.join(delimiter) }, root, launcherDir);

it.skipIf(win)("asks the npm-cli.js next to the npx-cli.js that a symlinked npx points to", () => {
  const install = join(root, "install", "bin");
  program(install, "npx-cli.js");
  program(install, "npm-cli.js", { cache: cacheOf("installation") });
  const bin = join(root, "bin");
  program(bin, "npm", { cache: cacheOf("wrapper") });
  symlinkSync(join(install, "npx-cli.js"), join(bin, "npx"));
  expect(query([bin])).toBe(cacheOf("installation"));
});

it("asks the npm next to an npx that is a wrapper rather than npm's own script", () => {
  const bin = join(root, "bin");
  program(bin, "npx");
  program(bin, "npm", { cache: cacheOf("wrapper") });
  expect(query([bin])).toBe(cacheOf("wrapper"));
});

it("skips the launcher's own directory and keeps PATH order after it", () => {
  const launcher = join(root, "launcher");
  const first = join(root, "first");
  const second = join(root, "second");
  for (const [dir, label] of [[launcher, "launcher"], [first, "first"], [second, "second"]] as const) {
    program(dir, "npx");
    program(dir, "npm", { cache: cacheOf(label) });
  }
  expect(query([launcher, first, second], launcher)).toBe(cacheOf("first"));
  expect(query([launcher, first, second])).toBe(cacheOf("launcher"));
});

it("gives no answer when the service npx has no npm that can report a cache", () => {
  expect(query([join(root, "empty")])).toBeUndefined();
  const lone = join(root, "lone");
  program(lone, "npx");
  expect(query([lone])).toBeUndefined();
  for (const [label, body] of [["failing", { cache: cacheOf("x"), exit: 1 }], ["relative", { raw: "relative-cache" }], ["silent", {}]] as const) {
    const dir = join(root, label);
    program(dir, "npx");
    program(dir, "npm", body);
    expect(query([dir]), label).toBeUndefined();
  }
});

const quoted = (dir: string) => `"${dir}"`;

it("finds the service npx through a quoted, padded Windows PATH entry", () => {
  const bin = join(root, "Program Files", "nodejs");
  mkdirSync(bin, { recursive: true });
  const npx = join(bin, "npx.cmd");
  writeFileSync(npx, "", { mode: 0o755 });
  const env = { PATH: ` ${quoted(bin)} ;;relative\\bin;` };
  expect(findServiceNpx(servicePath(env, undefined, "win32"), "win32")).toBe(npx);
});

it("drops a quoted launcher directory from the Windows service PATH and keeps the rest", () => {
  const launcher = join(root, "launcher dir");
  const rest = join(root, "rest");
  mkdirSync(launcher, { recursive: true });
  const env = { PATH: [quoted(launcher), quoted(rest), ""].join(";") };
  expect(servicePath(env, launcher, "win32")).toEqual([rest]);
});

it.skipIf(!win)("asks the npm behind a quoted Windows PATH entry for the cache", () => {
  const bin = join(root, "Program Files", "nodejs");
  program(bin, "npx");
  program(bin, "npm", { cache: cacheOf("quoted") });
  expect(npmCacheDir({ ...baseEnv, PATH: quoted(bin) }, root)).toBe(cacheOf("quoted"));
});

it.skipIf(!win)("falls back past a quoted launcher directory to the real npx", () => {
  const launcher = join(root, "launcher dir");
  const real = join(root, "Program Files", "nodejs");
  program(launcher, "npx");
  program(real, "npx");
  program(real, "npm", { cache: cacheOf("real") });
  expect(npmCacheDir({ ...baseEnv, PATH: [quoted(launcher), quoted(real)].join(";") }, root, launcher)).toBe(cacheOf("real"));
});
