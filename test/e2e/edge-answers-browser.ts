// Questions and permissions on the message box of the new desktop, with a real ledger behind the page. EDGE_SHOTS=<folder> keeps the pictures.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, before, it, type TestContext } from "node:test";
import { chromium, webkit, type Browser, type Page } from "playwright";
import { APP_APPROVAL_SETTLED_LABELS, askOf } from "../../src/shared/index.ts";
import { COMPUTER_USE, COMPUTER_USE_INVENTORY, COMPUTER_USE_PLUGIN_KEY } from "../sandbox-approval-fixture.ts";
import { seedScenario } from "../ui-polish/seed.ts";
import { waitUntil } from "./harness.ts";
import { verifyMessagePaint } from "./message-paint.ts";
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
  /** The words that came with the answer. */
  note(itemId: number): string;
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
      const ask = askOf(ledger.getMessage(asked.get(itemId)!)!);
      return ask?.closed ? "closed" : ask?.answered ? ask.chosenOption ?? "answered" : "waiting";
    },
    note: (itemId) => askOf(ledger.getMessage(asked.get(itemId)!)!)?.answerNote ?? "",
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

async function open(t: TestContext, { conversationId }: Pick<Project, "conversationId">, { viewport = WIDE, theme = "light" as "light" | "dark", touch = false } = {}, engine = browser) {
  const context = await engine.newContext({ viewport, colorScheme: theme, deviceScaleFactor: 2, hasTouch: touch });
  t.after(() => context.close());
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

void it("repaints the full placeholder after sending a short message", async (t) => {
  const own = project("agent-hub");
  own.say("Ready.");
  const { page } = await open(t, own);
  await page.getByText("Ready.", { exact: true }).waitFor();
  await verifyMessagePaint(page);
  await waitUntil("short message in the project ledger", () => {
    const chat = server.ledger.snapshot().conversations.find(view => view.conversation.id === own.conversationId);
    return chat?.messages.find(message => message.sender === "user" && message.text === "hi");
  });
});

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
  if (await page.getByRole("region", { name: "Work" }).count() === 0) await page.getByRole("button", { name: "Show side panel", exact: true }).click();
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

const field = (page: Page) => page.getByRole("textbox", { name: "Message" });
const send = (page: Page, name: "Send" | "Reply" | "Sending") => page.getByRole("button", { name, exact: true });
const placeholder = (page: Page) => field(page).getAttribute("placeholder");
const messages = (posts: readonly string[]) => posts.filter((path) => path.endsWith("/messages")).length;

for (const engine of [webkit, chromium]) void it(`takes one touch per desktop send and answer in ${engine.name()}`, async (t) => {
  const driver = engine === chromium ? browser : await engine.launch();
  if (driver !== browser) t.after(() => driver.close());
  const own = project();
  const { page, posts, answers } = await open(t, own, { viewport: { width: 1280, height: 800 }, touch: true }, driver);
  await field(page).fill("Checking");
  await settle(page);
  await send(page, "Send").tap();
  await waitUntil("touch message", () => server.ledger.snapshot().conversations.find(c => c.conversation.id === own.conversationId)
    ?.messages.find(m => m.sender === "user" && m.text === "Checking"));
  const first = own.ask("Choose one", ["Orange", "Green"]);
  const second = own.ask("Choose another", ["Orange", "Green"]);
  await shown(page, "Choose one");
  await settle(page);
  // Interrupt the real tap before the browser delivers its click.
  await page.evaluate(`document.addEventListener("pointerup", event => {
    event.target.dispatchEvent(new PointerEvent("pointercancel", {
      bubbles: true, pointerId: event.pointerId, pointerType: event.pointerType
    }));
  }, { once: true })`);
  await row(page, "Green").tap();
  await settle(page);
  assert.deepEqual([answers().length, own.outcome(first)], [0, "waiting"]);
  await row(page, "Orange").tap();
  await shown(page, "Choose another");
  await settle(page);
  assert.deepEqual([own.outcome(first), own.outcome(second)], ["Orange", "waiting"]);
  await field(page).fill("Blue");
  await send(page, "Reply").tap();
  await waitUntil("touch reply", () => own.note(second) === "Blue" || undefined);
  assert.deepEqual([messages(posts), answers().length], [1, 2]);
});

for (const theme of ["light", "dark"] as const) void it(`takes what is written as the answer to the question that shows (${theme})`, async (t) => {
  const own = project();
  own.say("The callback is idempotent now, and a second one changes nothing.");
  const [first, second] = [own.ask("How long is it cached?", ["One minute", "Ten minutes"], "Ten minutes"), own.ask("Where does it live?", ["In memory", "In the database"])];
  const { page, posts, answers } = await open(t, own, { theme });
  const own1 = page.locator(".nc-log").getByText("About an hour, and less for refunds", { exact: true });
  await shown(page, "How long is it cached?");
  await settle(page);
  assert.equal(await placeholder(page), "Reply to this question");
  await shoot(page, `1-two-questions-${theme}`);
  await field(page).fill("About an hour, and less for refunds");
  await send(page, "Reply").waitFor();
  await shoot(page, `2-typed-answer-${theme}`);
  await page.route("**/resolve", (route) => route.abort());
  await field(page).press("Enter");
  await page.getByRole("alert").filter({ hasText: "Not sent" }).waitFor();
  assert.deepEqual([await field(page).inputValue(), own.outcome(first)], ["About an hour, and less for refunds", "waiting"]);
  await shoot(page, `3-not-sent-${theme}`);
  await page.unroute("**/resolve");
  await settle(page);
  await page.getByRole("button", { name: "Try again" }).click();
  await shown(page, "Where does it live?");
  assert.deepEqual([own.note(first), own.outcome(second), await field(page).inputValue()], ["About an hour, and less for refunds", "waiting", ""]);
  await own1.waitFor();
  assert.equal(await own1.count(), 1);
  await shoot(page, `4-answered-next-${theme}`);
  own.ask("Who may change it?", ["Everybody", "Admins"]);
  await question(page).filter({ hasText: "1 / 2" }).waitFor();
  await settle(page);
  await page.getByRole("button", { name: "Next question" }).click();
  await shown(page, "Who may change it?");
  await settle(page);
  await field(page).click();
  await page.keyboard.type("Admins and the owner");
  await shoot(page, `5-second-by-arrow-${theme}`);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await shown(page, "Where does it live?");
  assert.equal(own.outcome(second), "waiting");
  assert.deepEqual([answers().length, messages(posts)], [3, 0]);
});

for (const theme of ["light", "dark"] as const) void it(`closes all questions with one cross, and opens one alone from Work (${theme})`, async (t) => {
  const own = project();
  own.say("The callback is idempotent now, and a second one changes nothing.");
  const [first, second] = [own.ask("How long is it cached?", ["One minute", "Ten minutes"]), own.ask("Where does it live?", ["In memory", "In the database"])];
  const { page, posts } = await open(t, own, { theme });
  await shown(page, "How long is it cached?");
  await settle(page);
  await question(page).getByRole("button", { name: "Not now" }).click();
  await question(page).waitFor({ state: "detached" });
  assert.match((await placeholder(page))!, /^Message Billing/);
  if (await page.getByRole("region", { name: "Work" }).count() === 0) await page.getByRole("button", { name: "Show side panel", exact: true }).click();
  const needs = page.getByRole("region", { name: "Needs you" }).getByRole("button");
  await needs.nth(1).waitFor();
  assert.equal(await needs.count(), 2);
  await shoot(page, `6-all-closed-${theme}`);
  await needs.filter({ hasText: "Where does it live?" }).click();
  await shown(page, "Where does it live?");
  assert.equal(await page.getByRole("button", { name: "Previous question" }).count(), 0);
  await settle(page);
  await shoot(page, `7-one-from-work-${theme}`);
  await field(page).click();
  await page.keyboard.type("In memory, for now");
  await page.keyboard.press("Enter");
  await question(page).waitFor({ state: "detached" });
  await page.waitForTimeout(200);
  assert.deepEqual([own.note(second), own.outcome(first), messages(posts)], ["In memory, for now", "waiting", 0]);
  assert.match((await placeholder(page))!, /^Message Billing/);
});

for (const theme of ["light", "dark"] as const) void it(`keeps a message that was begun before the question (${theme})`, async (t) => {
  const own = project();
  own.say("The callback is idempotent now, and a second one changes nothing.");
  const { page, posts, answers } = await open(t, own, { theme });
  await field(page).click();
  await page.keyboard.type("Please also check ");
  const asked = own.ask("How long is it cached?", ["One minute", "Ten minutes"]);
  await shown(page, "How long is it cached?");
  await settle(page);
  await page.keyboard.type("the export");
  await send(page, "Send").waitFor();
  await shoot(page, `8-came-while-typing-${theme}`);
  await page.keyboard.press("Enter");
  await page.locator(".nc-log").getByText("Please also check the export").waitFor();
  assert.deepEqual([messages(posts), answers().length, own.outcome(asked), await placeholder(page)], [1, 0, "waiting", "Reply to this question"]);
  await field(page).fill("One");
  await field(page).press("ControlOrMeta+a");
  await page.keyboard.type("x".repeat(3));
  await send(page, "Reply").waitFor();
  await field(page).fill("x".repeat(2_001));
  await page.getByRole("alert").filter({ hasText: "This reply is too long" }).waitFor();
  await shoot(page, `10-too-long-${theme}`);
  await field(page).fill("x".repeat(2_000));
  await shown(page, "How long is it cached?");
});

for (const theme of ["light", "dark"] as const) void it(`shows an answer to an old question at the end of the conversation, once (${theme})`, async (t) => {
  const own = project();
  const [first, second, third] = [own.ask("Which day do we move the invoices?", ["Friday", "Monday"]), own.ask("Do we keep the old totals?", ["Keep them", "Drop them"]), own.ask("Who tells the shops?", ["Support", "Sales"])];
  for (let i = 1; i <= 40; i++) {
    if (i % 4 === 0) server.ledger.postUserMessage({ conversationId: own.conversationId, clientId: `later-${i}`, text: `And what about batch ${i}?` });
    else own.say(`Batch ${i} is through. The totals match, and nothing was sent twice.`);
  }
  const { page } = await open(t, own, { theme });
  const log = page.getByRole("log");
  const mine = (text: string) => log.locator(".t-own").filter({ hasText: text });
  const isInView = async (text: string) => {
    const [box, view] = [await mine(text).boundingBox(), await log.boundingBox()];
    return box !== null && view !== null && box.y >= view.y && box.y + box.height <= view.y + view.height;
  };
  /** The most copies of these words that any frame showed since. */
  const watch = async (text: string) => {
    await page.evaluate(`(() => {
      const seen = window.seen = { most: 0 };
      const look = () => {
        seen.most = Math.max(seen.most, [...document.querySelectorAll(".t-own")].filter((el) => el.textContent.includes(${JSON.stringify(text)})).length);
        requestAnimationFrame(look);
      };
      look();
    })()`);
    return () => page.evaluate<number>("window.seen.most");
  };
  const up = async (by: number) => {
    await log.hover();
    await page.mouse.wheel(0, -by);
    await page.waitForTimeout(150);
  };

  await shown(page, "Which day do we move the invoices?");
  await settle(page);
  await up(500);
  const typed = await watch("Next Tuesday, after the audit");
  await field(page).fill("Next Tuesday, after the audit");
  await field(page).press("Enter");
  await shown(page, "Do we keep the old totals?");
  await mine("Next Tuesday, after the audit").waitFor();
  await page.waitForTimeout(300);
  assert.deepEqual([own.note(first), await isInView("Next Tuesday, after the audit"), await typed()], ["Next Tuesday, after the audit", true, 1]);
  await shoot(page, `11-old-typed-${theme}`);

  await up(500);
  const clicked = await watch("Keep them");
  await settle(page);
  await row(page, "Keep them").click();
  await shown(page, "Who tells the shops?");
  await mine("Keep them").waitFor();
  await page.waitForTimeout(300);
  assert.deepEqual([own.outcome(second), await isInView("Keep them"), await clicked()], ["Keep them", true, 1]);
  await shoot(page, `12-old-clicked-${theme}`);

  await up(500);
  const before = await log.evaluate((el) => el.scrollTop);
  server.ledger.resolveRouterItem(third, { clientId: "elsewhere", optionIndex: 0, note: "By mail" });
  await question(page).waitFor({ state: "detached" });
  assert.equal(await log.evaluate((el) => el.scrollTop), before);
  await page.getByRole("button", { name: "Scroll to bottom" }).click();
  await mine("By mail").waitFor();
  assert.equal(await log.getByText("Router 拍板").count(), 0);
  await shoot(page, `13-all-three-${theme}`);

  await page.reload();
  await mine("By mail").waitFor();
  assert.deepEqual([await mine("Next Tuesday").count(), await mine("Keep them").count()], [1, 1]);
  const top = log.getByText("Which day do we move the invoices?");
  for (let i = 0; i < 40 && !((await top.count()) > 0 && (await log.evaluate((el) => el.scrollTop)) === 0); i++) await up(700);
  await page.waitForTimeout(300);
  assert.deepEqual([(await top.boundingBox())!.y > 0, await mine("Next Tuesday").count(), await mine("Keep them").count(), await mine("By mail").count()], [true, 0, 0, 0]);
  await shoot(page, `14-old-questions-${theme}`);
});

void it("answers the question that was picked in Router, also after all were closed in the project", async (t) => {
  const own = project();
  const [first, second] = [own.ask("Which name should the report have?"), own.ask("And which color?")];
  const { page, posts } = await open(t, own);
  await shown(page, "Which name should the report have?");
  await settle(page);
  await question(page).getByRole("button", { name: "Not now" }).click();
  await question(page).waitFor({ state: "detached" });
  await page.goto(`${server.origin}/#/router`);
  const card = page.getByRole("region", { name: "Router" }).getByRole("region", { name: `Billing ${projects}`, exact: true });
  await card.getByText("Which name should the report have?").waitFor();
  await settle(page);
  await card.getByRole("button", { name: "Next question" }).click();
  await card.getByText("And which color?").waitFor();
  await settle(page);
  await card.getByRole("button", { name: `Reply in Billing ${projects}` }).click();
  await shown(page, "And which color?");
  await settle(page);
  await shoot(page, "15-picked-in-router");
  await field(page).click();
  await page.keyboard.type("Blue");
  await page.keyboard.press("Enter");
  await question(page).waitFor({ state: "detached" });
  await page.locator(".nc-log .t-own").filter({ hasText: "Blue" }).waitFor();
  assert.deepEqual([own.note(second), own.outcome(first), messages(posts)], ["Blue", "waiting", 0]);
});

void it("sends what stayed in the box after the cross as a message, also under a question asked later", async (t) => {
  const own = project();
  const first = own.ask("How long is it cached?", ["One minute", "Ten minutes"]);
  const { page, posts, answers } = await open(t, own);
  await shown(page, "How long is it cached?");
  await settle(page);
  await field(page).click();
  await page.keyboard.type("Look at the export");
  await send(page, "Reply").waitFor();
  await question(page).getByRole("button", { name: "Not now" }).click();
  await send(page, "Send").waitFor();
  const second = own.ask("Where does it live?", ["In memory", "In the database"]);
  await shown(page, "Where does it live?");
  await settle(page);
  await field(page).click();
  await page.keyboard.type(" first");
  await send(page, "Send").waitFor();
  await shoot(page, "16-message-after-cross");
  await page.keyboard.press("Enter");
  await page.locator(".nc-log .t-own").filter({ hasText: "Look at the export first" }).waitFor();
  assert.deepEqual([messages(posts), answers().length, own.outcome(first), own.outcome(second)], [1, 0, "waiting", "waiting"]);
  assert.equal(await placeholder(page), "Reply to this question");
});

void it("leaves old history for an answer or a message from here, and stays there for an answer from elsewhere", async (t) => {
  const own = project();
  const old = [own.ask("Which day do we move the invoices?", ["Friday", "Monday"]), own.ask("Do we keep the old totals?"), own.ask("Who tells the shops?")];
  for (let i = 1; i <= 260; i++) own.say(`Batch ${i} is through.`);
  const { page } = await open(t, own);
  const log = page.getByRole("log");
  const end = log.getByText("Batch 260 is through.", { exact: true });
  const mine = (text: string) => log.locator(".t-own").filter({ hasText: text });
  await end.waitFor();
  if (await page.getByRole("region", { name: "Work" }).count() === 0) await page.getByRole("button", { name: "Show side panel", exact: true }).click();
  const pick = async (name: string) => {
    await page.getByRole("region", { name: "Needs you" }).getByRole("button").filter({ hasText: name }).click();
    await shown(page, name);
    await log.getByText(name).waitFor();
    await end.waitFor({ state: "detached" });
    await settle(page);
  };
  const isAtEnd = () => log.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 2);

  await pick("Do we keep the old totals?");
  await shoot(page, "17-old-history");
  const place = async () => (await log.getByText("Do we keep the old totals?").boundingBox())!.y;
  const before = await place();
  server.ledger.resolveRouterItem(old[2]!, { clientId: "elsewhere", note: "Support does" });
  await mine("Support does").waitFor();
  await page.waitForTimeout(400);
  assert.deepEqual([await place(), await end.count()], [before, 0]);
  await field(page).click();
  await page.keyboard.type("Drop them");
  await page.keyboard.press("Enter");
  await mine("Drop them").waitFor();
  await page.waitForTimeout(300);
  assert.deepEqual([own.note(old[1]!), await isAtEnd(), await mine("Support does").count()], ["Drop them", true, 1]);
  await shoot(page, "18-back-at-the-end");

  await pick("Which day do we move the invoices?");
  await question(page).getByRole("button", { name: "Not now" }).click();
  await field(page).click();
  await page.keyboard.type("Anything else?");
  await settle(page);
  await page.keyboard.press("Enter");
  await mine("Anything else?").waitFor();
  await page.waitForTimeout(300);
  assert.deepEqual([own.outcome(old[0]!), await isAtEnd()], ["waiting", true]);
});

