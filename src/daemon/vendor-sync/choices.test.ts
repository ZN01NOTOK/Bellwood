import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MAX_VENDOR_SYNC_MCP_ITEMS, bindingOf, type VendorSyncChoice, type VendorSyncHostBound, type VendorSyncPreviewResponse } from "../../shared/index.ts";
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

it("remembers a connector that was turned off while a scan does not find it, whatever else is changed", () => {
  inCodex("npx");
  save("skip");
  writeFileSync(join(root, ".codex", "config.toml"), "");
  writeFileSync(join(root, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { other: { command: "npx" } } }));
  expect(saveChoice(db, sync.preview(), { kind: "mcp", key: "other", choice: "skip" }, 2)).toBe(true);
  expect(choices().map(({ key }) => key)).toEqual(["other"]);
  inCodex("npx");
  expect(choices()).toContainEqual({ kind: "mcp", key: "helper", choice: "skip" });
});

it("gives up the oldest choices for what is missing, and only as many as a new one needs", () => {
  const found = (...names: string[]): VendorSyncPreviewResponse => ({ ...sync.preview(), mcpServers: names.map((name) => ({ key: name, name, transport: "stdio", maskedTarget: "", maskedAuth: [], usesMcpRemoteBridge: false, vendors: [] })) });
  const names = Array.from({ length: MAX_VENDOR_SYNC_MCP_ITEMS }, (_, i) => `helper-${i}`);
  const put = (preview: VendorSyncPreviewResponse, key: string, at: number) => saveChoice(db, preview, { kind: "mcp", key, choice: "skip" }, at);
  names.forEach((name, i) => put(found(...names), name, i));
  const kept = () => new Set(choicesFor(db, found(...names, "new", "newer")).map(({ key }) => key));
  // Changing one that is known needs no room.
  put(found("helper-0", "helper-5"), "helper-5", 1_000);
  expect(kept().size).toBe(MAX_VENDOR_SYNC_MCP_ITEMS);
  put(found("helper-0", "new"), "new", 1_001);
  expect([kept().size, kept().has("helper-0"), kept().has("helper-1"), kept().has("helper-2")]).toEqual([MAX_VENDOR_SYNC_MCP_ITEMS, true, false, true]);
  put(found("helper-0", "newer"), "newer", 1_002);
  expect([kept().size, kept().has("helper-2"), kept().has("new")]).toEqual([MAX_VENDOR_SYNC_MCP_ITEMS, false, true]);
});
