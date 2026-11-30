import { useRef, useState } from "react";
import { MAX_OPEN_SIDE_CHATS_PER_PM } from "../shared/index.ts";
import { useClient } from "./device-scope.tsx";
import { errorText, newClientId } from "./format.ts";
import { uploadFiles, type DraftSlot, type StagedFiles } from "./upload.ts";

export function useStartSideChat(pmId: number | null, openCount: number, draft: DraftSlot, staging: StagedFiles, onOpen: (id: number) => void) {
  const client = useClient();
  const pending = useRef(false);
  const retry = useRef<{ text: string; files: File[]; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function start(move: boolean) {
    if (pmId === null || pending.current) return;
    if (openCount >= MAX_OPEN_SIDE_CHATS_PER_PM) { setError("End an open side chat first"); return; }
    pending.current = true;
    setBusy(true);
    setError("");
    const text = move ? draft.get().trim() : "";
    const files = move ? staging.files.map(item => item.file) : [];
    const previous = retry.current;
    const id = previous && previous.text === text && files.length === previous.files.length && files.every((file, i) => file === previous.files[i])
      ? previous.id : newClientId();
    retry.current = { text, files, id };
    try {
      const attachments = await uploadFiles(files, client);
      const { conversationId } = await client.startSideChat(pmId, { clientId: id, initialText: text, attachmentIds: attachments.map(file => file.id) });
      retry.current = null;
      if (move) { draft.clearIfMatch(text); staging.removeSent(files); }
      onOpen(conversationId);
    } catch (cause) { setError(errorText(cause).text); }
    finally { pending.current = false; setBusy(false); }
  }
  return { start, busy, error };
}
