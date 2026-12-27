import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { API_PATHS, askOf, type WsServerMessage } from "../../src/shared/index.ts";
import { seedScenario } from "../ui-polish/seed.ts";
import { startSideChatServer } from "./side-chat-server.ts";

interface Ask { readonly project: string; readonly text: string; readonly answers: readonly string[] }
const BILLING: Ask = { project: "Billing", text: "Keep the old backups?", answers: ["Keep both copies", "Delete the old copy", "Delete both copies"] };
const LONGER: Ask = { project: "Billing", text: "Which export format should the nightly report use from now on, and should the old ones be converted too?", answers: ["CSV", "Parquet", "JSON", "Ask me later"] };
const ALIKE: Ask = { project: "Billing", text: "Keep the old invoices?", answers: BILLING.answers };
const WEBSITE: Ask = { project: "Website", text: "Publish the new landing page?", answers: ["Publish now", "Wait for review", "Drop it"] };
const NEWS: Ask = { project: "Newsletter", text: "Email all customers?", answers: ["Send", "Send tomorrow", "Do not send"] };
const DOCS: Ask = { project: "Docs", text: "Send the guide to everyone?", answers: ["Send", "Send tomorrow", "Do not send"] };
const PHONES: Ask = { project: "Mobile app", text: "Drop support for the oldest phones?", answers: ["Drop", "Keep one more year", "Ask again"] };
const PROJECTS = [BILLING, WEBSITE, NEWS, DOCS, PHONES].map(({ project }) => project);

const KEPT = "Keep the old backups? Keep both copies";
const WAITS = "Publish the new landing page? Wait for review";
const REPLY = Array.from({ length: 6 }, (_, i) => `Part ${i + 1}: the nightly export ran for every customer, the invoices are out and the backup of the old database is complete.`).join("\n\n");
const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

let browser: Browser;
let dir = "";
let ids: Record<string, number> = {};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "router-cards-"));
  ({ ids } = await seedScenario({ home: join(dir, "seed"), projectsDir: join(dir, "projects"), scenario(s) {
    for (const name of PROJECTS) {
      const pm = s.pm(name, name);
      s.ids[name] = pm.sessionId;
      s.ids[`${name}:conversation`] = pm.conversationId;
    }
  } }));
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

interface Point { readonly x: number; readonly y: number }
interface Setup { readonly latency?: number; readonly touch?: boolean; readonly watchReply?: boolean; readonly expectedRequests?: number }

async function watchRouterReply(page: Page, id: number) {
  await page.addInitScript(({ path, id, reply }) => {
    globalThis.WebSocket = class extends WebSocket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        if (!(this instanceof globalThis.WebSocket) || new URL(this.url).pathname !== path) return;
        // Register after the app's onmessage so a network frame alone cannot satisfy the hold.
        this.addEventListener("open", () => {
          this.addEventListener("message", (event) => {
            const message = JSON.parse(event.data) as WsServerMessage;
            if (message.type !== "router.command.updated") return;
            const { command } = message.data;
            if (command.id === id && command.status === "answered" && command.plan?.reply === reply) performance.mark("router-reply");
          });
        });
      }
    };
  }, { path: API_PATHS.ws, id, reply: REPLY });
}

