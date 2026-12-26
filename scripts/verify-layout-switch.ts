import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium, webkit, type Locator, type Page, type WebSocketRoute } from "playwright";
import { WS_UPSTREAM_OPEN_TEXT, bundledModelCatalog, emptyRouterSlice, type DeviceInfo, type ProviderStatusItem, type ProvidersStatusResponse, type RouterDecisionItem, type StateSnapshot } from "../src/shared/index.ts";
import { applyPatch, blockWrites } from "../test/ui-polish/patches.ts";
import { SEED_DEVICES } from "../test/ui-polish/seed.ts";

const engines = { chromium, webkit } as const;
type Engine = keyof typeof engines;

interface BrowserGlobals {
  open: () => unknown;
  location: { hash: string };
  history: { state: unknown; length: number };
}
function currentHistory() {
  const { location, history } = globalThis as unknown as BrowserGlobals;
  return { hash: location.hash, state: history.state, length: history.length };
}

interface Source {
  origin: string;
  loginUrl: string;
}

interface CaseContext {
  page: Page;
  open: (hash: string) => Promise<void>;
  phone: boolean;
  rounds: (check: () => Promise<void>) => Promise<void>;
  screenshot: (step: string) => Promise<void>;
  requests: Array<{ path: string; body: unknown }>;
}

interface LayoutSwitchOptions extends Source {
  outDir: string;
  label: string;
  engines: readonly Engine[];
  scenarios: readonly string[];
}

const ROUTER_DRAFT = "Review this project after resizing";
const PERSONA_DRAFT = "- [rule] Keep this draft behind Settings";
const LOCAL: DeviceInfo = { id: "a0b1c2d3-e4f5-4a6b-8c7d-9e0f1a2b3c4d", name: "Office Mac", platform: "darwin", self: true, online: true, link: "local", fingerprint: null };
const REMOTE: DeviceInfo = { ...LOCAL, id: "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f", name: "Tokyo", self: false, link: "relay" };

function settings(page: Page) {
  return page.getByRole("dialog", { name: "Settings", exact: true });
}

async function enterSetting(page: Page, tab: string): Promise<void> {
  await page.getByRole("button", { name: /^Settings(?: \(attention needed\))?$/ }).click();
  await settings(page).getByRole("button", { name: tab, exact: true }).click();
}

async function remember(locator: Locator) {
  const original = await locator.elementHandle();
  return async () => {
    await locator.waitFor();
    assert.ok(await locator.evaluate((node, before) => node === before, original), "the control was rebuilt");
  };
}

const targetChip = (page: Page, phone = false) => page.getByRole("button", { name: phone ? "Remove target agent-hub" : "To agent-hub", exact: true });

async function setRouterDraft(page: Page, phone = false) {
  const composer = page.getByPlaceholder(/^Tell Router/);
  await composer.fill("@agent");
  await page.getByRole("option", { name: /agent-hub/ }).click();
  await composer.fill(ROUTER_DRAFT);
  await targetChip(page, phone).waitFor();
  return composer;
}

async function routerTarget(ctx: CaseContext) {
  const { phone, page, open, rounds, screenshot, requests } = ctx;
  await open("#/router");
  const input = await setRouterDraft(page, phone);
  const same = await remember(input);
  await rounds(async () => {
    assert.equal(await input.inputValue(), ROUTER_DRAFT);
    await targetChip(page, phone).waitFor();
    await same();
  });

  await Promise.all([
    page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/api/router/commands")),
    phone ? page.locator("[data-multiline]").filter({ has: input }).getByRole("button", { name: "Send", exact: true }).tap() : input.press("Enter"),
  ]);
  const sent = requests.find((request) => request.path === "/api/router/commands")?.body;
  assert.deepEqual(sent, { ...sent as object, text: ROUTER_DRAFT, target: { deviceId: SEED_DEVICES[0].id, pmId: 1, projectId: 1 } });
  await screenshot("sent");
}

async function chooseRouter(page: Page) {
  const choice = page.getByRole("combobox", { name: "Applies to" });
  await choice.click();
  await page.getByRole("option", { name: "Router", exact: true }).click();
  return choice;
}