const TEXT_FILE = { name: "rates.txt", mimeType: "text/plain", buffer: Buffer.from("one") };
async function choose(page: Page, ...files: { name: string; mimeType: string; buffer: Buffer }[]) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add files" }).click();
  await (await chooser).setFiles(files);
  await page.getByRole("list", { name: "Files to send" }).waitFor();
}
/** The files that the answer names, which have to be on the computer. */
const named = (note: string) => [...note.matchAll(/^- `(.+)`$/gmu)].map(([, path]) => {
  assert.ok(existsSync(path!), path);
  return basename(path!);
});

for (const theme of ["light", "dark"] as const) void it(`answers with words, a picture and a file, and shows them as in a message (${theme})`, async (t) => {
  const own = project();
  const [first, second] = [own.ask("What does it look like now?", ["As before", "Broken"]), own.ask("Which rates do we use?")];
  const { page, posts, answers } = await open(t, own, { theme });
  await shown(page, "What does it look like now?");
  await settle(page);
  await field(page).click();
  await page.keyboard.type("Like this");
  await choose(page, { name: "Screen shot 1.png", mimeType: "image/png", buffer: await page.screenshot() });
  await send(page, "Reply").waitFor();
  await shoot(page, `19-answer-with-picture-${theme}`);
  await field(page).press("Enter");
  await shown(page, "Which rates do we use?");
  const log = page.getByRole("log");
  await log.getByRole("img", { name: "Screen shot 1.png" }).waitFor();
  await log.locator(".t-own").getByText("Like this", { exact: true }).waitFor();
  assert.deepEqual([named(own.note(first)), own.outcome(second), messages(posts), answers().length], [["Screen shot 1.png"], "waiting", 0, 1]);
  assert.equal(await page.getByRole("list", { name: "Files to send" }).count(), 0);
  await settle(page);
  await field(page).click();
  await page.keyboard.type("These");
  await choose(page, TEXT_FILE);
  await field(page).press("Enter");
  await question(page).waitFor({ state: "detached" });
  await log.getByRole("button", { name: /rates\.txt/ }).waitFor();
  await page.waitForTimeout(300);
  await shoot(page, `20-answers-with-files-${theme}`);
  assert.deepEqual([named(own.note(second)), messages(posts), answers().length], [["rates.txt"], 0, 2]);
  assert.doesNotMatch(await log.innerText(), /uploads|\/home|用户随消息/);
  await log.getByRole("img", { name: "Screen shot 1.png" }).click();
  await page.getByRole("dialog").getByRole("img", { name: "Screen shot 1.png" }).waitFor();
});

