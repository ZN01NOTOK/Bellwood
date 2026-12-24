import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { bindingOf, type VendorSyncChoice, type VendorSyncHostBound } from "../../shared/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { choicesFor, saveChoice } from "./choices.ts";
import { createVendorSyncService } from "./index.ts";

let root: string;
let db: ReturnType<typeof openTestDb>;
let sync: ReturnType<typeof createVendorSyncService>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bellwood-sync-choices-"));
  mkdirSync(join(root, ".codex"));
  mkdirSync(join(root, ".cursor"));
  db = openTestDb();
  sync = createVendorSyncService({ userHome: root, env: {}, backupsDir: join(root, "backups"), listProjectFolders: () => [] });
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const inCodex = (command: string) => writeFileSync(join(root, ".codex", "config.toml"), `[mcp_servers.helper]\ncommand = "${command}"\nenv_vars = ["SESSION"]\n`);
const inCursor = (command: string) => writeFileSync(join(root, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { helper: { command } } }));
const ofApp = (app: string) => `/Applications/${app}.app/Contents/MacOS/helper`;
const choices = () => choicesFor(db, sync.preview());
const save = (choice: VendorSyncChoice["choice"], extra: Partial<VendorSyncChoice> = {}) => saveChoice(db, sync.preview(), { kind: "mcp", key: "helper", choice, ...extra }, 1);
/** What the page sends when the user turns the connector on. */
const turnOn = () => {
  const { hostBound } = sync.preview().mcpServers[0]!;
  save("sync", hostBound && { boundTo: bindingOf(hostBound) });
};
const shown = () => sync.preview().mcpServers[0]!.hostBound;
/** What the page sends for a preview that showed the connector like this. */
const apply = (hostBound: VendorSyncHostBound | undefined = shown()) => sync.apply({
  selectedMcpKeys: ["helper"], removeMcpKeys: [], selectedSkillKeys: [], removeSkillKeys: [], confirmedHostBound: hostBound ? [{ key: "helper", boundTo: bindingOf(hostBound) }] : [],
});
const copied = () => existsSync(join(root, ".claude.json"));

it("keeps an app's connector on after Sync copied it to the other providers", () => {
  inCodex(ofApp("ChatGPT"));
  turnOn();
  apply();
  expect(readFileSync(join(root, ".claude.json"), "utf8")).toContain("ChatGPT.app");
  expect(sync.preview().mcpServers[0]!.hostBound!.sources.length).toBeGreaterThan(1);
  expect(choices()).toEqual([{ kind: "mcp", key: "helper", choice: "sync", boundTo: { app: "ChatGPT", vendors: ["codex"] } }]);
});

it("does not offer a kept Sync for a connector that is now part of an app, of another app, or in another provider", () => {
  inCodex("npx");
  turnOn();
  expect(choices()).toEqual([{ kind: "mcp", key: "helper", choice: "sync" }]);
  inCodex(ofApp("ChatGPT"));
  expect(choices()).toEqual([]);
  turnOn();
  expect(choices()).toHaveLength(1);
  inCodex(ofApp("Notes"));
  expect(choices()).toEqual([]);
  inCodex(ofApp("ChatGPT"));
  expect(choices()).toHaveLength(1);
  writeFileSync(join(root, ".codex", "config.toml"), "");
  inCursor(ofApp("ChatGPT"));
  expect(choices()).toEqual([]);
});

it("does not take a Sync that names no app for a confirmation, and keeps Skip through every change", () => {
  inCodex(ofApp("ChatGPT"));
  save("sync");
  expect(choices()).toEqual([]);
  save("skip");
  for (const command of [ofApp("ChatGPT"), ofApp("Notes"), "npx"]) {
    inCodex(command);
    expect(choices()).toEqual([{ kind: "mcp", key: "helper", choice: "skip" }]);
  }
});

it.each<[string, () => void]>([
  ["of another app", () => inCodex(ofApp("Notes"))],
  ["in another provider", () => {
    writeFileSync(join(root, ".codex", "config.toml"), "");
    inCursor(ofApp("ChatGPT"));
  }],
])("does not copy a connector that is %s by the time Sync is pressed, until that one is confirmed", (_name, change) => {
  inCodex(ofApp("ChatGPT"));
  const before = shown();
  change();
  expect(apply(before)).toMatchObject({ syncedMcpCount: 0, unconfirmedMcpKeys: ["helper"], updatedFiles: 0 });
  expect(copied()).toBe(false);
  expect(apply()).toMatchObject({ syncedMcpCount: 1, unconfirmedMcpKeys: [] });
  expect(copied()).toBe(true);
});

it("copies what was confirmed again after a lost answer, also when Sync has already brought it to more providers", () => {
  inCodex(ofApp("ChatGPT"));
  const before = shown();
  for (let i = 0; i < 2; i++) expect(apply(before)).toMatchObject({ syncedMcpCount: 1, unconfirmedMcpKeys: [] });
});

it("needs no confirmation once the connector is no longer part of an app", () => {
  inCodex(ofApp("ChatGPT"));
  const before = shown();
  inCodex("npx");
  expect(apply(before)).toMatchObject({ syncedMcpCount: 1, unconfirmedMcpKeys: [] });
});
