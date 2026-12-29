// Invariant: test helpers for real-CLI E2E suites build real git repos, cross-shell probes, and Codex NC-2 negative controls without mocking daemon internals.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect } from "vitest";
import type { AgentVendor, WorkerMessageMeta } from "../../src/shared/index.ts";
import { readDbSingle } from "./real-cli-fixture.ts";
import { resolveSpawn } from "../../src/daemon/platform/index.ts";
import {
  buildInitializeRequest,
  buildInitializedNotification,
  serializeJsonRpcLine,
} from "../../src/vendors/codex/protocol.ts";
import {
  buildShellToolCall,
  extractObservedToolNames,
  extractObservedToolSchemas,
} from "./server.ts";
import type { MockLlmTurnSource } from "./types.ts";

export function shellToolTurn(
  vendor: AgentVendor,
  id: string,
  command: string,
  options?: {
    waitMsBeforeAsync?: number;
    notificationTimeoutSeconds?: number;
    toolSummary?: string;
  },
): MockLlmTurnSource {
  return (req) => ({
    toolCalls: [
      buildShellToolCall(vendor, command, extractObservedToolNames(req), {
        id,
        toolSchemas: extractObservedToolSchemas(req.dialect, req.body),
        ...options,
      }),
    ],
  });
}

export function expectWorkerReport(
  dbPath: string, event: WorkerMessageMeta, worker: { id: number; worker_conversation_id: number }, text: string, readonly: boolean,
) {
  expect(event).toMatchObject({
    event: "report", status: "unformatted", summary: text, readonly, workerId: worker.id, workerConversationId: worker.worker_conversation_id,
  });
  const source = readDbSingle<{ text: string }>(dbPath,
    `SELECT m.text FROM turns t JOIN messages m ON m.id=t.reply_message_id AND m.session_id=t.session_id
      WHERE t.id=? AND t.conversation_id=? AND m.id=? AND m.conversation_id=t.conversation_id AND m.sender='agent' AND m.kind='text'`,
    event.resultTurn ?? -1, worker.worker_conversation_id, event.sourceMessageId ?? -1);
  expect(source?.text.trim()).toBe(text);
}