/** A Router page with three questions, on a real ledger of its own. */
async function open({ latency = 80, touch = false, watchReply = false }: Setup) {
  const home = join(mkdtempSync(join(dir, "case-")), "home");
  cpSync(join(dir, "seed"), home, { recursive: true });
  let clock: number | null = null;
  const server = await startSideChatServer(home, undefined, () => clock ?? Date.now());
  const { ledger } = server;
  const add = (ask: Ask, at: number | null = null) => {
    clock = at;
    ledger.hubCall(ids[ask.project]!, "ask", { text: ask.text, options: [...ask.answers] });
    clock = null;
  };
  const elsewhere = new Set<string>();
  const answerElsewhere = (ask: Ask) => {
    const item = ledger.snapshot().router!.items.find((one) => one.kind === "decision" && one.status === "pending" && JSON.stringify(one).includes(ask.text));
    elsewhere.add(ask.text);
    ledger.resolveRouterItem(item!.id, { clientId: "elsewhere", optionIndex: 2 });
  };
  const asked = ledger.createRouterCommand({ clientId: "ask-router", inputText: "How is everything?", vendor: "claude", status: "planning" }).command;
  const reply = () => ledger.updateRouterCommand(asked.id, { status: "answered", plan: { intent: "answer", reply: REPLY, actions: [], track: "B" } });
  const stored = () => PROJECTS.flatMap((name) => ledger.snapshot().conversations.find(({ conversation }) => conversation.id === ids[`${name}:conversation`])!.messages.flatMap((message) => {
    const ask = askOf(message);
    return ask?.chosenOption && !elsewhere.has(message.text) ? [`${message.text} ${ask.chosenOption}`] : [];
  })).sort();
  const start = Date.now() - 60_000;
  [BILLING, WEBSITE, NEWS].forEach((ask, i) => add(ask, start + i * 1000));
  const context = await browser.newContext({ viewport: { width: 1000, height: 1400 }, hasTouch: touch, locale: "en-US" });
  const page = await context.newPage();
  if (watchReply) await watchRouterReply(page, asked.id);
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const net = { latency, failNext: false, requests: 0 };
  await page.route(/\/api\/(asks|router\/items)\/\d+\/(answer|resolve)$/, async (route) => {
    net.requests++;
    const { failNext } = net;
    net.failNext = false;
    await sleep(net.latency);
    await (failNext ? route.fulfill({ status: 403, json: { error: "forbidden" } }) : route.fallback()).catch(() => {});
  });
  await page.goto(server.loginUrl);
  await page.goto(`${server.origin}/#/router`);
  const card = (name: string) => page.getByRole("region", { name, exact: true });
  const answersOf = (name: string) => card(name).locator(".t-answer");
  await answersOf("Newsletter").nth(2).waitFor();
  if (touch) await page.touchscreen.tap(400, 20);
  await sleep(800);
  const press = (at: Point) => (touch ? page.touchscreen.tap(at.x, at.y) : page.mouse.click(at.x, at.y));
  const rest = async (name: string, i: number): Promise<Point> => {
    const box = (await answersOf(name).nth(i).boundingBox())!;
    const at = { x: box.x + 90, y: box.y + box.height / 2 };
    if (!touch) await page.mouse.move(at.x, at.y, { steps: 4 });
    await sleep(300);
    return at;
  };
  const close = async () => {
    await context.close();
    await server.stop();
    assert.deepEqual(errors, []);
  };
  return { page, net, add, reply, answerElsewhere, stored, card, answersOf, press, rest, close };
}
type Desk = Awaited<ReturnType<typeof open>>;

void it("reselecting a Router target preserves the insertion point through consecutive keystrokes", async () => {
  const { page, close } = await open({});
  try {
    const input = page.getByPlaceholder("Tell Router");
    await input.fill("@Bill");
    await page.getByRole("option", { name: "Billing", exact: true }).click();
    let expected = "Order 0007 @Billing";
    await input.fill(expected);
    await input.press("End");
    await page.getByRole("button", { name: "To Billing", exact: true }).click();
    await page.getByRole("option", { name: "Website", exact: true }).click();
    await page.getByRole("button", { name: "To Website", exact: true }).waitFor();
    assert.equal(await page.getByRole("option").count(), 0);
    for (const key of ["x", "y"]) {
      await page.keyboard.press(key);
      expected += key;
      const state = await input.evaluate((node) => {
        const { value, selectionStart, selectionEnd } = node as { value: string; selectionStart: number; selectionEnd: number };
        return [value, selectionStart, selectionEnd];
      });
      assert.deepEqual(state, [expected, expected.length, expected.length]);
    }
  } finally {
    await close();
  }
});

/** The first list is what was meant. A press without effect is allowed where the second one is given. */
function misclick(name: string, wanted: readonly string[], spared: readonly string[] | null, body: (desk: Desk) => Promise<void>, setup: Setup = {}): void {
  void it(name, async (t) => {
    const desk = await open(setup);
    try {
      await body(desk);
      await sleep(1300);
      const got = desk.stored();
      if (setup.expectedRequests !== undefined) assert.equal(desk.net.requests, setup.expectedRequests);
      if (spared && JSON.stringify(got) === JSON.stringify([...spared].sort())) t.diagnostic("no effect");
      else assert.deepEqual(got, [...wanted].sort());
    } finally {
      await desk.close();
    }
  });
}

/** Within half a second of a change a press may be dropped. After that it has to hit what was read. */
const sparedAt = (gap: number, spared: readonly string[]) => (gap < 500 ? spared : null);
/** A line arrives over the socket a moment after the ledger has it. */
const ARRIVES_MS = 250;

