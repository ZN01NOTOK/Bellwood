import { useCallback } from "react";
import type { PreviewFile } from "../../../components/FilePreview.tsx";
import { useClient } from "../../../device-scope.tsx";
import { useOpenPreview } from "../../../file-preview-host.tsx";
import { holdRead, readDevice } from "../../../read-scope.ts";
import { useServerInfo } from "../../../server-info.tsx";
import { useUnsavedGuard } from "../../../unsaved-guard.tsx";
import type { ChatFile } from "../../chat/index.tsx";

export function useChatFile(pmId: number | null, conversationId: number | null) {
  const open = useOpenPreview();
  const client = useClient();
  const server = useServerInfo();
  const { guard } = useUnsavedGuard();
  return useCallback(({ name, mime, size, url, sent, key }: ChatFile) => {
    if (!open || url === null || conversationId === null) return;
    const held = holdRead({ device: readDevice(client.device), pmId, conversationId });
    const file: PreviewFile = { name, mime, size, url, target: sent ? { kind: "sent", ...sent } : { kind: "upload", id: key } };
    guard(() => {
      if (held()) open({ origin: "conversation", file, held, returnLabel: null, scope: { client, server }, reading: { position: { top: 0, left: 0 } } });
    });
  }, [client, server, open, guard, pmId, conversationId]);
}
