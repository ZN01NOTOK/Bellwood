import type { RouterTurnDestination } from "../../../router-stream.ts";
import type { ShellContent } from "../../../components/WorkPanelShell.tsx";
import type { RouterCommandsState, RouterRetries } from "../../../router-commands.ts";

/** What the conversation with Router can reach on every computer. */
export interface RouterActs extends Pick<ShellContent, "clientForDevice" | "storeForDevice"> {
  /** Opens a project, and one of its cards on the message box there. */
  readonly onOpenConversation: (...to: [...Parameters<ShellContent["openDeviceConversation"]>, card?: string]) => void;
  readonly onOpenWorker: ShellContent["openDeviceWorker"];
  readonly onRetry: RouterCommandsState["retryCommand"];
  readonly retries: RouterRetries;
  /** There is more than one computer, so each one is named. */
  readonly isFleet: boolean;
  readonly destination: (to: RouterTurnDestination) => string;
}
