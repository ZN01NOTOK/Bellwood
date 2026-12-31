import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readJsonLog } from "../../test/append-log.ts";
import type { FakeLogEntry } from "../../test/fake-claude/fake-claude.ts";
import { wrapScriptAsPlatformCli } from "../../test/fake-cli-shim.ts";
import type { HubArgs } from "../shared/hub.ts";
import type { VendorAvailability } from "../shared/vendors.ts";
import { createClaudeDriver } from "../vendors/claude/driver.ts";
import { FAKE_CLAUDE } from "./driver/test-helpers.ts";
import { createLaunchPreparer } from "./launch.ts";
import { createResolveFolder } from "./ledger/files.ts";
import { createLedger, type SqliteLedger } from "./ledger/index.ts";
import { workerOpsFixture } from "./ledger/test-helpers.ts";
import { createSessionStore, openDatabase, type Db } from "./store/index.ts";
import { migrate } from "./store/migrate.ts";

const DESIGN_ENV = { CLAUDE_CODE_ARTIFACT: "1", CLAUDE_CODE_ARTIFACT_AUTO_OPEN: "0", CLAUDE_CODE_ARTIFACT_COMMENTS: "0" };
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bellwood-design-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(availability: (vendor: string) => VendorAvailability = () => "available", db?: Db) {
  const f = workerOpsFixture({ models: { current: () => null, availability } }, db);
  const startFrom = (sessionId: number) => (extra: Partial<HubArgs<"worker.start">> = {}) =>
    f.ledger.hubCall(sessionId, "worker.start", { title: "Poster", task: "Draw a poster", noWorktree: true, ...extra });
  const start = startFrom(f.pm.sessionId);
  /** Adds a project whose PM cannot publish designs itself, and returns its way to start Workers. */
  const codexPm = () => {
    const folder = join(f.root, "codex-project");
    mkdirSync(folder);
    const pm = f.ledger.createPm({ name: "Codex PM", vendor: "codex", persona: "" });
    f.ledger.hubCall(pm.sessionId, "project.create", { folder });
    return startFrom(pm.sessionId);
  };
  const briefOf = (id: number) => f.db.get<{ text: string }>("SELECT text FROM messages WHERE worker_id = ? AND sender = 'pm'", id)!.text;
  const vendorOf = (id: number) => f.db.get<{ vendor: string }>("SELECT vendor FROM agent_sessions WHERE worker_id = ?", id)!.vendor;
  return { ...f, start, briefOf, vendorOf, codexPm };
}

/** The real launch preparer and Claude driver over the given ledger, with only the CLI faked. */
function runtime(dir: string, db: Db, ledger: SqliteLedger) {
  const log = join(dir, "fake-claude.log");
  const script = join(dir, "script.json");
  writeFileSync(script, "{}");
  const prepare = createLaunchPreparer({
    launchDir: join(dir, "state", "launch"), dataDir: dir, stateDir: join(dir, "state"), homeDir: dir,
    osSandboxed: false, worktreesDir: join(dir, "worktrees"),
    getLaunchContext: id => ledger.getLaunchContext(id),
    tokens: { issue: id => `token-${id}` },
    hubSock: join(dir, "run", "hub.sock"), hubBinDir: join(dir, "run", "bin"),
    sessionTmp: { allocate: id => { const tmp = join(dir, "tmp", String(id)); mkdirSync(tmp, { recursive: true }); return tmp; } },
  });
  // The fake CLI runs without the write scope because test hosts may not be able to nest an OS sandbox.
  const driver = createClaudeDriver({
    executablePath: wrapScriptAsPlatformCli(FAKE_CLAUDE, dir, "fake-claude"),
    store: createSessionStore(db),
    prepareLaunch: async session => { const { writeScope: _, ...files } = await prepare(session); return files; },
    env: {
      FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_SCRIPT: script, FAKE_CLAUDE_STATE: dir,
      PATH: process.platform === "win32" ? `${dirname(process.execPath)};${process.env.PATH ?? ""}` : process.env.PATH ?? "",
    },
  });
  /** Runs one turn and returns what the CLI process was started with. */
  const turn = async (sessionId: number, messageId: number) => {
    const before = readJsonLog<FakeLogEntry>(log).length;
    const ended = new Promise<void>(resolve => driver.onEvent((id, event) => { if (id === sessionId && event.type === "turn.ended") resolve(); }));
    await driver.send(sessionId, { messageIds: [messageId], source: "user", text: "go" });
    await ended;
    const entries = readJsonLog<FakeLogEntry>(log).slice(before);
    const argv = entries.flatMap(e => e.kind === "argv" ? [e.argv] : [])[0]!;
    const env = entries.flatMap(e => e.kind === "env" ? [e.env] : [])[0]!;
    const settings = JSON.parse(readFileSync(argv[argv.indexOf("--settings") + 1]!, "utf8")) as { permissions: { defaultMode: string; allow: string[] } };
    return {
      resumed: argv.includes("--resume"),
      mode: settings.permissions.defaultMode,
      publish: settings.permissions.allow.filter(rule => !rule.startsWith("Bash(")),
      env: Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("CLAUDE_CODE_ARTIFACT"))),
    };
  };
  return { driver, turn };
}

