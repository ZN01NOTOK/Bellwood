import { useCallback, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { PreviewFile } from "../../../components/FilePreview.tsx";
import { ContentOwner, useClient } from "../../../device-scope.tsx";
import type { DeviceKey } from "../../../devices.ts";
import { useOpenPreview } from "../../../file-preview-host.tsx";
import { cardTarget, holdRead } from "../../../read-scope.ts";
import type { CardOwner } from "../../../read-scope.ts";
import { useServerInfo } from "../../../server-info.tsx";
import { TargetLightbox } from "../../../ui/lightbox.tsx";
import { useUnsavedGuard } from "../../../unsaved-guard.tsx";
import { ChatActsContext, useChatActs } from "../messages/chat-acts.ts";
import type { ChatFile } from "../messages/files.ts";

/** What one part of the conversation with Router opens. Each part can come from another computer, so it needs that computer around it. */
export function EntryActs({ device, pmId, conversationId, uploads = false, children }: CardOwner & {
  device: DeviceKey;
  /** The files are the reader's own. */
  uploads?: boolean;
  children: ReactNode;
}) {
  const { opened, player } = useChatActs();
  const client = useClient();
  const server = useServerInfo();
  const openPreview = useOpenPreview();
  const { guard } = useUnsavedGuard();
  const [picture, setPicture] = useState<PreviewFile | null>(null);
  const owner = useMemo(() => ({ pmId, conversationId }), [pmId, conversationId]);

  const open = useCallback((file: ChatFile, show: (preview: PreviewFile, held: () => boolean) => void) => {
    const { name, mime, size, url, sent, key } = file;
    if (url === null) return;
    const held = holdRead(cardTarget(device, owner));
    const target = sent ? { kind: "sent" as const, ...sent } : uploads ? { kind: "upload" as const, id: key } : null;
    guard(() => {
      if (held()) show({ name, mime, size, url, target }, held);
    });
  }, [device, owner, uploads, guard]);
  const acts = useMemo(() => ({
    device,
    opened,
    player,
    onPicture: (_source: number | string, file: ChatFile) => open(file, setPicture),
    ...(openPreview ? {
      onOpenFile: (file: ChatFile) => open(file, (preview, held) => openPreview({
        origin: "conversation", file: preview, held, returnLabel: null, scope: { client, server }, reading: { position: { top: 0, left: 0 } },
      })),
    } : {}),
  }), [device, opened, player, open, openPreview, client, server]);
  return (
    <ChatActsContext.Provider value={acts}>
      <ContentOwner pmId={pmId} conversationId={conversationId}>{children}</ContentOwner>
      {picture && <TargetLightbox file={picture} src={picture.url} owner={owner} onClose={() => setPicture(null)} />}
    </ChatActsContext.Provider>
  );
}
