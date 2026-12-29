import { useRef } from "react";
import { useStore } from "zustand";
import { saveDrafts } from "../../auto-reload.ts";
import { ApiError } from "../../client.ts";
import type { ShellContent, ShellModel } from "../../components/WorkPanelShell.tsx";
import { newClientId, webErrorText } from "../../format.ts";
import { holdRead } from "../../read-scope.ts";
import { sideChatOwner, submitSideChatDraft } from "../../side-chat-draft.ts";
import { openSideChatsOfPm } from "../../side-chat-selectors.ts";
import type { SideChatDraftView } from "../../side-panel.ts";
import type { DraftSlot } from "../../upload.ts";
import type { SideChatStart } from "../../use-side-chat.ts";
import { activate, replaceDraft } from "./tabs/list.ts";
import type { useTabs } from "./tabs/use-tabs.ts";

interface Request {
  files: File[];
  ids?: string[];
  dismissed?: boolean;
  error?: string;
}
const requests = new WeakMap<DraftSlot, Request>();

function sameFiles(a: File[], b: File[]) {
  return a.length === b.length && a.every((file, i) => file === b[i]);
}

export function useSideDraft(model: ShellModel, c: ShellContent, tabs: ReturnType<typeof useTabs>) {
  const header = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLButtonElement>(null);
  const pm = c.active?.pm;
  const deviceKey = model.current.key;
  const key = "side-chat:" + c.keyOf(c.activeId ?? 0);
  const text = c.drafts.of(key);
  const staging = c.staging.of(key);
  const attempt = useStore(text.attempt!);
  const request = requests.get(text);
  const draft: SideChatDraftView | null = pm && c.activeId && tabs.key === "draft"
    ? { deviceKey, pmId: pm.id, pmConversationId: c.activeId, returnTarget: { kind: "conversation" } } : null;
  const isCurrent = () => tabs.currentKey.current.owner === tabs.owner && tabs.currentKey.current.key === tabs.key;
  const files = staging.files.map(f => f.file);
  const missing = attempt?.files && (!request || !sameFiles(files, request.files));
  const unknown = !!attempt && (!request?.dismissed || pm?.archivedAt != null);
  const { list } = tabs;
  async function submit(words: string, sent: File[]) {
    if (!draft || staging.busy || words !== text.get().trim() || text.attempt!.getState() !== attempt) return false;
    const retry = !!attempt && !(attempt.files && !request?.ids) && !missing && (!request ? !sent.length : sameFiles(sent, request.files));
    if (attempt && !retry && !request?.dismissed) return false;
    const held = holdRead(sideChatOwner(draft));
    const clientId = retry ? attempt.id : newClientId();
    const client = model.hub.client;
    const active: Request = { files: sent };
    requests.set(text, active);
    // Keep an attachment-only draft alive while its files upload offscreen.
    const release = text.store.subscribe(() => {});
    try {
      const result = retry && request?.ids ? await client.startSideChat(draft.pmId, { clientId, initialText: words, attachmentIds: active.ids = request.ids })
        : await submitSideChatDraft({
          draft, text: words, files: sent, clientId, client, replay: !!retry,
          openSideChatCount: openSideChatsOfPm(model.state, draft.pmId).length,
          onStart(ids) {
            active.ids = ids;
            text.attempt!.setState({ id: clientId, files: !!sent.length }, true);
            saveDrafts();
          },
        });
      if (!held() || requests.get(text) !== active || text.attempt!.getState()?.id !== clientId) return false;
      requests.delete(text);
      text.attempt!.setState(undefined, true);
      text.clearIfMatch(words);
      staging.removeSent(sent);
      saveDrafts();
      replaceDraft(list, result.conversationId);
      if (isCurrent() && !tabs.currentKey.current.settings) c.openWorkerConversation(result.conversationId, true);
      tabs.refresh();
      return true;
    } catch (error) {
      if (!held() || requests.get(text) !== active) return false;
      const rejected = error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408;
      if (!active.ids || (rejected && (!retry || error.raw.includes("End an open side chat first")))) {
        text.attempt!.setState(undefined, true);
        active.error = webErrorText(error).text;
        saveDrafts();
      }
      if (!list.tabs.has("draft")) {
        activate(list, "draft", undefined, false);
        tabs.refresh();
      }
      return false;
    } finally {
      release();
    }
  }
  const start: SideChatStart | null = draft && pm ? {
    draft, text, staging, submit, busy: staging.busy, failure: null, error: request?.error ?? "", archivedAt: pm.archivedAt,
    ...(unknown && !staging.busy ? { uncertain: {
      missing: !!missing,
      dismiss() {
        requests.set(text, { ...request, files: request?.files ?? [], dismissed: true });
        text.attempt!.setState({ ...attempt }, true);
      },
    } } : {}),
  } : null;
  return { draft, start, header, title, open: () => tabs.open("draft"), hasDraft: !!attempt || !!text.get() || !!files.length };
}
