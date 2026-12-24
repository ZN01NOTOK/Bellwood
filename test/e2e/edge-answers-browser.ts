// Questions and permissions on the message box of the new desktop, with a real ledger behind the page. EDGE_SHOTS=<folder> keeps the pictures.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it, type TestContext } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { APP_APPROVAL_SETTLED_LABELS, askOf } from "../../src/shared/index.ts";
import { COMPUTER_USE, COMPUTER_USE_INVENTORY, COMPUTER_USE_PLUGIN_KEY } from "../sandbox-approval-fixture.ts";
import { seedScenario } from "../ui-polish/seed.ts";
import { startSideChatServer } from "./side-chat-server.ts";

const SETTLE_MS = 500;
const WIDE = { width: 1440, height: 900 };
const LONG = "I compared both stores over a month of traffic.\n\n- Memory answers in under a millisecond\n- The database needs a trip each time, about four";

const dir = mkdtempSync(join(tmpdir(), "edge-answers-"));
const shots = process.env.EDGE_SHOTS;
let server: Awaited<ReturnType<typeof startSideChatServer>>;
let browser: Browser;
let projects = 0;

before(async () => {
  const home = join(dir, "home");
  await seedScenario({ home, projectsDir: join(dir, "projects"), scenario: (s) => { s.pm("seed", "Seed", s.repo("seed")); } });
  server = await startSideChatServer(home, "darwin");
  browser = await chromium.launch();
  if (shots) mkdirSync(shots, { recursive: true });
});

after(async () => {
  await browser?.close();
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

interface Project {
  readonly pmId: number;
  readonly conversationId: number;
  ask(text: string, options?: string[], recommended?: string): number;
  say(text: string): void;
  /** What the ledger holds for that question. */
  outcome(itemId: number): string;
  worker(title: string): { id: number; conversationId: number };
  letIn(workerId: number, appName: string): void;
}

function project(name = `Billing ${++projects}`): Project {
  const { ledger } = server;
  const { pm, sessionId, conversationId } = ledger.createPm({ name, vendor: "codex", persona: "", defaultModel: null }) as unknown as { pm: { id: number }; sessionId: number; conversationId: number };
  const folder = join(dir, "projects", `edge-${projects}`);
  mkdirSync(folder, { recursive: true });
  ledger.hubCall(sessionId, "project.create", { folder });
  ledger.patchCapabilities({ kind: "pm", pmId: pm.id }, { set: { [COMPUTER_USE_PLUGIN_KEY]: true } });
  const view = () => ledger.snapshot().conversations.find((one) => one.conversation.kind === "pm" && one.conversation.pmId === pm.id)!;
  const id = conversationId ?? view().conversation.id;
  let said = 0;
  const asked = new Map<number, number>();
  const conversationOf = new Map<number, number>();
  return {
    pmId: pm.id, conversationId: id,
    ask(text, options, recommended) {
      const { item } = ledger.hubCall(sessionId, "ask", { text, ...(options && { options }), ...(recommended !== undefined && { recommended }) }).data;
      asked.set(item!.id, (item as { askMessageId: number }).askMessageId);
      return item!.id;
    },
    say: (text) => ledger.applyDriverEvent(sessionId, { type: "agent.text", uuid: `edge-${pm.id}-${++said}`, text, at: Date.now() }),
    outcome(itemId) {
      const ask = askOf(view().messages.find((message) => message.id === asked.get(itemId))!);
      return ask?.closed ? "closed" : ask?.answered ? ask.chosenOption ?? "answered" : "waiting";
    },
    worker(title) {
      const { worker } = ledger.hubCall(sessionId, "worker.start", { title, task: "Check the totals", vendor: "codex", noWorktree: true, noOuterSandbox: true, caps: "custom", allow: [COMPUTER_USE] },
        { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false }, capabilityInventory: COMPUTER_USE_INVENTORY } as never).data;
      conversationOf.set(worker.id, worker.workerConversationId);
      return { id: worker.id, conversationId: worker.workerConversationId };
    },
    letIn(workerId, appName) {
      const session = ledger.snapshot().sessions.find((one) => one.conversationId === conversationOf.get(workerId))!;
      void ledger.appApprovals!.request({ sessionId: session.sessionId, vendor: "codex", processKey: "p1", requestKey: "r1", capability: COMPUTER_USE, appId: `com.apple.${appName}`, appName, riskLevel: "low", warning: null }, new AbortController().signal);
    },
  };
}

async function open(t: TestContext, { conversationId }: Pick<Project, "conversationId">, { viewport = WIDE, theme = "light" as "light" | "dark" } = {}) {
  const context = await browser.newContext({ viewport, colorScheme: theme, deviceScaleFactor: 2 });
  t.after(() => context.close());
  await context.addInitScript(() => sessionStorage.setItem("agent-hub.desktopProgress.v1", "new"));
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
  });
  await page.goto(server.loginUrl);
  await page.goto(`${server.origin}/#/c/${conversationId}`);
  await page.getByRole("textbox", { name: "Message" }).waitFor();
  return { page, posts, answers: () => posts.filter((path) => /\/(?:resolve|decide|recheck|answer)$/.test(path)) };
}

