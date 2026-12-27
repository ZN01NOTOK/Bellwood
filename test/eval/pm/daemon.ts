import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { OS_SANDBOX_BACKENDS, type OsSandboxBackend } from "../../../src/daemon/driver/write-scope.ts";
import { runDaemonProcess } from "../../../src/daemon/entry.ts";

const fake = fileURLToPath(new URL("../../fake-claude/fake-claude.ts", import.meta.url));
if (!process.env.FAKE_CLAUDE_STATE || process.env.AGENT_HUB_CLAUDE !== fake) throw Error("Requires isolated fake CLI");
const wrap = (base: Parameters<OsSandboxBackend["wrap"]>[0]) => {
  if (base.command !== fake) throw Error("Only the fake CLI is allowed");
  return base;
};
OS_SANDBOX_BACKENDS[process.platform] = { available: () => true, wrap, wrapReadonly: wrap };
await runDaemonProcess({ userHome: homedir() });
