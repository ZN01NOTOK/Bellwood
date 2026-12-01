import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

// npm resolves relative paths against process.cwd(), so callers run this in the directory the service starts in.
export async function npmCacheDir(npmCli: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    // Load npm's own configuration without starting its cache or log writers.
    const requireFromNpm = createRequire(npmCli);
    const Config = requireFromNpm("@npmcli/config");
    const definitions = requireFromNpm("@npmcli/config/lib/definitions");
    const config = new Config({ ...definitions, npmPath: dirname(dirname(npmCli)),
      argv: [process.execPath, npmCli, "exec"], env, cwd: process.cwd() });
    await config.load();
    const cache: unknown = config.get("cache");
    return typeof cache === "string" && cache ? resolve(cache) : undefined;
  } catch {
    return undefined;
  }
}
