import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { chromium, type Route } from "playwright";
import { seedScenario, workerReport } from "../ui-polish/seed.ts";
import { startSideChatServer } from "./side-chat-server.ts";

void it("opens briefing links by their original identity and returns to the same Router position", async t => {
  const dir = mkdtempSync(join(tmpdir(), "briefing-"));
  const home = join(dir, "home");
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  cleanup.defer(() => rmSync(dir, { recursive: true, force: true }));
  await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const pm = s.pm("billing", "Billing", s.repo("billing"));
    const other = s.pm("sales", "Sales", s.repo("sales"));
    const start = (title: string, owner = pm) => s.worker(owner, undefined, title, "Review invoices", workerReport("做完了", title));
    let worker = start("Review tax");
    while (worker.id < 18) {
      s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: worker.id });
      worker = start("Review " + worker.id);
    }
    for (let id = worker.workerConversationId + 1; id < 90; id++) s.pm(String(id), "Office " + id);
    const match = start("Correct invoice");
    assert.equal(match.id, 19);
    assert.equal(match.workerConversationId, 90);
    const foreign = start("Wrong project", other);
    const brief = (summary: string) => s.ledger.hubCall(pm.sessionId, "router.report", { summary });
    for (let i = 0; i < 14; i++) brief("Billing review " + i);
    s.ledger.hubCall(pm.sessionId, "router.report", {
      summary: "Invoices are ready.",
      links: [
        { label: "Piece #19", target: "worker:19" },
        { label: "Invoice conversation", target: "#/w/90" },
        { label: "Other conversation", target: "#/w/19" },
      ],
    });
    s.ledger.hubCall(pm.sessionId, "router.report", {
      summary: "Unavailable links",
      links: [
        { label: "Foreign project", target: "worker:" + foreign.id },
        { label: "Missing worker", target: "worker:999" },
      ],
    });
    for (let i = 0; i < 14; i++) brief("Follow up " + i);
  } });
  const server = await startSideChatServer(home);
  cleanup.defer(() => server.stop());
  const browser = await chromium.launch();
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  page.setDefaultTimeout(5000);
  const lookups: string[] = [];
  await page.route("**/api/devices", route => route.fulfill({ json: { devices: [
    { id: "00000000-0000-4000-8000-000000000001", name: "Office", self: true, platform: "linux", online: true, link: "local", fingerprint: null },
  ] } }));
  await page.route("**/api/state", async route => {
    const response = await route.fetch();
    const state = await response.json();
    const entry = state.router.items.find((item: { summary: string }) => item.summary === "Billing review 13");
    entry.summary = "See [[Worker #19 Correct invoice]]";
    assert.equal(entry.referenceVersion, 1);
    const stale = state.router.items.find((item: { summary: string }) => item.summary === "Billing review 12");
    stale.summary = entry.summary;
    stale.pmCreatedAt++;
    for (const item of state.router.items) if (item.links?.length) { delete item.referenceVersion; delete item.pmCreatedAt; }
    state.conversations = state.conversations.filter((row: { conversation: { id: number } }) => row.conversation.id !== 90);
    await route.fulfill({ response, json: state });
  });
  page.on("request", request => {
    if (request.url().includes("/api/conversations/lookup?")) lookups.push(new URL(request.url()).search);
  });
  await page.goto(server.loginUrl);
  await page.goto(server.origin + "/#/router");
  const link = page.getByText("Piece #19", { exact: true });
  const draft = page.getByRole("textbox", { name: "Message", exact: true });
  await draft.fill("Keep these notes");
  const buffer = readFileSync(new URL("../../src/web/public/icons/icon-192.png", import.meta.url));
  await page.locator('input[type="file"]').first().setInputFiles({ name: "notes.png", mimeType: "image/png", buffer });
  const preview = page.getByRole("button", { name: "Remove notes.png" });
  await preview.waitFor();
  assert.ok(!lookups.some(query => query.includes("workerIds=19")));
  await page.getByText("See [[Worker #19 Correct invoice]]", { exact: true }).waitFor();
  await link.evaluate(el => el.scrollIntoView({ block: "center" }));
  const top = (await link.boundingBox())!.y;
  for (const [label, id] of [["Piece #19", 90], ["Worker #19 Correct invoice", 90], ["Invoice conversation", 90], ["Other conversation", 19]] as const) {
    await page.getByText(label, { exact: true }).click();
    await page.waitForURL(/#\/w\/\d+$/);
    assert.equal(new URL(page.url()).hash, "#/w/" + id);
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await link.waitFor();
    await preview.waitFor();
    assert.equal(await draft.inputValue(), "Keep these notes");
    const after = (await link.boundingBox())!.y;
    assert.ok(Math.abs(after - top) < 2, JSON.stringify({ top, after }));
  }
  for (const label of ["Foreign project", "Missing worker"]) {
    await page.getByText(label, { exact: true }).click();
    await page.getByText("Worker unavailable").waitFor();
    assert.equal(new URL(page.url()).hash, "#/router");
    assert.equal(await draft.inputValue(), "Keep these notes");
    assert.ok(await preview.isVisible());
  }
  assert.equal(lookups.filter(query => query.includes("workerIds=19")).length, 1);
  await page.route("**/api/conversations/lookup?*", route => route.fulfill({ json: { conversations: [], sessions: [] } }));
  await page.reload();
  for (const label of ["Piece #19", "Worker #19 Correct invoice"]) {
    await page.getByText(label, { exact: true }).click();
    await page.getByText("Worker unavailable").waitFor();
    assert.equal(new URL(page.url()).hash, "#/router");
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  }
  assert.equal(lookups.filter(query => query.includes("workerIds=19")).length, 3);
});