async function personaBehind(ctx: CaseContext) {
  const { phone, page, open, rounds, screenshot } = ctx;
  await open("#/pm/1/persona");
  if (!phone) await page.getByRole("button", { name: "MEMORY.md", exact: true }).click();
  const persona = page.getByRole("textbox", { name: phone ? "Memory" : "MEMORY.md", exact: true });
  const samePersona = await remember(persona);
  await persona.fill(PERSONA_DRAFT);
  await screenshot("persona");
  if (phone) {
    await page.getByRole("button", { name: "Back to Info" }).tap();
    const keep = page.getByRole("button", { name: "Keep editing" });
    const same = await remember(keep);
    await rounds(same);
    await keep.tap();
  } else {
    await enterSetting(page, "Capabilities");
    const choice = await chooseRouter(page);
    const sameChoice = await remember(choice);
    await rounds(async () => {
      assert.equal(new URL(page.url()).hash, "#/settings/capabilities");
      assert.equal(await choice.innerText(), "Router");
      await sameChoice();
    });
    await settings(page).getByRole("button", { name: "Close", exact: true }).click();
  }
  await persona.waitFor();
  await screenshot("returned");
  assert.equal(new URL(page.url()).hash, "#/pm/1/persona");
  assert.equal(await persona.inputValue(), PERSONA_DRAFT);
  await samePersona();
  assert.ok(await page.getByRole("button", { name: "Save", exact: true }).isEnabled());
}

async function installDevices(page: Page) {
  await applyPatch(page, "resources-attention");
  await page.route("**/api/devices", (route) => route.fulfill({ json: { devices: [LOCAL, REMOTE] } }));
  await page.route(`**/d/${REMOTE.id}/api/state`, async (route) => {
    await route.fulfill({ response: await route.fetch({ url: new URL("/api/state", route.request().url()).href }) });
  });
  await page.routeWebSocket(/\/d\/[^/]+\/api\/ws/, socket => socket.send(WS_UPSTREAM_OPEN_TEXT));
  await page.route("**/api/account", (route) => route.fulfill({ json: { state: "signed_out", lastError: null } }));
}

async function vendorSync({ phone, page, open, rounds, requests, screenshot }: CaseContext) {
  const hash = phone ? "#/settings/vendor-sync" : "#/settings/capabilities";
  const endpoint = phone ? "/api/vendor-sync" : `/d/${REMOTE.id}/api/vendor-sync`;
  const scans: string[] = [];
  await page.route(/\/api\/providers(?:\?|$)/, (route) => route.fulfill({ json: {
    platform: "darwin", gitInstalled: true, canInstallGit: false, gitJob: null, providers: [],
  } satisfies ProvidersStatusResponse }));
  await applyPatch(page, "vendor-sync-preview");
  await page.route(/\/api\/vendor-sync\/preview$/, async (route) => {
    scans.push(new URL(route.request().url()).pathname);
    await route.fallback();
  });
  await page.route(`**${endpoint}/apply`, (route) => route.fulfill({ json: {
    backupId: "layout-switch", syncedMcpCount: 2, removedMcpCount: 0, linkedSkillCount: 1,
    unlinkedSkillCount: 0, preservedPrivateSkillCount: 0, updatedFiles: 1,
  } }));
  if (!phone) await installDevices(page);
  await open(hash);
  if (!phone) {
    await page.getByRole("combobox", { name: "Computer" }).click();
    await page.getByRole("option", { name: "Tokyo" }).click();
  }
  await page.getByRole("button", { name: phone ? "Scan…" : /CLI config sync/ }).click();
  const excluded = page.getByRole("switch", { name: "frontend-rules" });
  const included = page.getByRole("switch", { name: "poteto-mode" });
  await excluded.click();
  const beforeResize = [...scans];
  await rounds(async () => {
    await excluded.waitFor();
    assert.equal(await excluded.getAttribute("aria-checked"), "false");
    assert.equal(await included.getAttribute("aria-checked"), "true");
    assert.equal(new URL(page.url()).hash, hash);
  });
  assert.deepEqual(scans, beforeResize);
  assert.deepEqual(scans.filter(path => path === endpoint + "/preview"), [endpoint + "/preview"]);
  if (!phone) await page.setViewportSize({ width: 480, height: 800 });
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith(endpoint + (phone ? "/apply" : "/preview"))),
    page.getByRole("button", { name: "Sync", exact: true }).click(),
  ]);
  if (phone) await excluded.waitFor({ state: "hidden" });
  await screenshot("applied");
  const applies = requests.filter(({ path }) => path.endsWith("/vendor-sync/apply"));
  assert.equal(applies.length, 1);
  assert.equal(applies[0]?.path, `${endpoint}/apply`);
  assert.deepEqual(applies[0]?.body, {
    selectedMcpKeys: ["github", "linear"], removeMcpKeys: [],
    selectedSkillKeys: ["project:/tmp/fusa-ui-shots/projects/agent-hub:poteto-mode"],
    removeSkillKeys: [],
    confirmedHostBoundMcpKeys: [],
  });
}

