import { assertDaemonSocketPathsFit, resolveHubPaths, type HubPaths } from "../shared/paths.ts";
import { StartupError } from "./startup-error.ts";

export function resolveStartupPaths(env: Record<string, string | undefined>, userHome: string): HubPaths {
  const paths = resolveHubPaths(env, userHome);
  try {
    assertDaemonSocketPathsFit(paths);
  } catch (cause) {
    throw new StartupError("socket_path_too_long", cause instanceof Error ? cause.message : String(cause), { cause });
  }
  return paths;
}