void it("checks references before discarding a side chat and returns through a group in one visit", async t => {
  const dir = mkdtempSync(join(tmpdir(), "reference-"));
  const home = join(dir, "home");
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  cleanup.defer(() => rmSync(dir, { recursive: true, force: true }));
  const device = "00000000-0000-4000-8000-000000000001";
  const { ids } = await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const pm = s.pm("billing", "Billing", s.repo("billing"));
    const worker = s.ledger.hubCall(pm.sessionId, "worker.start", {
      title: "Check refunds", task: "Check the figures", noWorktree: true, newGroup: "Invoices", requestId: "start",
    }).data.worker;
    s.ids.group = worker.taskGroup!.id;
    s.ids.worker = worker.id;
    s.ids.target = worker.workerConversationId;
    s.turn(pm, "Pasted [[G1]]", ["Old [[G1]]"]);
    s.turn(pm, "Are the totals correct?", ["Check [[Worker #" + worker.id + " Refunds]] or [[G" + worker.taskGroup!.id + " Totals]]. Also [[Worker #999]]."]);
    s.ledger.hubCall(pm.sessionId, "router.report", { summary: "See [[G" + worker.taskGroup!.id + " Latest]]" });
  } });
  const server = await startSideChatServer(home);
  cleanup.defer(() => server.stop());
  const browser = await chromium.launch();
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, permissions: ["clipboard-read", "clipboard-write"] });
  page.setDefaultTimeout(5000);
  const reads: string[] = [];
  const posts: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.searchParams.get("window") === "members") reads.push(url.searchParams.get("section")!);
    if (request.method() === "POST" && /messages|workers|side-chat/.test(url.pathname)) posts.push(url.pathname);
  });
  await page.route("**/api/devices", route => route.fulfill({ json: { devices: [
    { id: device, name: "Office", self: true, platform: "linux", online: true, link: "local", fingerprint: null },
  ] } }));
  const snapshot = async (route: Route) => {
    const response = await route.fetch();
    const state = await response.json();
    for (const row of state.conversations) for (const message of row.messages) {
      if (message.text.startsWith("Old [[") && message.meta) delete message.meta.referenceVersion;
      if (message.sender === "user") message.meta = { ...message.meta, referenceVersion: 1 };
    }
    await route.fulfill({ response, json: state });
  };
  await page.route("**/api/state", snapshot);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto(server.loginUrl);
  await page.goto(server.origin + "/#/router");
  const latest = button("G" + ids.group + " Latest");
  await latest.waitFor();
  assert.deepEqual(reads, []);
  await latest.click();
  const group = page.getByRole("region", { name: "Invoices G" + ids.group });
  await group.waitFor();
  await group.getByText("Check refunds", { exact: false }).first().waitFor();
  assert.equal(reads.filter(section => section === "active").length, 1);
  await button("Back").click();
  await latest.waitFor();
  await page.goto(server.origin + "/#/c/" + ids["c.billing"]);
  const worker = button("Worker #" + ids.worker + " Refunds");
  await worker.waitFor();
  assert.ok(await page.getByText("Old [[G1]]", { exact: true }).isVisible());
  assert.ok(await page.getByText("Pasted [[G1]]", { exact: true }).isVisible());
  await worker.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  assert.ok(await worker.evaluate(node => node.matches(":focus-visible")));
  await page.evaluate("window.getSelection().selectAllChildren(document.activeElement)");
  await page.keyboard.press("Control+c");
  assert.equal(await page.evaluate<string>("navigator.clipboard.readText()"), "Worker #" + ids.worker + " Refunds");
  await button("Copy").last().click();
  assert.match(await page.evaluate<string>("navigator.clipboard.readText()"), /\[\[Worker #\d+ Refunds\]\]/);
  await button("Side chat").click();
  const side = page.getByRole("region", { name: "Side chat", exact: true });
  const draft = side.getByRole("textbox");
  await draft.fill("Draft to keep");
  await side.locator('input[type="file"]').setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Test") });
  await button("Worker #999").click();
  await page.getByText("Worker unavailable").waitFor();
  assert.equal(await draft.inputValue(), "Draft to keep");
  await worker.click();
  await button("Keep editing").click();
  assert.equal(await draft.inputValue(), "Draft to keep");
  assert.ok(await side.getByText("notes.txt").isVisible());
  await worker.click();
  await button("Discard").press("Enter");
  await page.waitForURL("**/#/w/" + ids.target);
  const visit = await page.evaluate("history.state.pageId");
  await worker.click();
  assert.equal(await page.evaluate("history.state.pageId"), visit);
  const totals = button("G" + ids.group + " Totals");
  await totals.click();
  await group.waitFor();
  await button("Back").click();
  await page.waitForURL("**/#/w/" + ids.target);
  assert.deepEqual(posts, []);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 960, height: 560 });
  await page.addInitScript(() => localStorage.setItem("agent-hub.uiScale", "xl"));
  await page.goto(server.origin + "/#/c/" + ids["c.billing"]);
  await page.reload();
  await totals.waitFor();
  await totals.click();
  await group.waitFor();
  assert.ok(await page.evaluate("document.body.scrollWidth <= innerWidth"));
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  phone.setDefaultTimeout(5000);
  await phone.route("**/api/state", snapshot);
  await phone.goto(server.loginUrl);
  await phone.goto(server.origin + "/#/c/" + ids["c.billing"]);
  await phone.getByText("Check [[Worker #" + ids.worker + " Refunds]]", { exact: false }).first().waitFor();
  assert.equal(await phone.getByRole("button", { name: "Worker #" + ids.worker + " Refunds" }).count(), 0);
});

