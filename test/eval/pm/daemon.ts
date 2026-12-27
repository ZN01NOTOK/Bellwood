import { join, dirname } from "node:path";
import { VENDOR_LIST } from "../../../src/shared/index.ts";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { OS_SANDBOX_BACKENDS, type OsSandboxBackend } from "../../../src/daemon/driver/write-scope.ts";
import { runDaemonProcess } from "../../../src/daemon/entry.ts";

const fake = fileURLToPath(new URL("../../fake-claude/fake-claude.ts", import.meta.url));
const state = process.env.FAKE_CLAUDE_STATE;
if (process.platform !== "linux" || !state || process.env.AGENT_HUB_HOME !== join(dirname(state), "home") ||
    homedir() !== join(dirname(state), "user-home") || process.env.FAKE_CLAUDE_SCRIPT !== join(state, "script.json") ||
    process.env.FAKE_CLAUDE_PROBE || !VENDOR_LIST.every(({ id, cli }) =>
      process.env[cli.envVar] === (id === "claude" ? fake : join(state, "no-" + id)))) throw Error("Requires isolated fake CLI");
const wrap = (base: Parameters<OsSandboxBackend["wrap"]>[0]) => {
  if (base.command !== fake) throw Error("Only the fake CLI is allowed");
  return base;
};
OS_SANDBOX_BACKENDS[process.platform] = { available: () => true, wrap, wrapReadonly: wrap };
await runDaemonProcess({ userHome: homedir() });
