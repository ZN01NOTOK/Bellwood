import { join } from "node:path";
import { createLedger } from "../../src/daemon/ledger/index.ts";
import { openStore } from "../../src/daemon/store/index.ts";
import { loginUrl, startUiServer } from "../../src/daemon/ui-server/index.ts";
import { ENV_HOME } from "../../src/shared/index.ts";
import { resolveHubPaths } from "../../src/shared/paths.ts";
import type { IsolatedDaemon } from "../ui-polish/seed.ts";

// The UI and ledger run without an action dispatcher, so no Worker processes can start.
export async function startSideChatServer(home: string, workerPlatform?: NodeJS.Platform, now?: () => number, deviceName?: () => string): Promise<IsolatedDaemon & { ledger: ReturnType<typeof createLedger> }> {
  const paths = resolveHubPaths({ [ENV_HOME]: home }, home);
  const { db } = openStore(paths);
  const ledger = createLedger(db, {
    dataHome: home, pmHomeRoot: paths.pmHomeDir, worktreesDir: paths.worktreesDir,
    osSandboxed: () => true, readonlyKernelSandboxed: () => true, workerPlatform, ...(deviceName ? { deviceName } : {}), ...(now ? { now } : {}),
  });
  const token = crypto.randomUUID();
  const ui = await startUiServer({
    ledger, db, token, port: 0, staticDir: join(process.cwd(), "dist/web"),
    uploadsDir: paths.uploadsDir, sentFilesDir: paths.sentFilesDir,
  });
  return {
    ledger,
    origin: `http://127.0.0.1:${ui.port}`,
    loginUrl: loginUrl(ui.port, token),
    async stop() {
      await ui.close();
      ledger.close();
      db.close();
    },
  };
}
