import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { agentSeatOf } from "../shared/agent-seat.ts";
import { HUB_HELP_ONLY_COMMANDS } from "../shared/hub.ts";
import { launchFingerprint } from "../shared/launch.ts";
import { taskGraphSkillCatalogEntry } from "../shared/task-graph-skill.ts";
import { renderHubManual } from "../shared/hub-manual.ts";
import { AGENT_VENDORS } from "../shared/vendors.ts";
import { buildFingerprintPrompt, buildSystemPrompt, deriveCapabilitiesBoundary, deriveSandboxBoundary } from "./prompt.ts";
import { fingerprintPromptOf, projectContext, TEST_MEMORY_DIR, workerContext } from "./test-helpers.ts";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

// Updating any pinned hash restarts live sessions and triggers a one-time full cache write per session.
const PINNED_PM_HUB_MANUAL_SHA = "2f7b8c489d7c15488a38b7433d454f458d99d5ec61a0ac68fc3758b469236f39";
const PINNED_SKILL_CATALOG_SHA = "f9de34b4ffdfa1328f458de709cfe2a8da8cb701c26e8ff4db7408f8434be5a2";
const PINNED_PM_FINGERPRINT_PROMPT_SHA = "22de8e478b77ce9879a3cbda6f5d8d1cea9375d96005e816590771d2b0944ab1";
const PINNED_WORKER_FINGERPRINT_PROMPT_SHA = "0c94a045ebb2e12fee7a17ea28e57cdf57374318292d8f782f9a2ea64a375300";

const CACHE_REBUILD_HINT =
  "Changing this prefix restarts every live session and forces a one-time full prompt-cache rebuild; if intentional, update the hash and state the cache cost in the PR description.";