describe("worker start --design", () => {
  it("allows publishing for that Worker alone, and still does after the daemon restarts and the session resumes", async () => {
    const dir = tempDir();
    const file = join(dir, "hub.sqlite");
    const open = () => { const db = openDatabase(file); migrate(db); return db; };
    const f = fixture(undefined, open());
    const design = f.sessionOf(f.start({ design: true }).data.worker.id);
    const plain = f.sessionOf(f.start({ title: "Plain" }).data.worker.id);
    const granted = { mode: "auto", publish: ["Artifact"], env: DESIGN_ENV };
    const untouched = { mode: "auto", publish: [], env: {} };

    const first = runtime(dir, f.db, f.ledger);
    try {
      expect(await first.turn(design, 1)).toEqual({ resumed: false, ...granted });
      expect(await first.turn(plain, 2)).toEqual({ resumed: false, ...untouched });
      expect(await first.turn(f.pm.sessionId, 3)).toEqual({ resumed: false, ...untouched });
    } finally {
      await first.driver.shutdown();
    }
    f.ledger.close();
    f.db.close();

    const db = open();
    const dataHome = join(f.root, "state");
    const ledger = createLedger(db, { dataHome, pmHomeRoot: join(dataHome, "pm-home"), worktreesDir: join(dataHome, "worktrees"),
      resolveFolder: createResolveFolder({ dataHome, userHome: f.root }), osSandboxed: () => true });
    cleanups.push(() => rmSync(f.root, { recursive: true, force: true }), () => db.close(), () => ledger.close());
    const second = runtime(dir, db, ledger);
    try {
      expect(await second.turn(design, 4)).toEqual({ resumed: true, ...granted });
      expect(await second.turn(plain, 5)).toEqual({ resumed: true, ...untouched });
    } finally {
      await second.driver.shutdown();
    }
  });

  it("tells the Worker how to publish and what to report when it is refused or has no tool", () => {
    const f = fixture();
    cleanups.push(() => f.close());
    const granted = f.start({ design: true });
    const brief = f.briefOf(granted.data.worker.id);
    expect(brief).toMatch(/# 你的任务\n\nDraw a poster\n\n# 发布设计\n/);
    for (const text of ["网址原样写进汇报", "只有空白页不算", "找不到工具、被拒绝、发布失败或结果不明时，停下来汇报", "不要重试", "没有用 claude.ai 账号登录", "组织要求人工审批"]) {
      expect(brief).toContain(text);
    }
    expect(granted.text).toContain("没有网址就转告原因");

    const plain = f.start({ title: "Plain" });
    expect(f.briefOf(plain.data.worker.id)).not.toContain("发布设计");
    expect(plain.text).not.toContain("发布设计");
  });

  it("picks a vendor that can publish when the PM runs on another one, and refuses one that cannot", () => {
    const f = fixture();
    cleanups.push(() => f.close());
    const start = f.codexPm();
    expect(f.vendorOf(start({ design: true }).data.worker.id)).toBe("claude");
    expect(f.vendorOf(start({ title: "Plain" }).data.worker.id)).toBe("codex");
    expect(() => start({ design: true, vendor: "codex" })).toThrow(/不能发布设计。去掉 --vendor，或改用 claude/);
  });

  it("explains that the publishing vendor is missing instead of creating a Worker that cannot run", () => {
    const f = fixture(vendor => vendor === "claude" ? "not_installed" : "available");
    cleanups.push(() => f.close());
    const start = f.codexPm();
    expect(() => start({ design: true })).toThrow(/Claude/);
    expect(f.db.all("SELECT id FROM workers")).toEqual([]);
  });

  it.each([{ readonly: true }, { graphId: 1 }, { node: "draw" }, { noOuterSandbox: true }])("refuses %j and creates nothing", (extra) => {
    const f = fixture();
    cleanups.push(() => f.close());
    expect(() => f.start({ design: true, ...extra })).toThrow(/--design 只用于/);
    expect(f.db.all("SELECT id FROM workers")).toEqual([]);
    expect(f.db.all("SELECT worker_id FROM worker_design_grants")).toEqual([]);
  });
});
