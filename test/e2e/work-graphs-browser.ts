import assert from "node:assert/strict";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { Browser, Locator, Page, WebSocketRoute } from "playwright";
import { SETTLE_MS } from "../../src/web/limits.ts";
import { seedScenario, workerReport } from "../ui-polish/seed.ts";
import { startSideChatServer } from "./side-chat-server.ts";

/** A graph with a step in each state, one that has finished its steps, and one that holds the slot another step waits for. */
export async function seedGraphs(dir: string) {
  const home = join(dir, "home");
  const { ids } = await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const pm = s.pm("graphs", "Data tools", s.repo("graphs"));
    s.ids.session = pm.sessionId;
    s.turn(pm, "Please prepare release 2.4", ["I’ll take it step by step."]);
    const create = (title: string, steps: object[]) => s.ledger.hubCall(pm.sessionId, "graph.create", { specJson: JSON.stringify({ title, steps }) }).data.graph.id;
    const holder = create("Nightly soak", [{ key: "soak", title: "Soak the staging server", brief: "Run it overnight", slot: "staging" }]);
    const graph = create("Release 2.4", [
      { key: "scope", title: "Agree on the scope" },
      { key: "shots", title: "Update the screenshots", deps: ["scope"] },
      { key: "build", title: "Build the installer", deps: ["scope"] },
      { key: "check", title: "Check the upgrade path", deps: ["scope"] },
      { key: "notes", title: "Approve the release notes", deps: ["scope"] },
      { key: "stage", title: "Try it on staging", brief: "Install and open it", slot: "staging", deps: ["scope"] },
      { key: "publish", title: "Publish to every channel", deps: ["build", "check", "notes", "stage"] },
    ]);
    const call = (name: "graph.done" | "graph.skip", nodeKey: string) => name === "graph.done"
      ? s.ledger.hubCall(pm.sessionId, name, { graphId: graph, nodeKey, summary: "Agreed" })
      : s.ledger.hubCall(pm.sessionId, name, { graphId: graph, nodeKey, reason: "Nothing changed" });
    call("graph.done", "scope");
    call("graph.skip", "shots");
    const first = s.worker(pm, "build", "Build with the old toolchain", "Build it", workerReport("有问题", "The toolchain is gone"));
    s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: first.id });
    const second = s.ledger.hubCall(pm.sessionId, "worker.start", { graphId: graph, node: "build", title: "Build with the new toolchain", task: "Build it", noWorktree: true }).data.worker;
    const check = s.worker(pm, "check", "Check upgrades from 2.3", "Upgrade it", workerReport("有问题", "2.3 does not start"));
    s.ledger.hubCall(pm.sessionId, "worker.end", { workerId: check.id });
    s.ledger.hubCall(pm.sessionId, "ask", { graphId: graph, node: "notes", text: "Are the release notes ready to publish?", options: ["Publish them", "Wait"] });
    const ready = create("Weekly report", [{ key: "draft", title: "Draft the report" }]);
    s.ledger.hubCall(pm.sessionId, "graph.done", { graphId: ready, nodeKey: "draft", summary: "Drafted" });
    Object.assign(s.ids, { graph, holder, ready, first: first.id, firstChat: first.workerConversationId, second: second.id, secondChat: second.workerConversationId, check: check.id, checkChat: check.workerConversationId });
  } });
  return { home, ids };
}

const side = (page: Page) => page.locator('[data-place="side"]:visible');
const button = (page: Page, name: string | RegExp) => side(page).getByRole("button", { name, exact: typeof name === "string" });
const step = (page: Page, title: string) => side(page).getByRole("listitem").filter({ hasText: title });
const focused = (item: Locator) => item.and(item.page().locator(":focus")).waitFor();
const heading = (page: Page, title: string) => page.getByRole("region", { name: title, exact: true }).waitFor();

async function menu(page: Page, title: string, item: string) {
  await step(page, title).hover();
  await button(page, `More actions for ${title}`).click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}

async function press(page: Page, name: string) {
  const answer = page.getByRole("alertdialog").getByRole("button", { name, exact: true });
  await answer.waitFor();
  await page.waitForTimeout(SETTLE_MS);
  await answer.click();
}

async function openWork(t: TestContext, browser: Browser, dir: string, width: number, height: number) {
  const { home, ids } = await seedGraphs(dir);
  const server = await startSideChatServer(home);
  t.after(() => server.stop());
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2, serviceWorkers: "block", reducedMotion: "reduce" });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  page.setDefaultTimeout(5000);
  let connected = true;
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/api\/ws/, (socket) => {
    if (!connected) return void socket.close();
    socket.connectToServer();
    sockets.push(socket);
  });
  const disconnect = async () => {
    connected = false;
    for (const socket of sockets.splice(0)) await socket.close();
  };
  await page.goto(server.loginUrl);
  await page.goto(`${server.origin}/#/c/${ids["c.graphs"]}`);
  const work = page.getByRole("button", { name: /^(Show|Hide) side panel$/ });
  await work.waitFor();
  if (await work.getAttribute("aria-label") === "Show side panel") await work.click();
  await button(page, /Release 2\.4\s*\d/).waitFor();
  return { page, ids, server, disconnect };
}