const question = (page: Page) => page.getByRole("group", { name: "Question" });
const permission = (page: Page) => page.getByRole("group", { name: "Permission" });
const row = (page: Page, name: string) => question(page).getByRole("button", { name });
const shown = (page: Page, text: string) => question(page).filter({ hasText: text }).waitFor();
const settle = (page: Page) => page.waitForTimeout(SETTLE_MS + 60);
const shoot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`), animations: "disabled" });
};
const centre = async (page: Page, name: string) => {
  const box = (await row(page, name).boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2] as const;
};

void it("answers one question for two quick clicks, shows the choice in the chat and leaves the next one alone", async (t) => {
  const own = project();
  const [first, second] = [own.ask("How long is it cached?", ["One minute", "Ten minutes"], "Ten minutes"), own.ask("Where does it live?", ["In memory", "In the database"])];
  const { page, posts, answers } = await open(t, own);
  await shown(page, "How long is it cached?");
  assert.match(await question(page).innerText(), /1 \/ 2/);
  await settle(page);
  const [x, y] = await centre(page, "One minute");
  for (let click = 0; click < 6; click++) await page.mouse.click(x, y);
  await shown(page, "Where does it live?");
  await page.waitForTimeout(200);
  assert.deepEqual([own.outcome(first), own.outcome(second)], ["One minute", "waiting"]);
  assert.equal(answers().length, 1);
  assert.equal(posts.filter((path) => path.endsWith("/messages")).length, 0);
  await page.locator(".nc-log").getByText("One minute", { exact: true }).waitFor();
});

void it("lets a press that began before the change answer nothing, held with the pointer or on the keyboard", async (t) => {
  const own = project();
  const [first, second, third] = [own.ask("First?", ["Yes 1", "No 1"]), own.ask("Second?", ["Yes 2", "No 2"]), own.ask("Third?", ["Yes 3", "No 3"])];
  const { page, answers } = await open(t, own);
  await shown(page, "First?");
  await settle(page);
  await page.mouse.move(...await centre(page, "Yes 1"));
  await page.mouse.down();
  server.ledger.hubCall(server.ledger.snapshot().sessions.find((one) => one.conversationId === own.conversationId)!.sessionId, "ask.close", { itemId: first });
  await shown(page, "Second?");
  await settle(page);
  await page.mouse.up();
  await page.waitForTimeout(100);
  assert.deepEqual([own.outcome(second), answers().length], ["waiting", 0]);
  await row(page, "Yes 2").focus();
  await page.keyboard.down("Enter");
  for (let repeat = 0; repeat < 25; repeat++) {
    await page.keyboard.down("Enter");
    await page.waitForTimeout(30);
  }
  await page.keyboard.up("Enter");
  assert.deepEqual([own.outcome(second), own.outcome(third), answers().length], ["Yes 2", "waiting", 1]);
});

void it("says that someone else was faster, and keeps saying it under the pointer", async (t) => {
  const own = project();
  const [first, second] = [own.ask("First?", ["Yes 1", "No 1"]), own.ask("Second?", ["Yes 2", "No 2"])];
  const { page, answers } = await open(t, own);
  await shown(page, "First?");
  await settle(page);
  // Both answer at once, and the other one is first.
  await page.route("**/resolve", async (route) => {
    server.ledger.resolveRouterItem(first, { clientId: "elsewhere", optionIndex: 1 });
    await route.continue();
  });
  const at = await centre(page, "Yes 1");
  await page.mouse.click(...at);
  await shown(page, "Already answered");
  await page.unroute("**/resolve");
  await page.mouse.click(...at);
  await page.waitForTimeout(2_300);
  assert.match(await question(page).innerText(), /Already answered/);
  await shoot(page, "answered-elsewhere");
  await page.mouse.move(5, 5);
  await shown(page, "Second?");
  assert.deepEqual([own.outcome(first), own.outcome(second), answers().length], ["No 1", "waiting", 1]);
});

void it("keeps an answer that was not sent, sends it again on request, and does not repeat one whose reply was lost", async (t) => {
  const own = project();
  const [first, second] = [own.ask("First?", ["Yes 1", "No 1"]), own.ask("Second?", ["Yes 2", "No 2"])];
  const { page, answers } = await open(t, own);
  await shown(page, "First?");
  await settle(page);
  await page.route("**/resolve", (route) => route.abort());
  await row(page, "Yes 1").click();
  await page.getByRole("alert").filter({ hasText: "Not sent" }).waitFor();
  await shoot(page, "not-sent");
  assert.equal(own.outcome(first), "waiting");
  await page.unroute("**/resolve");
  await settle(page);
  await page.getByRole("button", { name: "Try again" }).click();
  await shown(page, "Second?");
  assert.equal(own.outcome(first), "Yes 1");
  await settle(page);
  await page.route("**/resolve", async (route) => {
    await route.fetch();
    await route.abort();
  });
  await row(page, "No 2").click();
  await question(page).waitFor({ state: "detached" });
  assert.deepEqual([own.outcome(second), answers().length], ["No 2", 3]);
  assert.equal(await page.getByRole("alert").count(), 0);
});

void it("folds with the cross and Escape, and Work opens it again with its message and the focus", async (t) => {
  const own = project();
  own.ask(`${LONG}\n\nWhere should it live?`, ["In memory", "In the database"]);
  for (let i = 0; i < 30; i++) own.say(`Line ${i}. ${LONG}`);
  const { page, answers } = await open(t, own);
  await shown(page, "Where should it live?");
  await settle(page);
  await page.getByRole("textbox", { name: "Message" }).fill("Half a sentence");
  await question(page).getByRole("button", { name: "Not now" }).click();
  await question(page).waitFor({ state: "detached" });
  if (await page.getByRole("region", { name: "Work" }).count() === 0) await page.getByRole("button", { name: "Work", exact: true }).click();
  const need = page.getByRole("region", { name: "Needs you" }).getByRole("button");
  for (let time = 0; time < 2; time++) {
    await need.click();
    await question(page).waitFor();
    assert.equal(await question(page).evaluate((node) => node === node.ownerDocument.activeElement), true);
    await page.locator(".nc-log").getByText("I compared both stores").first().waitFor();
    await page.waitForTimeout(400);
    assert.equal(await page.locator(".nc-log").getByText("I compared both stores").first().isVisible(), true);
    if (time === 0) await shoot(page, "opened-from-work");
    await page.keyboard.press("Escape");
    await question(page).waitFor({ state: "detached" });
    assert.equal(await need.evaluate((node) => node === node.ownerDocument.activeElement), true);
  }
  assert.equal(await page.getByRole("textbox", { name: "Message" }).inputValue(), "Half a sentence");
  assert.equal(answers().length, 0);
});

void it("gives a permission to the Worker that asked, once, and shows it in its own conversation too", async (t) => {
  const own = project();
  const builder = own.worker("Check the export");
  const other = own.worker("Check the totals");
  own.ask("How long is it cached?", ["One minute", "Ten minutes"]);
  const { page, answers } = await open(t, own);
  await permission(page).filter({ hasText: "Run this without the sandbox?" }).waitFor();
  await shoot(page, "sandbox");
  await page.goto(`${server.origin}/#/w/${builder.conversationId}`);
  const panel = page.locator(".nc-box-panel");
  await panel.getByRole("group", { name: "Permission" }).filter({ hasText: `Worker #${builder.id}` }).waitFor();
  await shoot(page, "sandbox-worker");
  await settle(page);
  const allow = panel.getByRole("button", { name: "Allow" });
  await allow.dblclick();
  await panel.getByRole("group", { name: "Permission" }).waitFor({ state: "detached" });
  const pending = () => (server.ledger.snapshot().pendingSandboxApprovals ?? []).filter(({ pmId }) => pmId === own.pmId).map(({ workerId }) => workerId);
  assert.deepEqual([pending(), answers().length], [[other.id], 1]);
  own.letIn(builder.id, "Safari");
  await page.goto(`${server.origin}/#/c/${own.conversationId}`);
  await settle(page);
  await permission(page).getByRole("button", { name: "Deny" }).click();
  await permission(page).filter({ hasText: "Let it control Safari for this run?" }).waitFor();
  await shoot(page, "app");
  await settle(page);
  await permission(page).getByRole("button", { name: "Deny" }).click();
  await shown(page, "How long is it cached?");
  await page.locator(".nc-log").getByText(APP_APPROVAL_SETTLED_LABELS.denied, { exact: true }).waitFor();
  assert.deepEqual([pending(), answers().length], [[], 3]);
});

