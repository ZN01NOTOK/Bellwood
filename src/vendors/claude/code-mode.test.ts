import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { makeHarness } from "../../daemon/driver/test-helpers.ts";
import { buildSessionSettings } from "./settings.ts";

it("keeps projected results on their parent, interrupts and resumes with the same requested settings", async () => {
  const id = "toolu_cc_read";
  const child = { parent_tool_use_id: "parent" };
  const call = { ...child, type: "assistant", uuid: "call", message: { content: [{ type: "tool_use", id, name: "Read", input: {} }] } };
  const result = { ...child, type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } };
  const t = makeHarness({
    script: { turns: [{ steps: [{ raw: JSON.stringify(call) }, { raw: JSON.stringify(result) }, { sleepMs: 5000 }, { text: "late" }] }] },
    driver: {
      idleCloseMs: 100,
      prepareLaunch: async session => {
        const promptFile = join(session.cwd, "prompt.md");
        const settingsFile = join(session.cwd, "settings.json");
        writeFileSync(promptFile, "");
        const settings = buildSessionSettings({ role: "pm", stateDir: session.cwd, osSandboxed: false, claudeCodeMode: true });
        writeFileSync(settingsFile, JSON.stringify(settings));
        return { promptFile, settingsFile, fingerprint: "selected", env: {} };
      },
    },
  });
  try {
    const s = t.addSession();
    await t.driver.send(s.id, { source: "user", messageIds: [1], text: "start" });
    expect(await t.waitFor("agent.tool_result")).toMatchObject({ toolUseIds: [id], parentToolUseId: "parent" });
    expect(t.of("agent.tool")).toMatchObject([{ toolUseId: id, parentToolUseId: "parent" }]);
    await t.driver.interrupt(s.id);
    expect(await t.waitFor("turn.ended")).toMatchObject({ interrupted: true, messageIds: [1] });
    await t.waitFor("session.exited");
    await t.driver.send(s.id, { source: "user", messageIds: [2], text: "continue" });
    expect(await t.waitFor("turn.ended", undefined, 2)).toMatchObject({ ok: true, messageIds: [2] });
    expect(t.of("agent.text").map(event => event.text)).toEqual(["ok"]);
    expect(t.of("session.started").map(event => event.resumed)).toEqual([false, true]);
    for (const argv of t.argvs()) {
      const file = argv[argv.indexOf("--settings") + 1]!;
      expect(JSON.parse(readFileSync(file, "utf8")).env.CLAUDE_CODE_EXPERIMENTAL_CODE_MODE).toBe("1");
    }
  } finally {
    await t.cleanup();
  }
});