const DEMO_AUTH = {
  flowId: "layout-switch-flow",
  methodId: "browser",
  phase: "waiting_browser",
  authorizeUrl: "https://example.test/authorize",
  verificationUrl: null,
  userCode: null,
  manualInput: "code",
  ownedByOtherClient: false,
  error: null,
  expiresAt: Date.now() + 60_000,
} as const;

async function providerSignIn(ctx: CaseContext, method: "API key" | "Browser") {
  const { page, open, rounds, requests } = ctx;
  let started = false;
  function provider(): ProviderStatusItem {
    return {
      vendor: "claude",
      label: "Claude Code",
      installed: true,
      version: "1.0",
      availability: "signed_out",
      accountSummary: null,
      canInstall: false,
      canUpdate: false,
      canSignOut: false,
      authMethods: [
        { id: "browser", kind: "browser_oauth", label: "Browser", manualInput: "code" },
        { id: "api_key", kind: "api_key", label: "API key", placeholder: "sk-test" },
      ],
      job: null,
      authFlow: started ? DEMO_AUTH : null,
    };
  }
  await page.route(/\/api\/providers(?:\?|$)/, (route) => {
    const body: ProvidersStatusResponse = { platform: "darwin", gitInstalled: true, canInstallGit: false, gitJob: null, providers: [provider()] };
    return route.fulfill({ json: body });
  });
  await page.route("**/api/providers/claude/auth/*", (route) => {
    started = route.request().url().endsWith("/start");
    return route.fulfill({ json: provider() });
  });
  await page.addInitScript(() => { (globalThis as unknown as BrowserGlobals).open = () => null; });
  await open("#/settings/providers");
  await settings(page).getByRole("button", { name: /Claude Code/ }).click();
  const detail = page.getByRole("region", { name: "Sign in to Claude Code" });
  let input: Locator;
  if (method === "API key") {
    await detail.getByRole("combobox", { name: "Sign in with" }).click();
    await page.getByRole("option", { name: method }).click();
    input = detail.locator('input[type="password"]').and(detail.getByLabel("API key", { exact: true }));
  } else {
    await detail.getByRole("button", { name: "Continue in browser" }).click();
    input = detail.getByLabel("Paste code or redirect URL");
  }
  await input.fill("temporary-test-credential");
  const same = await remember(input);
  await rounds(async () => {
    assert.equal(await input.inputValue(), "temporary-test-credential");
    assert.equal(await detail.getByRole("combobox", { name: "Sign in with" }).innerText(), method);
    await same();
  });
  const cancellations = () => requests.filter((x) => x.path.endsWith("/auth/cancel"));
  assert.equal(cancellations().length, 0);
  const cancelled = method === "Browser" ? page.waitForRequest(request => request.url().endsWith("/auth/cancel")) : undefined;
  await Promise.all([cancelled, detail.getByRole("button", { name: "Back", exact: true }).click()]);
  await detail.waitFor({ state: "hidden" });
  assert.equal(cancellations().length, method === "Browser" ? 1 : 0);
}