void describe("a press on the waiting cards answers what was read, or nothing", { concurrency: 4 }, () => {
  for (const latency of [80, 450]) {
    misclick(`double click, ${latency} ms away`, [KEPT], null, async ({ rest, press }) => {
      const at = await rest("Billing", 0);
      await press(at);
      await sleep(120);
      await press(at);
    }, { latency });
    misclick(`second click after it went, ${latency} ms away`, [KEPT], null, async ({ rest, press }) => {
      const at = await rest("Billing", 0);
      await press(at);
      await sleep(latency + 150);
      await press(at);
    }, { latency });
  }

  for (const touch of [false, true]) {
    misclick(`a second click just as the next question came${touch ? ", touch" : ""}`, [KEPT], null, async ({ add, card, rest, press }) => {
      add(ALIKE);
      await sleep(700);
      const at = await rest("Billing", 0);
      await press(at);
      await card("Billing").getByText(ALIKE.text).waitFor();
      await sleep(150);
      await press(at);
    }, { touch });
  }

  for (const touch of [false, true]) for (const gap of [100, 700, 1500, 2300, 2900]) {
    misclick(`the card above is answered elsewhere, ${gap} ms${touch ? ", touch" : ""}`, [WAITS], sparedAt(gap, []), async ({ answerElsewhere, card, rest, press }) => {
      const at = await rest("Website", 1);
      answerElsewhere(BILLING);
      await card("Billing").getByText("Already answered").waitFor();
      await sleep(gap);
      await press(at);
    }, { touch });
  }

  for (const gap of [100, 700]) {
    const arriving = (name: string, ask: Ask, at: number | null) => misclick(`${name}, ${gap} ms`, [WAITS], sparedAt(gap, []), async ({ add, rest, press }) => {
      const place = await rest("Website", 1);
      add(ask, at);
      await sleep(ARRIVES_MS + gap);
      await press(place);
    });
    arriving("a new question from another project", DOCS, null);
    arriving("an older question of a computer that comes back late", PHONES, Date.now() - 3_600_000);
    arriving("a second question of the project above", LONGER, Date.now() - 3_600_000);

    misclick(`the answer above fails while on the next, ${gap} ms`, [WAITS], sparedAt(gap, []), async ({ net, rest, press, card }) => {
      Object.assign(net, { latency: 900, failNext: true });
      await press(await rest("Billing", 0));
      const at = await rest("Website", 1);
      await card("Billing").getByRole("button", { name: "Try again" }).waitFor();
      await sleep(gap);
      await press(at);
    });
    misclick(`the own answer above arrives while on the next, ${gap} ms`, [KEPT, WAITS], sparedAt(gap, [KEPT]), async ({ net, rest, press }) => {
      net.latency = 700;
      await press(await rest("Billing", 0));
      const at = await rest("Website", 1);
      await sleep(400 + gap);
      await press(at);
    });
    misclick(`the own answer brings a longer question above, ${gap} ms`, [KEPT, WAITS], sparedAt(gap, [KEPT]), async ({ net, add, rest, press }) => {
      net.latency = 700;
      add(LONGER);
      await sleep(600);
      await press(await rest("Billing", 0));
      const at = await rest("Website", 1);
      await sleep(400 + gap);
      await press(at);
    });
  }

  for (const touch of [false, true]) for (const gap of [100, 700]) {
    misclick(`a reply of Router appears above, ${gap} ms${touch ? ", touch" : ""}`, [WAITS], sparedAt(gap, []), async ({ page, reply, card, rest, press }) => {
      reply();
      await page.getByText("Part 1").waitFor();
      await sleep(1500);
      // The text goes on until the mouse is in the card, so the place is only known then.
      if (!touch) await rest("Website", 1);
      const before = await rest("Website", 1);
      const isPlaying = async () => (await page.getByText("Writing", { exact: true }).count()) === 1;
      assert.equal(await isPlaying(), !touch);
      await sleep(gap);
      const now = (await card("Website").locator(".t-answer").nth(1).boundingBox())!;
      assert.ok(Math.abs(now.y + now.height / 2 - before.y) < 1, "the card moved under the pointer");
      assert.equal(await isPlaying(), !touch);
      await press(before);
    }, { touch });
  }

  misclick("a reply waits through touch release and the subsequent click", [WAITS], null, async ({ page, rest, reply, answersOf, net }) => {
    const at = await rest("Website", 1);
    const target = answersOf("Website").nth(1);
    const before = await target.boundingBox();
    const positions = await target.evaluateHandle((button) => {
      const boxes: { x: number; y: number; width: number; height: number }[] = [];
      // The document click handler can already expand the reply before the click reaches the button.
      for (const type of ["pointerup", "click"]) {
        button.ownerDocument.defaultView!.addEventListener(type, (event: Event) => {
          if (!event.composedPath().includes(button)) return;
          const { x, y, width, height } = button.getBoundingClientRect();
          boxes.push({ x, y, width, height });
        }, { capture: true, once: true });
      }
      return boxes;
    });
    const session = await page.context().newCDPSession(page);
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
    reply();
    await page.waitForFunction(() => performance.getEntriesByName("router-reply").length > 0);
    await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
    assert.equal(net.requests, 0);
    assert.deepEqual(await target.boundingBox(), before);
    assert.equal(await page.getByText("Part 1").count(), 0);
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.getByText("Part 1").waitFor();
    assert.deepEqual(await positions.jsonValue(), [before, before]);
  }, { touch: true, watchReply: true, expectedRequests: 1 });

  misclick("Enter is held down and the next question has the same answers", [KEPT], null, async ({ page, add, answersOf, card }) => {
    add(ALIKE);
    await sleep(700);
    await answersOf("Billing").nth(0).focus();
    for (let i = 0; i < 45; i++) {
      await page.keyboard.down("Enter");
      await sleep(33);
    }
    await page.keyboard.up("Enter");
    await card("Billing").getByText(ALIKE.text).waitFor();
  });

  misclick("the list settles after the pointer left", [KEPT], null, async ({ page, rest, press, card }) => {
    await press(await rest("Billing", 0));
    await sleep(400);
    await page.mouse.move(400, 20);
    await sleep(1000);
    assert.equal(await card("Billing").count(), 1);
    await sleep(2200);
    assert.equal(await card("Billing").count(), 0);
    assert.equal(await card("Website").count(), 1);
  });

  /** The same card on the message box of its project, in this window or in another one. */
  const boxOf = (page: Page) => page.getByRole("group", { name: "Question", exact: true });

  misclick("the same card in its project takes no other answer while Router sends", [KEPT], null, async ({ page, net, card, rest, press }) => {
    net.latency = 2500;
    await press(await rest("Billing", 0));
    await card("Billing").getByRole("button", { name: "Billing", exact: true }).click();
    await boxOf(page).getByRole("img", { name: "Sending" }).waitFor();
    await sleep(700);
    assert.equal(await boxOf(page).locator('.t-answer[aria-disabled="true"]').count(), 3);
    await boxOf(page).locator(".t-answer").nth(1).click({ force: true });
    await boxOf(page).waitFor({ state: "detached" });
    await page.goBack();
    await card("Website").waitFor();
    assert.equal(await card("Billing").count(), 0);
  });

  const inProject = async (page: Page) => {
    const other = await page.context().newPage();
    await other.goto(`${new URL(page.url()).origin}/#/c/${ids["Billing:conversation"]}`);
    await boxOf(other).locator(".t-answer").nth(2).waitFor();
    await sleep(700);
    return other;
  };
  misclick("the same card in another window is over as soon as Router has answered", [KEPT], null, async ({ page, rest, press }) => {
    const other = await inProject(page);
    await page.bringToFront();
    await press(await rest("Billing", 0));
    await boxOf(other).getByText("Already answered").waitFor({ timeout: 1500 });
    await boxOf(other).locator(".t-answer").nth(1).click({ force: true });
    await other.mouse.move(400, 20);
    await boxOf(other).waitFor({ state: "detached" });
  });
  misclick("the card in Router is over as soon as another window has answered", [KEPT], null, async ({ page, card }) => {
    const other = await inProject(page);
    await boxOf(other).locator(".t-answer").nth(0).click();
    await card("Billing").getByText("Already answered").waitFor({ timeout: 1500 });
  });
  misclick("two windows answer at once and only the first one counts", ["Keep the old backups? Delete the old copy"], null, async ({ page, net, card, rest, press }) => {
    const other = await inProject(page);
    net.latency = 900;
    await page.bringToFront();
    await press(await rest("Billing", 0));
    await boxOf(other).locator(".t-answer").nth(1).click();
    await card("Billing").getByText("Already answered").waitFor();
  });

  for (const [label, next] of [["the same answers", ALIKE], ["other answers", LONGER]] as const) for (const latency of [80, 450]) {
    misclick(`a second press is held while a question with ${label} comes, ${latency} ms away`, [KEPT], null, async ({ page, add, rest, press }) => {
      add(next);
      await sleep(700);
      await press(await rest("Billing", 0));
      await sleep(40);
      await page.mouse.down();
      await sleep(latency + 900);
      await page.mouse.up();
    }, { latency });
  }
});
