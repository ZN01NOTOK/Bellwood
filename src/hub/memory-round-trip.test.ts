import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { startAgentApi } from "../daemon/agent-api/server.ts";
import { createSessionTokens } from "../daemon/agent-api/tokens.ts";
import { createLedger } from "../daemon/ledger/index.ts";
import { openTestDb } from "../daemon/store/test-helpers.ts";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN } from "../shared/hub.ts";
import { personaFilePath, pmMemoryIndexPath, resolveHubPaths } from "../shared/paths.ts";
import { runHub } from "./cli.ts";

async function personaFixture(text: string) {
  const dir = mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "ah-persona-"));
  const paths = resolveHubPaths({}, dir, { home: dir, platform: process.platform });
  const db = openTestDb();
  const ledger = createLedger(db, {
    pmHomeRoot: paths.pmHomeDir, personasDir: paths.personasDir, pmMemoryDir: paths.pmMemoryDir, dataHome: dir, userHome: dir,
  });
  let closeApi: (() => Promise<void>) | undefined;
  const close = async () => {
    await closeApi?.();
    ledger.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const { pm, sessionId } = ledger.createPm({ name: "PM", persona: text });
    const tokens = createSessionTokens();
    const running = await startAgentApi({ ledger, tokens, runDir: paths.runDir, hubSock: paths.hubSock });
    closeApi = () => running.close();
    const env = { [ENV_HUB_TOKEN]: tokens.issue(sessionId), [ENV_HUB_SOCK]: running.socketPath };
    const hub = async (argv: string[], stdin?: string) => {
      let stdout = "";
      let stderr = "";
      const code = await runHub({
        argv, env, cwd: dir,
        stdin: () => Readable.from([Buffer.from(stdin ?? "", "utf8")]),
        stdout: { write: (chunk) => { stdout += chunk; } },
        stderr: { write: (chunk) => { stderr += chunk; } },
      });
      expect(code, stderr).toBe(0);
      return stdout;
    };
    return {
      close, hub,
      persona: () => ledger.getPersona(pm.id),
      personaFile: () => readFileSync(personaFilePath(paths.personasDir, pm.id), "utf8"),
      memoryIndex: () => readFileSync(pmMemoryIndexPath(paths.pmMemoryDir, pm.id), "utf8"),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

it("writes back repeated show edits without adding headers or dropping body text", async () => {
  const heading = "- [rule] 模式：只管理\n- [rule] Mode: Hands on\n- [rule] 模式：自己也干活\n";
  const fixture = await personaFixture(`${heading}- [rule] Original note\r\n`);
  try {
    for (const { before, after } of [
      { before: "- [rule] Original note", after: "- [rule] Original note\n- [rule] Added note" },
      { before: "- [rule] Original note\n- [rule] Added note", after: "- [rule] Added note" },
      { before: "- [rule] Added note", after: "- [rule] Updated note" },
    ]) {
      const shown = await fixture.hub(["memory", "show"]);
      await fixture.hub(["memory", "set", "--stdin"], shown.replace(before, after));
      expect.soft(fixture.persona()).toMatchObject({ text: `${heading}${after}\r\n` });
    }
    expect.soft(fixture.personaFile()).toBe(`${heading}- [rule] Updated note\r\n`);
    expect.soft(fixture.memoryIndex()).toBe(`${heading}- [rule] Updated note\r\n`);
  } finally {
    await fixture.close();
  }
});

it("lets a PM remove legacy mode headers left in memory", async () => {
  const legacy = "模式：只管理\n\n模式：自己也干活\n\n模式：只管理\n\n";
  const body = "- [rule] Mode: Manage only\n- [rule] Keep the example below: 模式：自己也干活";
  const fixture = await personaFixture(legacy + body);
  try {
    const shown = await fixture.hub(["memory", "show"]);
    await fixture.hub(["memory", "set", "--stdin"], shown.replace(legacy, ""));
    expect.soft(fixture.persona()).toMatchObject({ text: body });

    const shownAgain = await fixture.hub(["memory", "show"]);
    await fixture.hub(["memory", "set", "--stdin"], shownAgain);
    expect.soft(fixture.persona()).toMatchObject({ text: body, changes: [{ textBefore: legacy + body, textAfter: body }] });
    expect.soft(fixture.memoryIndex()).toBe(body);
  } finally {
    await fixture.close();
  }
});