async function computerRename({ page, open, rounds }: CaseContext) {
  await installDevices(page);
  await open("#/settings/computers");
  await settings(page).getByRole("button", { name: "More for Office Mac" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const input = page.getByRole("textbox", { name: "Computer name" });
  await input.fill("Renamed Test Mac");
  const same = await remember(input);
  await rounds(async () => {
    await same();
    assert.equal(await input.inputValue(), "Renamed Test Mac");
  });
}

function decision(id: number): RouterDecisionItem {
  const time = Date.now();
  return {
    id, kind: "decision", status: "pending", pmId: 1, projectId: 1, conversationId: 1,
    question: id === 100 ? "Ship the cache today?" : "Keep the old flag?", context: "", options: ["Yes", "No"],
    askMessageId: null, resolution: null, createdAt: time - id, updatedAt: time - id,
  };
}

async function routerTray({ page, open, rounds }: CaseContext, closeElsewhere = false) {
  let seq = 0;
  let stream: WebSocketRoute | null = null;
  if (closeElsewhere) await page.routeWebSocket(/\/api\/ws/, (socket) => { stream = socket; });
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const state = await response.json() as StateSnapshot;
    seq = state.seq;
    await route.fulfill({ response, json: { ...state, router: { ...state.router, items: [decision(100), decision(101)] } } });
  });
  await open("#/router");
  const tray = page.getByRole("region", { name: "Needs You" });
  await tray.getByRole("button", { name: /Keep the old flag/ }).click();
  const note = tray.getByLabel("Your reply");
  await note.fill("Only for one release");
  if (closeElsewhere) {
    const connected = stream as WebSocketRoute | null;
    assert.ok(connected, "the workbench did not subscribe to daemon changes");
    connected.send(JSON.stringify({ seq: seq + 1, type: "router.item.updated", data: { item: { ...decision(101), status: "superseded" } } }));
  }
  const preserved = closeElsewhere ? tray.locator("[data-closed-draft-card]") : note;
  const same = await remember(preserved);
  await rounds(async () => {
    if (closeElsewhere) assert.match(await preserved.innerText(), /Only for one release/);
    else assert.equal(await note.inputValue(), "Only for one release");
    await same();
  });
}

async function listSearch({ page, open, rounds }: CaseContext) {
  await open("");
  const search = page.getByRole("searchbox", { name: "Search conversations" });
  await search.fill("小林");
  const same = await remember(search);
  await rounds(async () => {
    await same();
    assert.equal(await search.inputValue(), "小林");
  });
}

async function pmSettings({ page, open, rounds }: CaseContext, section: string) {
  if (section === "memory") await applyPatch(page, "memory-files");
  await open(`#/pm/1/${section}`);
  let input: Locator;
  switch (section) {
    case "memory":
      await page.getByRole("button", { name: "conventions.md" }).click();
      input = page.getByRole("textbox", { name: "conventions.md" });
      break;
    case "triggers":
      await page.getByRole("button", { name: "New trigger", exact: true }).click();
      input = page.getByRole("textbox", { name: "Task" });
      break;
    case "capabilities":
      input = page.getByRole("searchbox", { name: "Search capabilities" });
      break;
    default:
      input = page.getByRole("textbox", { name: "Setup command", exact: true });
  }
  await input.fill("Unsaved PM settings draft");
  const same = await remember(input);
  await rounds(async () => {
    assert.equal(await input.inputValue(), "Unsaved PM settings draft");
    await same();
  });
}

async function installModels(page: Page) {
  await page.route(/\/api\/models(?:\?|$)/, (route) => route.fulfill({ json: { catalogs: [
    { ...bundledModelCatalog("claude"), availability: "available", models: [{ id: "opus", label: "Opus", description: "Fixture", efforts: ["low", "high"] }] },
    { ...bundledModelCatalog("codex"), availability: "available", models: [{ id: "example", label: "Example Model", description: "Fixture", efforts: ["low", "high"] }] },
  ] } }));
}

