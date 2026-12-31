import type { SessionRole } from "../../shared/domain.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import type { SessionCapabilities } from "../../shared/pm-capabilities.ts";
import type { ReadonlyPolicy } from "../../shared/readonly-policy.ts";
import { claudeCapabilityDenyRules, claudeCapabilitySettings, type ClaudeCapabilitySettings } from "./capabilities.ts";
import { CLAUDE_READONLY_PERMISSION_MODE, claudeReadonlyPermissions, claudeReadonlySandbox, type ClaudeReadonlySandbox } from "./readonly-settings.ts";

const HUB_ALLOW_RULE = `Bash(${HUB_COMMAND}:*)`;

export const DEFAULT_PERMISSION_MODE = "auto";
type PermissionMode = typeof DEFAULT_PERMISSION_MODE | typeof CLAUDE_READONLY_PERMISSION_MODE;

// Rules use gitignore syntax: absolute paths start with //, backslashes normalize to /, and [ ] * ? are escaped.
export function stateDirDenyRule(stateDir: string): string {
  const normalized = stateDir.replace(/\\/g, "/").replace(/\/+$/, "");
  const escaped = normalized.replace(/[[\]*?]/g, "\\$&");
  const prefixed = escaped.startsWith("/") ? `/${escaped}` : `//${escaped}`;
  return `Edit(${prefixed}/**)`;
}

// All worktrees of a repo share one auto-memory dir, so Worker writes would reach the PM.
export const WORKER_ENV: Readonly<Record<string, string>> = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };

// Print mode hides the Artifact tool and /design unless this undocumented switch is set (claude 2.1.354).
// Comments are off because a page comment can start a turn that never passed through Bellwood's input flow.
const ARTIFACT_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_ARTIFACT: "1",
  CLAUDE_CODE_ARTIFACT_COMMENTS: "0",
  CLAUDE_CODE_ARTIFACT_COMMENTS_AUTOREACT: "0",
};

interface SessionReadonlyInput {
  policy: ReadonlyPolicy;
  denyWrite: string[];
}

export interface SessionSettingsInput {
  role: SessionRole;
  readonly?: SessionReadonlyInput;
  // macOS /var is /private/var; an unresolved path breaks the sandbox allowlist.
  hubSock?: string;
  stateDir: string;
  // macOS sandboxes cannot nest; claude's own sandbox makes every Bash call exit 71.
  osSandboxed: boolean;
  // Native Windows claude has no built-in sandbox.
  platform?: string;
  capabilities?: SessionCapabilities;
  autoCompactWindow?: number;
}

export interface SessionSettings extends ClaudeCapabilitySettings {
  permissions: { defaultMode: PermissionMode; allow: string[]; deny?: string[] };
  sandbox: PlainSandbox | ClaudeReadonlySandbox;
  autoMemoryEnabled?: false;
  env?: Record<string, string>;
}

interface PlainSandbox {
  enabled?: false;
  network: { allowUnixSockets: string[] };
}

export function buildSessionSettings(input: SessionSettingsInput): SessionSettings {
  const hubAllow = input.hubSock === undefined ? [] : [HUB_ALLOW_RULE];
  const capSettings = input.capabilities ? claudeCapabilitySettings(input.capabilities) : {};
  const capDeny = input.capabilities ? claudeCapabilityDenyRules(input.capabilities) : [];
  if (input.readonly) {
    const { allow, deny: readonlyDeny } = claudeReadonlyPermissions(input.readonly.policy);
    const deny = [...readonlyDeny, ...capDeny];
    const platform = input.platform ?? process.platform;
    if (platform === "win32") {
      return {
        permissions: { defaultMode: CLAUDE_READONLY_PERMISSION_MODE, allow: [...hubAllow, ...allow], deny },
        sandbox: { enabled: false, network: { allowUnixSockets: [] } },
        autoMemoryEnabled: false,
        ...capSettings,
      };
    }
    return {
      permissions: { defaultMode: CLAUDE_READONLY_PERMISSION_MODE, allow: [...hubAllow, ...allow], deny },
      sandbox: claudeReadonlySandbox(input.readonly.policy, { denyWrite: input.readonly.denyWrite, hubSock: input.hubSock }),
      autoMemoryEnabled: false,
      ...capSettings,
    };
  }
  const platform = input.platform ?? process.platform;
  const sandbox: PlainSandbox = {
    network: { allowUnixSockets: platform === "win32" || input.hubSock === undefined ? [] : [input.hubSock] },
  };
  const settings: SessionSettings = { permissions: { defaultMode: DEFAULT_PERMISSION_MODE, allow: hubAllow }, sandbox };
  if (input.role === "pm" && typeof input.autoCompactWindow === "number" && Number.isFinite(input.autoCompactWindow)) {
    const windowTokens = Math.trunc(input.autoCompactWindow);
    // Settings env outranks user settings.json env, keeps key-level merge, and is inherited by buildForkSettings.
    if (windowTokens > 0) settings.env = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(windowTokens) };
  }
  if (input.role === "worker") {
    settings.permissions.deny = [...(settings.permissions.deny ?? []), stateDirDenyRule(input.stateDir)];
    settings.autoMemoryEnabled = false;
    if (input.osSandboxed) sandbox.enabled = false;
  }
  if (capDeny.length > 0) settings.permissions.deny = [...(settings.permissions.deny ?? []), ...capDeny];
  return { ...settings, ...capSettings };
}

export function sessionEnv(role: SessionRole, artifacts = false): Readonly<Record<string, string>> {
  return { ...(role === "worker" ? WORKER_ENV : {}), ...(artifacts ? ARTIFACT_ENV : {}) };
}

// Verified on claude 2.1.314: without these layers the copy could Write, Edit, and write files via Bash.
export const FORK_PERMISSION_MODE = "dontAsk";
// A whole-tool deny removes the tool from the list and breaks the prompt cache.
export const FORK_DENY_RULES: readonly string[] = ["Edit(//**)"];
// PreToolUse exit code 2 blocks the call and shows stderr to the model; base64 + node works identically across sh, cmd.exe, and pwsh.
const FORK_DENY_MESSAGE_B64 = Buffer.from(
  "这是复制出来只写交接的一份：不能调用任何工具，直接把交接写成这一轮的回复。\n",
  "utf8",
).toString("base64");
export const FORK_DENY_ALL_HOOK = {
  matcher: "*",
  hooks: [{ type: "command", command: `node -e "process.stderr.write(Buffer.from('${FORK_DENY_MESSAGE_B64}','base64'));process.exit(2)"` }],
} as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const arrayOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function buildForkSettings(settings: object): Record<string, unknown> {
  const base = settings as Record<string, unknown>;
  const permissions = isRecord(base.permissions) ? base.permissions : {};
  const hooks = isRecord(base.hooks) ? base.hooks : {};
  return {
    ...base,
    permissions: { ...permissions, defaultMode: FORK_PERMISSION_MODE, deny: [...arrayOf(permissions.deny), ...FORK_DENY_RULES] },
    hooks: { ...hooks, PreToolUse: [...arrayOf(hooks.PreToolUse), FORK_DENY_ALL_HOOK] },
    disableAllHooks: false,
  };
}
