import {
  HUB_COMMAND,
  TERMINAL_HUB_KEYS,
  TERMINAL_HUB_LINES_DEFAULT,
  TERMINAL_HUB_LINES_MAX,
  TERMINAL_HUB_OUTPUT_MAX_BYTES,
  TERMINAL_HUB_READ_SETTLE_MS,
  TERMINAL_HUB_RUN_WAIT_MS,
  TERMINAL_HUB_WAIT_MAX_MS,
  type HubCallContext,
  type HubCommand,
  type Ledger,
  type SessionId,
  type TerminalHubKey,
  type TerminalHubOutcome,
  type TerminalSessionSummary,
} from "../../shared/index.ts";
import { outputTail } from "../setup/setup.ts";
import { TerminalManagerError, type TerminalManager } from "../terminal/manager.ts";

export type TerminalHubCommand = "terminal.run" | "terminal.read" | "terminal.send" | "terminal.end";

export function isTerminalHubCommand(command: HubCommand): command is TerminalHubCommand {
  return command === "terminal.run" || command === "terminal.read" || command === "terminal.send" || command === "terminal.end";
}

const waitMsSchema = { type: "integer", minimum: 0, maximum: TERMINAL_HUB_WAIT_MAX_MS };

export const TERMINAL_BODY_SCHEMAS: Readonly<Record<TerminalHubCommand, object>> = {
  "terminal.run": {
    type: "object",
    additionalProperties: false,
    required: ["command"],
    properties: {
      command: { type: "string", minLength: 1 },
      folder: { type: "string", minLength: 1 },
      waitMs: waitMsSchema,
    },
  },
  "terminal.read": {
    type: "object",
    additionalProperties: false,
    properties: {
      lines: { type: "integer", minimum: 1, maximum: TERMINAL_HUB_LINES_MAX },
      waitMs: waitMsSchema,
    },
  },
  "terminal.send": {
    type: "object",
    additionalProperties: false,
    oneOf: [{ required: ["text"] }, { required: ["key"] }],
    properties: {
      text: { type: "string", minLength: 1 },
      key: { type: "string", enum: [...TERMINAL_HUB_KEYS] },
      waitMs: waitMsSchema,
    },
  },
  "terminal.end": {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
};

const KEY_SEQUENCES: Readonly<Record<TerminalHubKey, string>> = {
  enter: "\r",
  "ctrl-c": "\x03",
  "ctrl-d": "\x04",
  esc: "\x1b",
  tab: "\t",
  up: "\x1b[A",
  down: "\x1b[B",
};

function formatStatus(summary: TerminalSessionSummary): string {
  if (summary.status === "running") return "运行中";
  if (summary.signal) return `已退出（信号 ${summary.signal}）`;
  return `已退出（退出码 ${summary.exitCode ?? 0}）`;
}

function formatOutputBlock(header: string, output: string): string {
  return output === "" ? `${header}\n（暂无输出）` : `${header}\n${output}`;
}

function mapManagerError(err: TerminalManagerError): TerminalHubOutcome {
  if (err.code === "not_found") return { ok: false, code: "not_found", message: `终端目录不可用：${err.message}` };
  if (err.code === "busy") return { ok: false, code: "conflict", message: "当前活跃独立终端数量已达上限，请先关闭不再使用的终端" };
  if (err.code === "unavailable") return { ok: false, code: "conflict", message: "无法启动交互式终端 shell" };
  if (err.message === "End the current terminal first") {
    return { ok: false, code: "conflict", message: `当前已有运行中的终端，要切到别的目录请先运行 ${HUB_COMMAND} terminal end` };
  }
  return { ok: false, code: "conflict", message: err.message };
}

export async function prepareTerminalHubCommand(
  deps: {
    ledger: Pick<Ledger, "resolveTerminalHubTarget">;
    terminals?: () => TerminalManager | undefined;
    stillAuthorized: () => boolean;
  },
  sessionId: SessionId,
  command: TerminalHubCommand,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<HubCallContext> {
  if (!deps.stillAuthorized() || signal.aborted || !deps.ledger.resolveTerminalHubTarget) return {};
  const resolved = deps.ledger.resolveTerminalHubTarget(
    sessionId,
    command,
    typeof body.folder === "string" ? body.folder : undefined,
  );
  if (!resolved.ok) return { terminalOutcome: resolved };
  const terminals = deps.terminals?.();
  if (!terminals) {
    return { terminalOutcome: { ok: false, code: "conflict", message: "项目终端服务尚未就绪" } };
  }

  try {
    const sessions = terminals.list(resolved.pmId);
    if (sessions.some((s) => s.design && s.status === "running")) {
      return { terminalOutcome: { ok: false, code: "conflict", message: "用户正在使用画板终端，请等用户结束后再试" } };
    }
    if (command === "terminal.end") {
      const existing = sessions.filter((s) => !s.design);
      const hadRunning = existing.some((s) => s.status === "running");
      try {
        for (const item of existing) {
          if (signal.aborted) return {};
          await terminals.end(item.id, "user_ended");
        }
      } catch (err) {
        if (signal.aborted) return {};
        const detail = err instanceof Error ? err.message : String(err);
        return {
          terminalOutcome: {
            ok: false,
            code: "conflict",
            message: `独立终端已发送退出信号，但子进程清理尚未确认完成：${detail}`,
          },
        };
      }
      if (!deps.stillAuthorized() || signal.aborted) return {};
      const text = hadRunning
        ? "已关闭独立终端并回收子进程"
        : existing.length > 0
          ? "已清理已退出的独立终端及残留子进程"
          : "当前没有运行中的独立终端";
      return {
        terminalOutcome: {
          ok: true,
          text,
          data: { ended: hadRunning },
        },
      };
    }

    if (command === "terminal.read") {
      const all = sessions.filter((s) => !s.design);
      const target = all.find((s) => s.status === "running") ?? all.at(-1);
      if (!target) {
        return {
          terminalOutcome: {
            ok: false,
            code: "conflict",
            message: `当前没有独立终端记录；请先运行 ${HUB_COMMAND} terminal run --stdin`,
          },
        };
      }
      const waitMs = typeof body.waitMs === "number" ? body.waitMs : 0;
      if (waitMs > 0 && target.status === "running") {
        await terminals.waitForActivity(target.id, waitMs, {
          signal,
          wakeOnData: true,
          settleMs: TERMINAL_HUB_READ_SETTLE_MS,
        });
        if (!deps.stillAuthorized() || signal.aborted) return {};
      }
      const current = terminals.get(target.id) ?? target;
      const maxLines = typeof body.lines === "number" ? body.lines : TERMINAL_HUB_LINES_DEFAULT;
      const raw = terminals.read(target.id) ?? "";
      const output = outputTail(Buffer.from(raw, "utf8"), maxLines, TERMINAL_HUB_OUTPUT_MAX_BYTES);
      const header = `独立终端（${formatStatus(current)}，目录：${current.cwd}）`;
      return {
        terminalOutcome: {
          ok: true,
          text: formatOutputBlock(header, output),
          data: { terminal: current, output },
        },
      };
    }

    if (command === "terminal.send") {
      const running = sessions.find((s) => !s.design && s.status === "running");
      if (!running) {
        return {
          terminalOutcome: {
            ok: false,
            code: "conflict",
            message: `当前没有运行中的独立终端；请先运行 ${HUB_COMMAND} terminal run --stdin`,
          },
        };
      }
      const payload =
        typeof body.key === "string"
          ? KEY_SEQUENCES[body.key as TerminalHubKey]
          : `${(body.text as string).replace(/\r?\n/g, "\r")}\r`;
      if (!deps.stillAuthorized() || signal.aborted) return {};
      if (!terminals.write(running.id, payload)) {
        return {
          terminalOutcome: {
            ok: false,
            code: "conflict",
            message: `独立终端已退出；请重新运行 ${HUB_COMMAND} terminal run --stdin`,
          },
        };
      }
      const waitMs = typeof body.waitMs === "number" ? body.waitMs : TERMINAL_HUB_RUN_WAIT_MS;
      await terminals.waitForActivity(running.id, waitMs, { signal });
      if (!deps.stillAuthorized() || signal.aborted) return {};
      const current = terminals.get(running.id) ?? running;
      const raw = terminals.read(running.id) ?? "";
      const output = outputTail(Buffer.from(raw, "utf8"), TERMINAL_HUB_LINES_DEFAULT, TERMINAL_HUB_OUTPUT_MAX_BYTES);
      const header = `已向独立终端发送输入（${formatStatus(current)}，目录：${current.cwd}）`;
      return {
        terminalOutcome: {
          ok: true,
          text: formatOutputBlock(header, output),
          data: { terminal: current, output },
        },
      };
    }

    const opened = await terminals.open(
      resolved.pmId,
      resolved.folderId === undefined ? {} : { folderId: resolved.folderId },
    );
    if (!deps.stillAuthorized() || signal.aborted) return {};
    const cmdText = (body.command as string).replace(/\r?\n/g, "\r");
    if (!terminals.write(opened.terminal.id, `${cmdText}\r`)) {
      return {
        terminalOutcome: {
          ok: false,
          code: "conflict",
          message: `独立终端已退出；请先运行 ${HUB_COMMAND} terminal end 后重试`,
        },
      };
    }
    const waitMs = typeof body.waitMs === "number" ? body.waitMs : TERMINAL_HUB_RUN_WAIT_MS;
    await terminals.waitForActivity(opened.terminal.id, waitMs, { signal });
    if (!deps.stillAuthorized() || signal.aborted) return {};
    const current = terminals.get(opened.terminal.id) ?? opened.terminal;
    const raw = terminals.read(opened.terminal.id) ?? "";
    const output = outputTail(Buffer.from(raw, "utf8"), TERMINAL_HUB_LINES_DEFAULT, TERMINAL_HUB_OUTPUT_MAX_BYTES);
    const header = opened.reused
      ? `已复用运行中终端，如需干净重开先 ${HUB_COMMAND} terminal end（${formatStatus(current)}，目录：${current.cwd}）`
      : `已在独立终端启动命令（${formatStatus(current)}，目录：${current.cwd}）`;
    return {
      terminalOutcome: {
        ok: true,
        text: formatOutputBlock(header, output),
        data: { terminal: current, reused: opened.reused, output },
      },
    };
  } catch (err) {
    if (signal.aborted) return {};
    if (err instanceof TerminalManagerError) return { terminalOutcome: mapManagerError(err) };
    throw err;
  }
}