async function pmModel({ page, open, rounds }: CaseContext) {
  await installModels(page);
  await open("#/pm/1/model");
  const choices = [["Provider", "Codex"], ["Model", "Example Model"], ["Effort", "High"]] as const;
  const checks: Array<() => Promise<void>> = [];
  for (const [name, value] of choices) {
    const control = page.getByRole("combobox", { name, exact: true });
    await control.click();
    await page.getByRole("option", { name: value, exact: true }).click();
    const same = await remember(control);
    checks.push(async () => {
      assert.equal((await control.innerText()).trim(), value);
      await same();
    });
  }
  await rounds(async () => {
    for (const check of checks) await check();
    assert.ok(await page.getByRole("button", { name: "Save", exact: true }).isEnabled());
  });
}

async function settingsChoice({ page, open, rounds }: CaseContext, choice: "resources" | "relay" | "capabilities") {
  if (choice !== "capabilities") await installDevices(page);
  await open(choice === "relay" ? "#/settings/computers" : `#/settings/${choice}`);
  let input: Locator;
  if (choice === "resources") {
    input = page.getByRole("combobox", { name: "Computer" });
    await input.click();
    await page.getByRole("option", { name: "Tokyo" }).click();
  } else if (choice === "relay") {
    await page.getByRole("button", { name: "Use my own relay" }).click();
    input = page.getByLabel("Relay URL");
    await input.fill("https://custom.example.test");
  } else {
    input = await chooseRouter(page);
  }
  const same = await remember(input);
  await rounds(async () => {
    if (choice === "resources") assert.equal((await input.innerText()).trim(), "Tokyo");
    else if (choice === "relay") assert.equal(await input.inputValue(), "https://custom.example.test");
    else assert.equal(await input.innerText(), "Router");
    await same();
  });
}

async function scaleSetting({ page, open, rounds, screenshot }: CaseContext) {
  await open("#/c/1");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const scale = settings(page).getByRole("combobox", { name: "Interface scale" });
  await scale.click();
  await page.getByRole("option", { name: "Large", exact: true }).click();
  await page.locator('html[data-ui-scale="lg"]').waitFor();
  const before = await page.evaluate(currentHistory);
  await screenshot("large");
  await rounds(async () => {
    assert.deepEqual(await page.evaluate(currentHistory), before);
    assert.equal(await scale.innerText(), "Large");
  });
}

async function composerDrafts({ page, open, rounds }: CaseContext, worker = false) {
  const composer = page.getByRole("main");
  let hash = "#/c/1";
  if (worker) {
    await open("#/router");
    const state = await page.request.get(new URL("/api/state", page.url()).href);
    const snapshot = await state.json() as StateSnapshot;
    const id = snapshot.conversations.find((entry) => entry.conversation.title === "排查只读 Worker 超时")?.conversation.id;
    assert.ok(id, "the seeded Worker was not found");
    hash = `#/w/${id}`;
  } else await installModels(page);
  await open(hash);
  const input = composer.getByRole("textbox", { name: "Message", exact: true });
  if (!worker) {
    await input.pressSequentially("/hub:worker claude opus hi");
    await page.getByRole("option", { name: "High", exact: true }).click();
  }
  await input.fill("Draft with attachment");
  await composer.locator('input[type="file"]').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("draft notes") });
  const same = await remember(input);
  await rounds(async () => {
    assert.equal(await input.inputValue(), "Draft with attachment");
    await composer.getByText("notes.txt", { exact: true }).waitFor();
    if (!worker) await page.getByRole("button", { name: "Workers: Claude Code Opus High" }).waitFor();
    await same();
  });
}

