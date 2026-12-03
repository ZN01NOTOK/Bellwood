import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { HUB_HELP_ONLY_COMMANDS } from "../shared/hub.ts";
import { launchFingerprint } from "../shared/launch.ts";
import { taskGraphSkillCatalogEntry } from "../shared/task-graph-skill.ts";
import { renderHubManual } from "../shared/hub-manual.ts";
import { fingerprintPromptOf, projectContext, workerContext } from "./test-helpers.ts";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

// Updating any pinned hash restarts live sessions and triggers a one-time full cache write per session.
const PINNED_PM_HUB_MANUAL_SHA = "d76dd1802e57ff08210553388d8042d93d6474651b6a468a466544e700a3ab57";
const PINNED_SKILL_CATALOG_SHA = "f9de34b4ffdfa1328f458de709cfe2a8da8cb701c26e8ff4db7408f8434be5a2";
const PINNED_PM_FINGERPRINT_PROMPT_SHA = "91415381d62a4e25b09faf22586f976a0926d196c022fd241ba6ff944b18a73a";
const PINNED_WORKER_FINGERPRINT_PROMPT_SHA = "22977d852fe59b0b552203c11ed8186db22f7ea355e1e0ea82dd69c03fc5ffe6";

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
  });
});
