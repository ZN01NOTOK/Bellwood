import { claudeUpdate } from "../../src/vendors/claude/activity.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { chromium } from "playwright";
import type { DriverEvent } from "../../src/shared/driver.ts";
import { seedScenario } from "../ui-polish/seed.ts";
import { startSideChatServer } from "./side-chat-server.ts";

void it("shows only safe progress and holds the reading position while a tool changes", async t => {
  const dir = mkdtempSync(join(tmpdir(), "activity-browser-"));
  const home = join(dir, "home");
  const { ids } = await seedScenario({ home, projectsDir: join(dir, "projects"), scenario(s) {
    const pm = s.pm("report", "Reports", undefined, { vendor: "claude" });
    s.turn(pm, "Is the export ready?", ["The first draft is ready for review."]);
  } });
  const server = await startSideChatServer(home);
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const { ledger } = server;
  const conversationId = ids["c.report"]!;
  const sessionId = ledger.snapshot().sessions.find(s => s.conversationId === conversationId)!.sessionId;
  const send = (event: DriverEvent) => ledger.applyDriverEvent(sessionId, event);
  const messageId = ledger.postUserMessage({ conversationId, clientId: "activity", text: "Compare the two exports." }).messageId;
  send({ type: "message.delivered", messageIds: [messageId], at: Date.now() });
  send({ type: "message.processing", messageIds: [messageId], at: Date.now() });
  for (let i = 1; i <= 30; i++) {
    const toolUseId = "file" + i;
    send({ type: "agent.tool", name: "Read", input: { file_path: "/sensitive/example" + i + ".ts" }, uuid: toolUseId, toolUseId, at: Date.now() });
    send({ type: "agent.tool_result", toolUseIds: [toolUseId], at: Date.now() });
  }
  const toolUseId = "compare";
  send({ type: "agent.tool", name: "Agent", input: { description: "Reading payroll for alice" }, uuid: toolUseId, toolUseId, at: Date.now() });
  send(claudeUpdate({ type: "tool_progress", tool_use_id: toolUseId, elapsed_time_seconds: 20 }, Date.now())!);
  const progress = (count: number | null) => send(claudeUpdate({
    type: "system", subtype: "task_progress", task_id: "report", tool_use_id: toolUseId,
    summary: count === null ? "Reading payroll for alice" : "Running git status", usage: { tool_uses: count },
  }, Date.now())!);
  const label = (count: number) => "Running subagent (" + count + (count === 1 ? " tool call)" : " tool calls)");
  progress(1);
  const external: string[] = [];
  const evidence = process.env.ACTIVITY_EVIDENCE;
  for (const [width, height, scale, n] of [[1440, 900, "md", 1], [960, 560, "xl", 2], [390, 844, "md", 3]] as const) {
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width === 390, isMobile: width === 390, deviceScaleFactor: 2 });
    page.setDefaultTimeout(10000);
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === server.origin) return route.continue();
      external.push(url.origin);
      return route.abort();
    });
    await page.addInitScript(`localStorage.setItem("agent-hub.uiScale", "${scale}")`);
    await page.goto(server.loginUrl);
    await page.goto(server.origin + "/#/c/" + conversationId);
    await page.getByText("Compare the two exports.").waitFor();
    const line = page.locator('[data-work="now"] button');
    if (width !== 390) {
      await line.filter({ hasText: label(n) }).waitFor();
      if (evidence) await page.screenshot({ path: join(evidence, width + "-closed.png") });
      await line.click();
      const panel = page.getByRole("region", { name: "Activity" });
      await panel.getByText("Read example30.ts", { exact: false }).waitFor();
      await panel.evaluate(el => { el.scrollTop -= 180; });
      const anchor = () => panel.evaluate(el => {
        const top = el.getBoundingClientRect().top;
        const row = [...el.querySelectorAll("[data-activity]")].find(r => r.getBoundingClientRect().top >= top)!;
        return [Number(row.getAttribute("data-activity")), row.getBoundingClientRect().top] as const;
      });
      const checkClock = async () => {
        const time = await line.locator(".t-quiet-time").innerText();
        const match = /^(?:(\d+)m ?)?(?:(\d+)s)?$/.exec(time);
        assert.ok(match && Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0) >= 20, time);
      };
      const [id, top] = await anchor();
      await checkClock();
      progress(n + 1);
      await line.filter({ hasText: label(n + 1) }).waitFor();
      const [after, y] = await anchor();
      await checkClock();
      assert.equal(after, id);
      assert.ok(Math.abs(y - top) <= 1);
      assert.doesNotMatch(await page.getByRole("log").ariaSnapshot(), /sensitive|payroll|git status|Result received/);
      assert.equal(await page.locator('[title*="sensitive"], [title*="payroll"], [title*="git status"]').count(), 0);
      console.log({ width, id, top, y });
    } else {
      await page.getByText(/Running subagent/).waitFor();
      assert.equal(await page.getByText(/tool calls/).count(), 0);
    }
    if (evidence) await page.screenshot({ path: join(evidence, width + ".png") });
    if (width === 1440) {
      progress(null);
      await line.getByText("Running subagent", { exact: true }).waitFor();
      assert.doesNotMatch(await page.getByRole("log").ariaSnapshot(), /sensitive|payroll|git status|Result received/);
      progress(n + 1);
      await line.filter({ hasText: label(n + 1) }).waitFor();
    }
    await page.close();
  }
  assert.deepEqual(external, []);
});