void it("binds the same numbers in one saved Router answer to separate computers", async t => {
  const dir = mkdtempSync(join(tmpdir(), "reference-peers-"));
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  cleanup.defer(() => rmSync(dir, { recursive: true, force: true }));
  async function computer(name: string) {
    const home = join(dir, name, "home");
    const { ids } = await seedScenario({ home, projectsDir: join(dir, name, "projects"), scenario(s) {
      const pm = s.pm("app", "Invoices", s.repo("app"));
      const worker = s.ledger.hubCall(pm.sessionId, "worker.start", {
        title: name + " refund", task: "Check totals", newGroup: name + " audit", requestId: name, noWorktree: true,
      }).data.worker;
      s.ids.worker = worker.id;
      s.ids.target = worker.workerConversationId;
      s.ids.group = worker.taskGroup!.id;
    } });
    const server = await startSideChatServer(home);
    cleanup.defer(() => server.stop());
    return { server, ids };
  }
  const local = await computer("Office");
  const remote = await computer("Studio");
  const { worker, group, target } = local.ids;
  assert.deepEqual(remote.ids, local.ids);
  const browser = await chromium.launch();
  cleanup.defer(() => browser.close());
  const peer = await browser.newContext();
  await peer.request.get(remote.server.loginUrl);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, serviceWorkers: "block" });
  page.setDefaultTimeout(5000);
  const here = "00000000-0000-4000-8000-000000000001";
  const there = "00000000-0000-4000-8000-000000000002";
  const prefix = "/d/" + there;
  const source = (deviceId: string, server: typeof local.server) => {
    const state = server.ledger.snapshot();
    return { deviceId, pmCreatedAt: state.pms[0]!.createdAt, projectId: state.projects[0]!.id, pmId: state.pms[0]!.id };
  };
  const referenceSources = { P1: source(here, local.server), P2: source(there, remote.server) };
  const devices = [
    { id: here, name: "Office", self: true, platform: "linux", online: true, link: "local", fingerprint: null },
    { id: there, name: "Studio", self: false, platform: "linux", online: true, link: "relay", fingerprint: null },
  ];
  await page.route("**/api/devices", route => route.fulfill({ json: { devices } }));
  await page.route("**/api/state", async route => {
    const response = await route.fetch();
    const state = await response.json();
    const reply = ["P1", "P2"].map((code, i) => "[[" + code + "/Worker #" + worker + " " + (i ? "Studio" : "Office") +
      "]] and [[" + code + "/G" + group + " " + (i ? "Studio" : "Office") + "]]").join("\n\n");
    state.router.commands = [{ id: 1, clientId: "reply", vendor: "claude", inputText: "Where are the refunds?", status: "answered",
      createdAt: Date.now(), updatedAt: Date.now(), plan: { reply, referenceVersion: 1, referenceSources, intent: "answer", actions: [], track: "B" } }];
    await route.fulfill({ response, json: state });
  });
  await page.route("**" + prefix + "/**", async route => {
    const url = new URL(route.request().url());
    if (route.request().method() !== "GET") return route.abort();
    const response = await peer.request.get(remote.server.origin + url.pathname.slice(prefix.length) + url.search);
    await route.fulfill({ response });
  });
  await page.routeWebSocket("**" + prefix + "/api/ws*", ws => ws.send(JSON.stringify({ type: "upstream.open" })));
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.goto(local.server.loginUrl);
  await page.goto(local.server.origin + "/#/router");
  for (const [name, location] of [["Office", ""], ["Studio", prefix]] as const) {
    await button("Worker #" + worker + " " + name).click();
    await page.waitForURL("**/#" + location + "/w/" + target);
    await page.getByRole("region", { name: new RegExp(name + " refund") }).waitFor();
    await button("Back").click();
    await button("G" + group + " " + name).click();
    await page.getByRole("region", { name: name + " audit G" + group }).waitFor();
    assert.equal(new URL(page.url()).hash, "#" + location + "/c/" + local.ids["c.app"]);
    await button("Back").click();
    await page.waitForURL("**/#/router");
    if (location) break;
    devices.reverse();
    await page.reload();
  }
});