async function automaticReload({ page, open, rounds, screenshot }: CaseContext) {
  let stream: WebSocketRoute | null = null;
  let nextBoot: string | null = null;
  await page.routeWebSocket(/\/api\/ws/, (socket) => { stream = socket; });
  await page.route("**/api/state", async (route) => {
    const response = await route.fetch();
    const snapshot = await response.json() as StateSnapshot;
    await route.fulfill({ response, json: { ...snapshot, router: emptyRouterSlice(), ...(nextBoot === null ? {} : { bootId: nextBoot }) } });
  });
  await open("#/router");
  const input = await setRouterDraft(page);
  const same = await remember(input);
  await rounds(async () => {
    assert.equal(await input.inputValue(), ROUTER_DRAFT);
    await same();
  });
  await page.waitForLoadState("networkidle");
  const connected = stream as WebSocketRoute | null;
  assert.ok(connected, "the workbench did not subscribe to daemon changes");
  nextBoot = randomUUID();
  const loaded = page.waitForEvent("load");
  connected.send(JSON.stringify({ type: "resync" }));
  await loaded;
  assert.equal(await input.inputValue(), ROUTER_DRAFT);
  await targetChip(page).waitFor();
  await screenshot("reloaded");
}

async function navigation({ page, open, rounds }: CaseContext) {
  await open("#/c/1");
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  const same = await remember(input);
  await enterSetting(page, "Capabilities");
  const before = await page.evaluate(currentHistory);
  await rounds(async () => {
    assert.deepEqual(await page.evaluate(currentHistory), before);
  });
  await page.goBack();
  assert.equal(new URL(page.url()).hash, "#/c/1");
  await same();
}

const cases: Record<string, readonly ["mobile" | "desktop", (context: CaseContext) => Promise<void>]> = {
  "router-target": ["desktop", routerTarget],
  "router-target-mobile": ["mobile", routerTarget],
  "persona-behind-settings": ["desktop", personaBehind],
  "persona-back-mobile": ["mobile", personaBehind],
  "router-tray": ["mobile", routerTray],
  "router-closed-reply": ["mobile", (ctx) => routerTray(ctx, true)],
  "list-search": ["mobile", listSearch],
  "pm-model": ["mobile", pmModel],
  "pm-triggers": ["desktop", (ctx) => pmSettings(ctx, "triggers")],
  "pm-memory": ["desktop", (ctx) => pmSettings(ctx, "memory")],
  "pm-worktree": ["desktop", (ctx) => pmSettings(ctx, "worktree")],
  "pm-capabilities": ["mobile", (ctx) => pmSettings(ctx, "capabilities")],
  "settings-capabilities": ["desktop", (ctx) => settingsChoice(ctx, "capabilities")],
  "settings-scale": ["desktop", scaleSetting],
  "settings-resources": ["desktop", (ctx) => settingsChoice(ctx, "resources")],
  "settings-relay": ["desktop", (ctx) => settingsChoice(ctx, "relay")],
  "composer-drafts": ["desktop", composerDrafts],
  "worker-drafts": ["desktop", (ctx) => composerDrafts(ctx, true)],
  "auto-reload": ["desktop", automaticReload],
  navigation: ["desktop", navigation],
  "provider-api-key": ["desktop", (ctx) => providerSignIn(ctx, "API key")],
  "provider-browser-code": ["desktop", (ctx) => providerSignIn(ctx, "Browser")],
  "vendor-sync-desktop": ["desktop", vendorSync],
  "vendor-sync-mobile": ["mobile", vendorSync],
  "computer-rename": ["desktop", computerRename],
};