void it("fits wide and narrow windows in light and dark", async (t) => {
  const own = project("Billing");
  own.say("The callback is idempotent now, and a second one changes nothing.");
  own.ask("The rates only change once a day.\n\nHow long should they be cached?", ["One minute", "Ten minutes", "Until the next day, and again whenever somebody changes a rate by hand in the settings of the project"], "Ten minutes");
  own.ask("Where should it live?", ["In memory", "In the database"]);
  const plain = project("Notes");
  plain.ask("What should the release notes say about refunds?");
  await Promise.all((["light", "dark"] as const).flatMap((theme) => ([["wide", WIDE], ["narrow", { width: 660, height: 800 }]] as const).map(async ([size, viewport]) => {
    const { page } = await open(t, own, { viewport, theme });
    await shown(page, "How long should they be cached?");
    await settle(page);
    const parts = question(page);
    assert.ok(await parts.evaluate((node) => (node as unknown as { scrollWidth: number; clientWidth: number }).scrollWidth <= (node as unknown as { clientWidth: number }).clientWidth));
    await shoot(page, `question-${size}-${theme}`);
    await page.goto(`${server.origin}/#/c/${plain.conversationId}`);
    await shown(page, "What should the release notes say");
    await shoot(page, `no-options-${size}-${theme}`);
  })));
});