export function registerGraphTests(browser: () => Browser, dir: string): void {
  for (const [width, height] of [[1440, 900], [960, 560]] as const) {
    void it(`reads the steps of a running graph and goes to their Workers at ${width}px`, async (t) => {
      const { page, ids } = await openWork(t, browser(), join(dir, `graphs-read-${width}`), width, height);
      const draft = page.locator('[data-place="chat"]').getByRole("textbox", { name: "Message" });
      await draft.fill("Keep my unsent text");
      await button(page, /Release 2\.4\s*\d/).focus();
      await page.keyboard.press("Enter");
      await heading(page, "Release 2.4");
      await side(page).getByText("2/7", { exact: true }).waitFor();
      assert.equal(await side(page).getByRole("listitem").count(), 7);
      await step(page, "Publish to every channel").getByText("Not started").waitFor();
      await menu(page, "Build the installer", "Details");
      await heading(page, "Build the installer");
      await button(page, new RegExp(`#${ids.first}\\b`)).click();
      await page.waitForURL(`**/#/w/${ids.firstChat}`);
      await page.getByRole("tab", { name: "Work" }).click();
      await focused(button(page, new RegExp(`#${ids.first}\\b`)));
      await button(page, "Back").click();
      await step(page, "Build the installer").getByRole("button").first().click();
      await page.waitForURL(`**/#/w/${ids.secondChat}`);
      await page.getByRole("tab", { name: "Work" }).click();
      await focused(step(page, "Build the installer").getByRole("button").first());
      await step(page, "Try it on staging").getByRole("button").first().click();
      await side(page).getByRole("region", { name: "Queue" }).getByText(`Queued for staging, behind #${ids.holder} soak`).waitFor();
      assert.equal(await side(page).locator(":scope > .t-panel-body").evaluate((body) => body.scrollWidth > body.clientWidth), false);
      await button(page, "Back").click();
      await button(page, "Back").click();
      await focused(button(page, /Release 2\.4\s*\d/));
      assert.equal(await draft.textContent(), "Keep my unsent text");
    });

    void it(`goes from a step to its question at ${width}px`, async (t) => {
      const { page, ids, server } = await openWork(t, browser(), join(dir, `graphs-question-${width}`), width, height);
      const chat = page.locator('[data-place="chat"]');
      const question = chat.getByRole("group", { name: "Question", exact: true });
      await question.waitFor();
      await button(page, /Release 2\.4\s*\d/).click();
      await step(page, "Build the installer").getByRole("button").first().click();
      await page.waitForURL(`**/#/w/${ids.secondChat}`);
      await page.getByRole("tab", { name: "Work" }).click();
      await step(page, "Approve the release notes").getByRole("button").first().click();
      await focused(question);
      await question.getByText("Are the release notes ready to publish?").waitFor();
      assert.ok(page.url().endsWith(`#/c/${ids["c.graphs"]}`));
      await page.waitForTimeout(SETTLE_MS);
      await question.getByRole("button", { name: /Publish them/ }).click();
      await question.waitFor({ state: "detached" });
      await step(page, "Approve the release notes").locator("[data-mark=done]").waitFor();
      const nodes = server.ledger.snapshot().activeTaskGraphs.find(({ id }) => id === ids.graph)?.nodes;
      assert.equal(nodes?.find(({ key }) => key === "notes")?.decision?.choice, "Publish them");
    });

    void it(`skips a step, loses the computer and cancels a running graph at ${width}px`, async (t) => {
      const { page, ids, server, disconnect } = await openWork(t, browser(), join(dir, `graphs-change-${width}`), width, height);
      const nodeOf = (key: string) => server.ledger.snapshot().activeTaskGraphs.find(({ id }) => id === ids.graph)?.nodes.find((node) => node.key === key);
      await button(page, /Release 2\.4\s*\d/).click();
      const skips: string[] = [];
      await page.route("**/skip", (route) => {
        skips.push(route.request().url());
        return skips.length === 1 ? route.fulfill({ status: 503, json: { error: "Busy" } }) : route.continue();
      });
      await menu(page, "Check the upgrade path", "Skip step…");
      await press(page, "Keep it");
      await focused(button(page, "More actions for Check the upgrade path"));
      await menu(page, "Check the upgrade path", "Skip step…");
      await press(page, "Skip step");
      await page.getByRole("alertdialog").getByText(/^Could not skip step/).waitFor();
      assert.equal(nodeOf("check")?.skipped, false);
      await page.getByRole("alertdialog").getByRole("button", { name: "Try again" }).click();
      await step(page, "Check the upgrade path").getByText("Skipped").waitFor();
      await focused(button(page, "More actions for Check the upgrade path"));
      assert.equal(skips.length, 2);
      assert.equal(nodeOf("check")?.skipped, true);
      await button(page, "More").click();
      await page.getByRole("menuitem", { name: "Cancel graph…" }).click();
      await press(page, "Cancel graph");
      await side(page).getByText("This task graph has ended").waitFor();
      await focused(button(page, "Back"));
      assert.equal(nodeOf("check"), undefined);
      await button(page, "Back").click();
      await button(page, /Nightly soak/).first().click();
      await button(page, "More").click();
      await page.getByRole("menuitem", { name: "Cancel graph…" }).click();
      await page.getByRole("alertdialog").waitFor();
      await disconnect();
      await page.getByRole("alertdialog").waitFor({ state: "detached" });
      await button(page, "More").waitFor({ state: "detached" });
      await step(page, "Soak the staging server").waitFor();
    });
  }
}