export async function verifyLayoutSwitch(options: LayoutSwitchOptions) {
  await mkdir(options.outDir, { recursive: true });
  const selected = options.scenarios.length === 0 ? Object.keys(cases) : options.scenarios;
  for (const name of selected) if (!Object.hasOwn(cases, name)) throw new Error(`Unknown layout switch scenario: ${name}`);
  const results = [];
  for (const engine of options.engines) {
    const browser = await engines[engine].launch();
    try {
      for (const scenario of selected) {
        const [shell, run] = cases[scenario]!;
        const phone = shell === "mobile";
        const widthAtStart = phone ? 390 : 1280;
        const context = await browser.newContext({ viewport: { width: widthAtStart, height: 800 }, hasTouch: phone, isMobile: phone, serviceWorkers: "block", reducedMotion: "reduce" });
        const page = await context.newPage();
        page.setDefaultTimeout(4_000);
        await page.addInitScript(() => {
          localStorage.setItem("agent-hub.uiScale", "md");
        });
        await blockWrites(page);
        const requests: CaseContext["requests"] = [];
        const screenshots: string[] = [];
        const errors: string[] = [];
        const failures: string[] = [];
        page.on("pageerror", (err) => errors.push(err.message));
        page.on("request", (request) => {
          const path = new URL(request.url()).pathname;
          if (request.method() === "POST" && /\/api\/(router\/commands|providers\/[^/]+\/auth\/|vendor-sync\/apply$)/.test(path)) requests.push({ path, body: request.postDataJSON() });
        });
        const screenshot = async (step: string) => {
          const path = join(options.outDir, `${options.label}-${engine}-${scenario}-${step}.png`);
          await page.screenshot({ path, animations: "disabled" });
          screenshots.push(path);
        };
        const start = await context.request.get(options.loginUrl, { maxRedirects: 0 });
        assert.equal(start.status(), 302);
        const checkShell = async () => {
          assert.equal(await page.locator("html").getAttribute("data-start-shell"), shell);
          assert.equal(await page.locator('[data-shell="mobile"]').count(), phone ? 1 : 0);
        };
        const open = async (hash: string) => {
          await page.goto(options.origin + "/" + hash);
          await page.locator(phone ? '[data-shell="mobile"]' : 'html[data-start-shell="desktop"] main').first().waitFor();
          await checkShell();
        };
        const rounds: CaseContext["rounds"] = async (check) => {
          await screenshot("start");
          const other = phone ? 900 : 480;
          for (const [index, width] of [other, widthAtStart, other, widthAtStart].entries()) {
            const narrow = width === 480 || width === 390;
            for (const step of narrow ? [800, 600, width] : [600, 800, width]) {
              await page.mouse.move(step - 2, 420);
              await page.setViewportSize({ width: step, height: 800 });
              await checkShell();
            }
            try {
              await check();
            } catch (err) {
              failures.push(`width ${width}: ${err instanceof Error ? err.message : String(err)}`);
            }
            await screenshot(`${narrow ? "narrow" : "wide"}-${Math.floor(index / 2) + 1}`);
          }
        };
        try {
          await run({ phone, page, open, rounds, screenshot, requests });
        } catch (err) {
          failures.push(err instanceof Error ? err.message : String(err));
          await screenshot("failure").catch(() => {});
        } finally {
          await context.close();
        }
        const result = { engine, scenario, shell, passed: failures.length === 0 && errors.length === 0, failures, errors, screenshots, requests };
        results.push(result);
        process.stdout.write(`${JSON.stringify(result)}\n`);
      }
    } finally {
      await browser.close();
    }
  }
  await writeFile(join(options.outDir, `${options.label}-requests.json`), JSON.stringify(results, null, 2));
  return results;
}

async function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: "string", default: process.cwd() },
      out: { type: "string", default: join(tmpdir(), "bellwood-layout-switch") },
      label: { type: "string", default: "after" },
      engine: { type: "string", multiple: true },
      scenario: { type: "string", multiple: true },
    },
  });
  const repoRoot = resolve(values.repo!);
  const selected = values.engine ?? ["chromium", "webkit"];
  if (selected.some((engine) => !(engine in engines))) throw new Error("Choose chromium or webkit");
  const seed = await import(pathToFileURL(join(repoRoot, "test/ui-polish/seed.ts")).href) as typeof import("../test/ui-polish/seed.ts");
  const root = await mkdtemp(join(tmpdir(), "bellwood-layout-switch-"));
  try {
    const home = join(root, "home");
    await seed.seedScenario({ home, projectsDir: join(root, "projects"), scenario: "standard" });
    const daemon = await seed.startIsolatedDaemon({ home, repoRoot });
    try {
      const results = await verifyLayoutSwitch({ ...daemon, outDir: values.out!, label: values.label!, engines: selected as Engine[], scenarios: values.scenario ?? [] });
      if (results.some((result) => !result.passed)) process.exitCode = 1;
    } finally {
      await daemon.stop();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
