import type { ShellContent } from "../../../components/WorkPanelShell.tsx";
import type { RouterCommandsState, RouterRetries } from "../../../router-commands.ts";

/** What the conversation with Router can reach on every computer. */
export interface RouterActs extends Pick<ShellContent, "clientForDevice" | "storeForDevice"> {
  readonly onOpenConversation: ShellContent["openDeviceConversation"];
  readonly onOpenWorker: ShellContent["openDeviceWorker"];
  readonly onRetry: RouterCommandsState["retryCommand"];
  readonly retries: RouterRetries;
  /** There is more than one computer, so each one is named. */
  readonly isFleet: boolean;
}
