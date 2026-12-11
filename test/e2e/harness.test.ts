import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { API_PATHS, VENDOR_LIST, type ModelsResponse, type ProvidersStatusResponse } from "../../src/shared/index.ts";
import type { FakeLogEntry } from "../fake-claude/fake-claude.ts";
import { FAKE_ACP_AGENT_PATH } from "../fake-cli-shim.ts";
import { agentTexts, Client, isAlive, makeEnv, shortTmp, startWorkbench, waitForStatus, waitUntil } from "./harness.ts";
import { authCookieForContext, buildInitStorage, normalizeHashUrl } from "./workbench-browser.ts";

const FAKE_CLAUDE_PATH = fileURLToPath(new URL("../fake-claude/fake-claude.ts", import.meta.url));
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function hasPlaywrightChromium(): Promise<boolean> {
  const { chromium } = await import("playwright");
  return existsSync(chromium.executablePath());
}

it("reads only complete fake Claude records while another process appends", async () => {
  const env = makeEnv();
  const file = join(env.fakeDir, "fake-claude.log");
  const first = { kind: "ready", pid: 11 } satisfies FakeLogEntry;
  const second = { kind: "stdin", pid: 12, line: "hello" } satisfies FakeLogEntry;
  const record = JSON.stringify(second);
  const split = record.indexOf("hello") + 2;
  writeFileSync(file, JSON.stringify(first) + "\n");
  const writer = spawn(process.execPath, ["--input-type=module", "-e", `
    import { appendFileSync } from "node:fs";
    const [file, prefix, suffix] = process.argv.slice(1);
    appendFileSync(file, prefix);
    process.stdout.write("prefix written");
    process.stdin.once("end", () => appendFileSync(file, suffix + "\\n"));
    process.stdin.resume();
  `, file, record.slice(0, split), record.slice(split)], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(writer, "close");
  try {
    await Promise.race([
      once(writer.stdout, "data"),
      closed.then(() => { throw new Error("Log writer exited before it wrote the prefix"); }),
    ]);
    expect(env.log()).toEqual([first]);
    writer.stdin.end();
    expect(await closed).toEqual([0, null]);
    expect(env.log()).toEqual([first, second]);

    const third = { kind: "exit", pid: 11, code: 0 } satisfies FakeLogEntry;
    appendFileSync(file, JSON.stringify(third));
    expect(env.log()).toEqual([first, second]);
    appendFileSync(file, "\n");
    expect(env.log()).toEqual([first, second, third]);

    appendFileSync(file, "{broken}\n");
    expect(() => env.log()).toThrow(SyntaxError);
  } finally {
    try {
      if (!writer.stdin.writableEnded) writer.stdin.end();
      await closed;
    } finally {
      writeFileSync(file, "");
      await env.cleanup();
    }
  }
});

it("fake-claude and fake-acp-agent answer version and auth probes without blocking stdin", async () => {
  const env = makeEnv();
  try {
    const claudeEnv = { ...process.env, FAKE_CLAUDE_LOG: join(env.fakeDir, "fake-claude.log") };
    const authOut = execFileSync(process.execPath, [FAKE_CLAUDE_PATH, "auth", "status", "--json"], {
      env: claudeEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(JSON.parse(authOut)).toEqual({ loggedIn: true });

    for (const flag of ["--version", "-v", "-V"]) {
      const claudeVer = execFileSync(process.execPath, [FAKE_CLAUDE_PATH, flag], {
        env: claudeEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(claudeVer.trim()).toMatch(/\d+\.\d+\.\d+/);
    }
    expect(env.argvs().map((entry) => entry.argv)).toEqual([
      ["auth", "status", "--json"],
      ["--version"],
      ["-v"],
      ["-V"],
    ]);
    expect(env.log().map((entry) => entry.kind)).toEqual(["argv", "exit", "argv", "exit", "argv", "exit", "argv", "exit"]);

    for (const flag of ["--version", "-v", "-V"]) {
      const acpVer = execFileSync(process.execPath, [FAKE_ACP_AGENT_PATH, flag], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(acpVer.trim()).toMatch(/\d+\.\d+\.\d+/);
    }
  } finally {
    await env.cleanup();
  }
});

it("supports isolateUserHome, multi-vendor fake-claude + fake-acp, and custom initialize models", async () => {
  const vendorHomeOverrides: Record<string, string> = {
    CLAUDE_CONFIG_DIR: "/host/claude-leak",
    CODEX_HOME: "/host/codex-leak",
    DSH_HOME: "/host/dsh-leak",
    KIMI_CODE_HOME: "/host/kimi-leak",
    PI_CODING_AGENT_DIR: "/host/pi-leak",
    PI_CODING_AGENT_SESSION_DIR: "/host/pi-sessions-leak",
    OPENCODE_CONFIG_CONTENT: '{"permission":"allow"}',
  };
  for (const spec of VENDOR_LIST) {
    if ("configHome" in spec.home && spec.home.configHome) {
      vendorHomeOverrides[spec.home.configHome.env] ??= `/host/${spec.id}-leak`;
    }
  }
  const prevEnv = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vendorHomeOverrides)) {
    prevEnv.set(k, process.env[k]);
    process.env[k] = v;
  }
  const env = makeEnv({ isolateUserHome: true });
  for (const [k, prev] of prevEnv) {
    if (prev === undefined) delete process.env[k];
    else process.env[k] = prev;
  }
  try {
    expect(env.userHome).toBe(join(env.dir, "user-home"));
    expect(existsSync(env.userHome!)).toBe(true);
    // Probe the actual daemon process.env directly so no env-log whitelist can hide leaked vendor home vars.
    const envDumpPath = join(env.dir, "daemon-env.json");
    const envProbeMain = join(env.dir, "probe-env.mjs");
    writeFileSync(
      envProbeMain,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(envDumpPath)}, JSON.stringify(process.env));\nprocess.exit(0);\n`,
    );
    await env.start({ main: envProbeMain }).catch(() => undefined);
    const daemonEnv = JSON.parse(readFileSync(envDumpPath, "utf8")) as Record<string, string | undefined>;
    for (const key of Object.keys(vendorHomeOverrides)) {
      expect(daemonEnv[key], `${key} must be stripped from daemon env under isolateUserHome`).toBeUndefined();
    }
    expect(daemonEnv.HOME).toBe(env.userHome);
    env.setScript({
      models: [{ value: "claude-sonnet-4-6", displayName: "Sonnet 4.6" }],
      defaultTurn: { steps: [{ text: "hello from claude" }] },
    });
    env.setAcpScript({
      turns: [{ textChunks: ["hello from fake acp"] }],
    });

    const daemon = await env.start({ vendors: { claude: "fake-claude", kimi: "fake-acp" } });
    const client = await Client.login(daemon);

    const catalogs = await waitUntil("claude catalog with custom model", async () => {
      const res = await client.get(API_PATHS.models);
      if (res.status !== 200) return undefined;
      const body = (await res.json()) as ModelsResponse;
      const claude = body.catalogs.find((v) => v.vendor === "claude");
      return claude?.source === "vendor" && claude.availability === "available" ? claude : undefined;
    }, 15_000);
    expect(catalogs.models.map((m) => m.id)).toContain("claude-sonnet-4-6");

    const providers = await waitUntil("providers report versions for claude and kimi", async () => {
      const res = await client.get(API_PATHS.providers);
      if (res.status !== 200) return undefined;
      const body = (await res.json()) as ProvidersStatusResponse;
      const claude = body.providers.find((p) => p.vendor === "claude");
      const kimi = body.providers.find((p) => p.vendor === "kimi");
      return claude?.version && kimi?.version ? { claude, kimi } : undefined;
    }, 15_000);
    expect(providers.claude.version).toMatch(/\d+\.\d+\.\d+/);
    expect(providers.kimi.version).toMatch(/\d+\.\d+\.\d+/);

    const kimiFolder = join(env.dir, "kimi-proj");
    mkdirSync(kimiFolder, { recursive: true });
    const kimiPm = await client.createPm({ name: "Kimi PM", persona: "", vendor: "kimi", folder: kimiFolder });
    const msgId = await client.post(kimiPm.conversationId, "ping");
    await waitForStatus(client, msgId, "replied", 15_000);
    expect(agentTexts(await client.state(), kimiPm.conversationId)).toEqual(["hello from fake acp"]);
    expect(env.acpLog().some((e) => e.event === "session/prompt")).toBe(true);
    expect(env.envs().every((e) => e.env.CLAUDE_CONFIG_DIR === undefined)).toBe(true);
  } finally {
    await env.cleanup();
  }
}, 40_000);

describe("workbench-browser helpers", () => {
  it("parses auth cookie, normalizes hash URLs, and builds init localStorage", () => {
    expect(authCookieForContext("http://127.0.0.1:4317", "bellwood_ui_4317=tok=1")).toEqual({
      name: "bellwood_ui_4317",
      value: "tok=1",
      url: "http://127.0.0.1:4317/",
      httpOnly: true,
      sameSite: "Lax",
    });
    expect(() => authCookieForContext("http://127.0.0.1:4317", "malformed")).toThrow(/Invalid auth cookie/);
    expect(normalizeHashUrl("http://127.0.0.1:4317")).toBe("http://127.0.0.1:4317/");
    expect(normalizeHashUrl("http://127.0.0.1:4317", "#/settings")).toBe("http://127.0.0.1:4317/#/settings");
    expect(normalizeHashUrl("http://127.0.0.1:4317", "/c/2")).toBe("http://127.0.0.1:4317/#/c/2");
    expect(buildInitStorage({ uiScale: "xl", paneWidths: { list: 20 }, localStorage: { custom: "1" } })).toEqual({
      custom: "1",
      "agent-hub.uiScale": "xl",
      "agent-hub.paneWidths": JSON.stringify({ list: 20 }),
    });
  });

  it("starts an isolated workbench, opens an authenticated page, captures desktop shots, and closes cleanly", async (ctx) => {
    if (!(await hasPlaywrightChromium())) {
      ctx.skip();
      return;
    }
    const shotsDir = join(shortTmp(), `bw-harness-shots-${process.pid}`);
    const wb = await startWorkbench({ vendors: { claude: "fake-claude", kimi: "fake-acp" } });
    const daemonPid = wb.daemon.child.pid!;
    const envDir = wb.env.dir;
    try {
      const page = await wb.openPage({ viewport: { width: 1280, height: 800 }, uiScale: "lg", paneWidths: { list: 20 } });
      expect(await page.evaluate(() => (globalThis as unknown as { document: { documentElement: { dataset: Record<string, string> } } }).document.documentElement.dataset.uiScale)).toBe("lg");
      const shots = await wb.captureDesktopShots(
        [{ name: "home" }, { name: "rail", selector: 'nav[aria-label="Workspace"]' }],
        shotsDir,
      );
      expect(shots.map((s) => s.name)).toEqual(["home", "rail"]);
      for (const shot of shots) {
        expect(readFileSync(shot.path).subarray(0, 8)).toEqual(PNG_MAGIC);
      }
      expect(wb.errors).toEqual([]);
    } finally {
      await wb.close();
      await wb.close();
      rmSync(shotsDir, { recursive: true, force: true });
    }
    expect(existsSync(envDir)).toBe(false);
    expect(isAlive(daemonPid)).toBe(false);
  }, 60_000);
});