describe("S8: launch fingerprint prefix guard (prompt cache stability)", () => {
  it("pins the PM hub manual so help-only hub commands never alter live system prompts", () => {
    expect(Object.keys(HUB_HELP_ONLY_COMMANDS).length).toBeGreaterThan(0);
    expect(sha256(renderHubManual("pm", "claude")), CACHE_REBUILD_HINT).toBe(PINNED_PM_HUB_MANUAL_SHA);
  });

  it("pins taskGraphSkillCatalogEntry so manual body updates never restart PM sessions", () => {
    expect(sha256(taskGraphSkillCatalogEntry()), CACHE_REBUILD_HINT).toBe(PINNED_SKILL_CATALOG_SHA);
  });

  it("pins canonical PM and Worker fingerprint prompts and confirms memory edits keep the PM fingerprint unchanged", () => {
    const pmBase = fingerprintPromptOf(projectContext(), "/work/foo");
    const pmEdited = fingerprintPromptOf(
      projectContext({
        pm: { id: 1, name: "小林", vendor: "claude", persona: "- 完全不同的记忆", personaRevision: 9 },
      }),
      "/work/foo",
    );
    expect(sha256(pmBase), CACHE_REBUILD_HINT).toBe(PINNED_PM_FINGERPRINT_PROMPT_SHA);
    expect(launchFingerprint({ prompt: pmEdited, settings: "", skills: taskGraphSkillCatalogEntry() })).toBe(
      launchFingerprint({ prompt: pmBase, settings: "", skills: taskGraphSkillCatalogEntry() }),
    );

    const workerBase = fingerprintPromptOf(workerContext(), "/data/worktrees/1/5");
    expect(sha256(workerBase), CACHE_REBUILD_HINT).toBe(PINNED_WORKER_FINGERPRINT_PROMPT_SHA);

    const roleWorkerA = fingerprintPromptOf(
      { ...workerContext(), workerRole: { roleId: 1, name: "审查", revision: 1, resident: "- [rule] v1" } },
      "/data/worktrees/1/5",
    );
    const roleWorkerB = fingerprintPromptOf(
      { ...workerContext(), workerRole: { roleId: 1, name: "审查", revision: 1, resident: "- [rule] completely changed" } },
      "/data/worktrees/1/5",
    );
    expect(roleWorkerB).toBe(roleWorkerA);

    const readonlyRoleA = fingerprintPromptOf(
      { ...workerContext({ readonly: true }), workerRole: { roleId: 1, name: "审查", revision: 1, resident: "- [rule] v1" } },
      "/data/worktrees/1/5",
    );
    const readonlyRoleB = fingerprintPromptOf(
      { ...workerContext({ readonly: true }), workerRole: { roleId: 1, name: "审查", revision: 1, resident: "- [rule] v2" } },
      "/data/worktrees/1/5",
    );
    expect(readonlyRoleB).toBe(readonlyRoleA);
  });

  it("keeps worker_readonly static prefix shared across sessions and keeps buildFingerprintPrompt stable across capability policy edits", () => {
    for (const vendor of AGENT_VENDORS) {
      const seatA = agentSeatOf(workerContext({ readonly: true, id: 10, title: "A" }), TEST_MEMORY_DIR);
      const seatB = agentSeatOf(
        {
          ...workerContext({ readonly: true, id: 20, title: "B", workspace: "main", worktreePath: null, branch: null }),
          pm: { id: 2, name: "阿周", persona: "" },
          project: null,
        },
        TEST_MEMORY_DIR,
      );
      expect(seatA.kind, vendor).toBe("worker_readonly");
      expect(seatB.kind, vendor).toBe("worker_readonly");
      const a = buildSystemPrompt(seatA, vendor, { cwd: "/w/a" });
      const b = buildSystemPrompt(seatB, vendor, { cwd: "/w/b" });
      expect(a.slice(0, a.indexOf("# 你的工作区")), vendor).toBe(b.slice(0, b.indexOf("# 你的工作区")));
      expect(a.slice(0, a.indexOf("# 你的工作区")), vendor).not.toBe(
        buildSystemPrompt(agentSeatOf(workerContext({ readonly: false }), TEST_MEMORY_DIR), vendor, { cwd: "/w/a" }).slice(
          0,
          buildSystemPrompt(agentSeatOf(workerContext({ readonly: false }), TEST_MEMORY_DIR), vendor, { cwd: "/w/a" }).indexOf("# 你的工作区"),
        ),
      );
    }

    const seat = agentSeatOf(workerContext(), TEST_MEMORY_DIR);
    const baseRuntime = {
      workspace: { kind: "worktree" as const, cwd: "/data/worktrees/1/5", mainFolder: "/work/foo", writableAddDirs: [] },
      sandbox: deriveSandboxBoundary({ vendor: "claude", platform: "darwin", readonly: false, osSandboxed: true }),
    };
    const fpInherit = buildFingerprintPrompt(seat, "claude", {
      cwd: "/data/worktrees/1/5",
      runtime: { ...baseRuntime, capabilities: deriveCapabilitiesBoundary({ mode: "inherit" }) },
    });
    const fpNone = buildFingerprintPrompt(seat, "claude", {
      cwd: "/data/worktrees/1/5",
      runtime: { ...baseRuntime, capabilities: deriveCapabilitiesBoundary({ mode: "none" }) },
    });
    const fpCustom = buildFingerprintPrompt(seat, "claude", {
      cwd: "/data/worktrees/1/5",
      runtime: { ...baseRuntime, capabilities: deriveCapabilitiesBoundary({ mode: "custom", allow: ["mcp:docs"] }) },
    });
    expect(fpNone).toBe(fpInherit);
    expect(fpCustom).toBe(fpInherit);

    const fpUnsandboxed = buildFingerprintPrompt(seat, "claude", {
      cwd: "/data/worktrees/1/5",
      runtime: {
        ...baseRuntime,
        sandbox: deriveSandboxBoundary({ vendor: "claude", platform: "darwin", readonly: false, osSandboxed: false }),
      },
    });
    expect(fpUnsandboxed).not.toBe(fpInherit);
  });
});
