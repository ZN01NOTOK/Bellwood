import type { ConversationId, PmId } from "../../../shared/index.ts";
import type { WorkPanelPreview } from "../../file-preview-host.tsx";
import type { InfoPage } from "../../info-rows.ts";
import type { Route } from "../../route.ts";
import type { SideChatDraftView } from "../../side-panel.ts";

export type PanelContent =
  | { readonly kind: "reader"; readonly preview: WorkPanelPreview }
  | { readonly kind: "side-chat-draft"; readonly draft: SideChatDraftView }
  | { readonly kind: "files"; readonly pmId: PmId }
  /** A Worker or a side chat that was sent. */
  | { readonly kind: "worker"; readonly conversationId: ConversationId }
  | { readonly kind: "profile"; readonly pmId: PmId; readonly page: InfoPage | null }
  | { readonly kind: "terminal" }
  | { readonly kind: "work" };

export interface PanelInput {
  readonly route: Route | null;
  readonly railOpen: boolean;
  readonly preview?: WorkPanelPreview | null;
  readonly draft?: SideChatDraftView | null;
  /** Whether this page of the panel shows the terminal. */
  readonly terminal?: boolean;
}

/** What the right column shows, or null when it is closed. The first of these wins, so what the user opened last is never hidden. */
export function panelContentOf({ route, railOpen, preview, draft, terminal = false }: PanelInput): PanelContent | null {
  if (preview) return { kind: "reader", preview };
  if (route === null || route.view === "router" || route.view === "settings") return null;
  if (draft) return { kind: "side-chat-draft", draft };
  if (route.view === "files") return { kind: "files", pmId: route.pmId };
  if (route.view === "worker") return { kind: "worker", conversationId: route.id };
  if (route.view === "profile") return { kind: "profile", pmId: route.pmId, page: route.page ?? null };
  if (terminal) return { kind: "terminal" };
  return railOpen ? { kind: "work" } : null;
}