void it("answers with a file alone, and uploads it anew for another try unless the answer may have arrived", async (t) => {
  const own = project();
  const [first, second] = [own.ask("Which rates do we use?"), own.ask("And after that?")];
  const { page, posts, answers } = await open(t, own);
  let note = "";
  page.on("request", (request) => { if (request.url().endsWith("/resolve")) note = (request.postDataJSON() as { note: string }).note; });
  const uploads = () => posts.filter((path) => path.endsWith("/uploads")).length;
  const staged = page.getByRole("list", { name: "Files to send" });
  await shown(page, "Which rates do we use?");
  await settle(page);
  await choose(page, TEXT_FILE);
  await send(page, "Reply").waitFor();
  await page.route("**/uploads?**", (route) => route.fulfill({ status: 500, json: { error: { code: "internal", message: "Disk full" } } }));
  await field(page).press("Enter");
  await page.getByRole("alert").filter({ hasText: "Couldn’t upload rates.txt" }).waitFor();
  await shoot(page, "21-upload-failed");
  assert.deepEqual([uploads(), answers().length, await staged.count()], [1, 0, 1]);
  await page.unroute("**/uploads?**");
  await page.route("**/resolve", (route) => route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Busy" } } }));
  await settle(page);
  await page.getByRole("button", { name: "Try again" }).click();
  await page.getByRole("alert").filter({ hasText: "Not sent" }).waitFor();
  assert.deepEqual([uploads(), named(note)], [2, ["rates.txt"]]);
  // The computer cleans up what it was given long ago.
  const old = /^- `(.+)`$/mu.exec(note)![1]!;
  assert.ok(old.startsWith(dir));
  rmSync(dirname(old), { recursive: true });
  await page.unroute("**/resolve");
  await page.route("**/resolve", (route) => route.abort());
  await settle(page);
  await Promise.all([page.waitForRequest("**/resolve"), page.getByRole("button", { name: "Try again" }).click()]);
  await page.getByRole("alert").filter({ hasText: "Not sent" }).waitFor();
  await shoot(page, "22-answer-failed");
  assert.deepEqual([uploads(), answers().length, await staged.count(), own.outcome(first)], [3, 2, 1, "waiting"]);
  await page.unroute("**/resolve");
  await settle(page);
  await page.getByRole("button", { name: "Try again" }).click();
  await shown(page, "And after that?");
  await staged.waitFor({ state: "detached" });
  await page.getByRole("log").getByRole("button", { name: /rates\.txt/ }).waitFor();
  assert.deepEqual([uploads(), answers().length, named(own.note(first)), own.outcome(second), messages(posts)], [3, 3, ["rates.txt"], "waiting", 0]);
  await shoot(page, "23-file-alone");
});

void it("sends a refused answer with a file from Router on to its box, and what arrives names the new upload", async (t) => {
  const own = project();
  const item = own.ask("Which rates do we use?", ["Old", "New"]);
  const { page, posts, answers } = await open(t, own);
  let refused = "";
  await page.route("**/resolve", (route) => {
    refused = (route.request().postDataJSON() as { note: string }).note;
    return route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Busy" } } });
  });
  await shown(page, "Which rates do we use?");
  await settle(page);
  await choose(page, TEXT_FILE);
  await send(page, "Reply").waitFor();
  await field(page).press("Enter");
  await page.getByRole("alert").filter({ hasText: "Not sent" }).waitFor();
  const old = /^- `(.+)`$/mu.exec(refused)![1]!;
  assert.ok(old.startsWith(dir));
  rmSync(dirname(old), { recursive: true });
  await page.unroute("**/resolve");
  await page.goto(`${server.origin}/#/router`);
  const card = page.getByRole("region", { name: "Router" }).getByRole("region", { name: `Billing ${projects}`, exact: true });
  await card.getByRole("alert").filter({ hasText: "Not sent" }).waitFor();
  assert.equal(await card.getByRole("button", { name: "Try again" }).count(), 0);
  await settle(page);
  await card.scrollIntoViewIfNeeded();
  await shoot(page, "24-refused-file-in-router");
  await card.getByRole("button", { name: `Reply in Billing ${projects}` }).click();
  await page.getByRole("list", { name: "Files to send" }).waitFor();
  assert.equal(answers().length, 1);
  await settle(page);
  await shoot(page, "25-refused-file-in-box");
  await page.getByRole("button", { name: "Try again" }).click();
  await question(page).waitFor({ state: "detached" });
  await page.getByRole("log").getByRole("button", { name: /rates\.txt/ }).waitFor();
  const uploads = posts.filter((path) => path.endsWith("/uploads")).length;
  assert.deepEqual([uploads, answers().length, named(own.note(item)), messages(posts)], [2, 2, ["rates.txt"], 0]);
  assert.ok(!own.note(item).includes(old));
});