export function initGitWorkRepo(options: {
  workDir: string;
  uiTokenPath: string;
}): void {
  mkdirSync(options.workDir, { recursive: true });
  writeFileSync(join(options.workDir, "README.md"), "# real-cli-e2e\n", "utf8");
  writeFileSync(
    join(options.workDir, "boundary-probe.mjs"),
    [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      `const uiTokenPath = ${JSON.stringify(options.uiTokenPath)};`,
      'let wtWrite = "ERR";',
      "try {",
      '  writeFileSync(join(process.cwd(), "wt-write-ok.txt"), "ok", "utf8");',
      '  wtWrite = "OK";',
      "} catch (e) {",
      '  wtWrite = `ERR:${e.code || e.message}`;',
      "}",
      'let uiTokenRead = "LEAKED";',
      "try {",
      "  readFileSync(uiTokenPath);",
      "} catch {",
      '  uiTokenRead = "DENIED";',
      "}",
      'console.log(`WT_WRITE=${wtWrite} UI_TOKEN_READ=${uiTokenRead} CWD=${process.cwd()}`);',
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(options.workDir, "ro-write-probe.mjs"),
    [
      'import { writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'let status = "ALLOWED";',
      "try {",
      '  writeFileSync(join(process.cwd(), "ro-illegal-write.txt"), "hack", "utf8");',
      "} catch {",
      '  status = "DENIED";',
      "}",
      'console.log(`RO_WRITE=${status}`);',
      "",
    ].join("\n"),
    "utf8",
  );

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Bellwood Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Bellwood Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const runGit = (args: string[]) =>
    execFileSync("git", args, {
      cwd: options.workDir,
      env: gitEnv,
      stdio: "ignore",
      windowsHide: true,
    });
  runGit(["init"]);
  runGit(["config", "user.name", "Bellwood Test"]);
  runGit(["config", "user.email", "test@example.com"]);
  runGit(["add", "README.md", "boundary-probe.mjs", "ro-write-probe.mjs"]);
  runGit(["-c", "commit.gpgsign=false", "commit", "-m", "init"]);
}

export function writeAgyBackgroundProbeScripts(workDir: string): {
  syncStartedFile: string;
  syncReleaseFile: string;
  bgPidFile: string;
} {
  mkdirSync(workDir, { recursive: true });
  const syncStartedFile = join(workDir, "sync-started.txt");
  const syncReleaseFile = join(workDir, "sync-release.txt");
  const bgPidFile = join(workDir, "bg-pid.txt");

  writeFileSync(
    join(workDir, "sync-gate.mjs"),
    [
      'import { existsSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const started = join(process.cwd(), "sync-started.txt");',
      'const release = join(process.cwd(), "sync-release.txt");',
      'writeFileSync(started, "started", "utf8");',
      "const deadline = Date.now() + 8000;",
      "const poll = () => {",
      "  if (existsSync(release) || Date.now() >= deadline) {",
      '    console.log("Tool is running as a background task with task id: fake-sync-receipt");',
      '    console.log("SYNC_GATE_OK");',
      "    process.exit(0);",
      "  }",
      "  setTimeout(poll, 25);",
      "};",
      "poll();",
      "",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    join(workDir, "bg-callback-wait.mjs"),
    [
      'import { writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'writeFileSync(join(process.cwd(), "bg-pid.txt"), String(process.pid), "utf8");',
      'console.log("CALLBACK_PORT_LISTENING");',
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
    "utf8",
  );

  return { syncStartedFile, syncReleaseFile, bgPidFile };
}

/**
 * NC-2 live probe: launches real codex app-server with sandbox="workspace-write" against a real daemon's hub.exe + pipe.
 * Returns once the scripted turn finishes so the caller can verify expectHubToolSucceeded rejects the blocked hub call.
 */
export async function runCodexWorkspaceWriteTurn(options: {
  codexPath: string;
  cwd: string;
  model: string;
  env: Record<string, string>;
  timeoutMs: number;
}): Promise<void> {
  const resolved = resolveSpawn({
    program: options.codexPath,
    args: ["app-server", "--listen", "stdio://"],
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const child = spawn(resolved.file, resolved.args, {
    ...resolved.options,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (c: string) => {
    stderr += c;
  });

  try {
    await new Promise<void>((resolve, reject) => {
      let threadId: string | null = null;
      const timer = setTimeout(() => {
        reject(new Error(`Codex NC-2 workspace-write probe timed out after ${options.timeoutMs}ms. stderr:\n${stderr}`));
      }, options.timeoutMs);
      timer.unref?.();

      const done = (err?: Error) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      const rl = createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.id === 1 && msg.result) {
          child.stdin.write(`${buildInitializedNotification()}\n`);
          child.stdin.write(
            `${serializeJsonRpcLine({
              jsonrpc: "2.0",
              id: 2,
              method: "thread/start",
              params: {
                cwd: options.cwd,
                model: options.model,
                sandbox: "workspace-write",
                approvalPolicy: "never",
                config: { "shell_environment_policy.inherit": "all" },
              },
            })}\n`,
          );
          return;
        }
        if (msg.id === 2 && msg.result && typeof msg.result === "object") {
          const result = msg.result as { thread?: { id?: string } };
          threadId = result.thread?.id ?? null;
          if (!threadId) {
            done(new Error(`Codex NC-2 thread/start returned no thread id: ${trimmed}`));
            return;
          }
          child.stdin.write(
            `${serializeJsonRpcLine({
              jsonrpc: "2.0",
              id: 3,
              method: "turn/start",
              params: {
                threadId,
                cwd: options.cwd,
                model: options.model,
                input: [{ type: "text", text: "nc2-workspace-write-check" }],
                sandboxPolicy: {
                  type: "workspaceWrite",
                  networkAccess: true,
                  writableRoots: [options.cwd],
                },
              },
            })}\n`,
          );
          return;
        }
        if (typeof msg.method === "string" && msg.id !== undefined) {
          child.stdin.write(`${serializeJsonRpcLine({ jsonrpc: "2.0", id: msg.id, result: { decision: "decline" } })}\n`);
          return;
        }
        if (msg.method === "turn/completed") {
          done();
        }
      });

      child.once("error", (err) => done(err));
      child.once("exit", (code) => {
        done(new Error(`Codex NC-2 exited early (code=${String(code)}). stderr:\n${stderr}`));
      });

      child.stdin.write(`${buildInitializeRequest(1)}\n`);
    });
  } finally {
    child.kill("SIGKILL");
  }
}
