import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { writeFileAtomicSyncWithRetry } from "../../daemon/platform/index.ts";
import { AGY_RULES_WORKSPACE_DIR, writeAgyPromptRules } from "./rules.ts";

// Starting with `node` avoids cmd.exe outer-quote stripping and PowerShell string-literal evaluation.
export function nodeScriptHookCommand(scriptPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const forward = scriptPath.replace(/\\/g, "/");
    if (/[$`"%!]/u.test(forward)) {
      const urlB64 = Buffer.from(pathToFileURL(scriptPath).href, "utf8").toString("base64");
      return `node -e "import(Buffer.from('${urlB64}','base64').toString('utf8'))"`;
    }
    return `node "${forward}"`;
  }
  const execPath = process.execPath;
  return `'${execPath.replaceAll("'", "'\\''")}' '${scriptPath.replaceAll("'", "'\\''")}'`;
}

export function writeAgyHookScript(
  hooksDir: string,
  fileName: string,
  source: string,
  platform: NodeJS.Platform = process.platform,
): string {
  mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  const scriptPath = join(hooksDir, fileName);
  writeFileAtomicSyncWithRetry(scriptPath, source, { mode: 0o600 });
  return nodeScriptHookCommand(scriptPath, platform);
}

export function denyHookCommand(
  reason: string,
  platform: NodeJS.Platform = process.platform,
  scriptTarget?: { hooksDir: string; fileName: string },
): string {
  const reply = JSON.stringify({ decision: "deny", reason });
  if (scriptTarget !== undefined) {
    return writeAgyHookScript(
      scriptTarget.hooksDir,
      scriptTarget.fileName,
      `process.stdout.write(${JSON.stringify(`${reply}\n`)});\n`,
      platform,
    );
  }
  if (platform === "win32") {
    const b64 = Buffer.from(`${reply}\n`, "utf8").toString("base64");
    return `node -e "process.stdout.write(Buffer.from('${b64}','base64'))"`;
  }
  return `printf '%s\\n' '${reply.replaceAll("'", "'\\''")}'`;
}

export function defaultAgyScheduleHooks(
  platform: NodeJS.Platform = process.platform,
  hooksDir?: string,
): Record<string, unknown> {
  // The headless stream does not finish the turn while a built-in timer is pending.
  return {
    "bellwood-schedule": {
      PreToolUse: [
        {
          matcher: "^schedule$",
          hooks: [
            {
              type: "command",
              command: denyHookCommand(
                "Built-in timers are disabled in Bellwood. Use hub schedule for scheduled work.",
                platform,
                hooksDir ? { hooksDir, fileName: "deny-schedule.mjs" } : undefined,
              ),
            },
          ],
        },
      ],
    },
  };
}

export function prepareAgyLaunchWorkspace(
  promptFile: string,
  skillsDir?: string,
  hooks: Record<string, unknown> = defaultAgyScheduleHooks(),
): string {
  const workspace = writeAgyPromptRules(promptFile, skillsDir) ?? join(dirname(promptFile), AGY_RULES_WORKSPACE_DIR);
  const agentsDir = join(workspace, ".agents");
  mkdirSync(agentsDir, { recursive: true, mode: 0o700 });
  writeFileAtomicSyncWithRetry(join(agentsDir, "hooks.json"), JSON.stringify(hooks), { mode: 0o600 });
  return workspace;
}
