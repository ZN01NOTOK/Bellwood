import type { ShellContent, ShellModel } from "../components/WorkPanelShell.tsx";
import type { DeviceKey } from "../devices.ts";
import type { ConversationId } from "../../shared/index.ts";

/** A conversation of one computer. The same number on another computer is another conversation. */
export interface ChatTarget {
  readonly device: DeviceKey;
  readonly conversationId: ConversationId;
}

export type ChatPlace =
  | { readonly kind: "chat"; readonly target: ChatTarget }
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly text: string }
  | { readonly kind: "none" };

const LOADING: ChatPlace = { kind: "loading" };
const NONE: ChatPlace = { kind: "none" };
const GONE: ChatPlace = { kind: "failed", text: "Project not available yet" };

type Place = Pick<ShellModel, "route" | "routedDevice" | "current" | "state">;
type Resolved = Pick<ShellContent, "routerActive" | "unresolvedProject" | "awaitingCreated" | "active" | "activeId" | "workerLoading">;

/** The project conversation that the address names, never another one in its place. */
export function chatPlaceOf({ route, routedDevice, current, state }: Place, content: Resolved): ChatPlace {
  if (route === null || route.view === "router" || content.routerActive) return NONE;
  if (route.device !== undefined && routedDevice?.key !== current.key) return LOADING;
  if (state.phase !== "ready") return current.status === "connecting" ? LOADING : { kind: "failed", text: "Not connected to this computer yet" };
  if (content.unresolvedProject) return content.awaitingCreated ? LOADING : GONE;
  const { active, activeId } = content;
  if (active === null || activeId === null) {
    if (route.view !== "worker") return GONE;
    return content.workerLoading ? LOADING : { kind: "failed", text: "No project manager to message for this Worker" };
  }
  const isNamed = route.view === "conversation" ? route.id === activeId : route.view === "worker" || route.pmId === active.pm?.id;
  return isNamed ? { kind: "chat", target: { device: current.key, conversationId: activeId } } : LOADING;
}
