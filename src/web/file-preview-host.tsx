import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { previewKindOfFile } from "./components/FileActions.tsx";
import { FilePreview } from "./components/FilePreview.tsx";
import { ImageLightbox } from "./components/ImageLightbox.tsx";
import { useClient, useContentOwner } from "./device-scope.tsx";
import { cardTarget, holdRead, onReadScopeRemoved, readDevice } from "./read-scope.ts";
import { useServerInfo } from "./server-info.tsx";
import type { PreviewFile } from "./components/FilePreview.tsx";
import type { FileReading } from "./use-kept-scroll.ts";

interface OpenedFile {
  file: PreviewFile;
  /** From `holdRead` when it was opened. The next project can have the same number and so keep the page, but not the file. */
  held: () => boolean;
}

export interface WorkPanelPreview extends OpenedFile {
  origin: "conversation";
  scope?: { client: ReturnType<typeof useClient>; server: ReturnType<typeof useServerInfo> };
  returnLabel: string | null;
  /** Where the reader is in it. It comes back together with the preview. */
  reading?: FileReading;
}

export interface FilePreviewHostApi {
  activePreview: WorkPanelPreview | null;
  openPreview: (preview: WorkPanelPreview) => void;
  closePreview: () => void;
}

const always = () => true;
/** Renders again once `held` turns false. Losing the connection does not do that. */
const useHeld = (held: () => boolean): boolean => useSyncExternalStore(onReadScopeRemoved, held);

export function useWorkPanelPreview<Scope>(scope: Scope | null, returnLabel: string | null) {
  const [opened, setOpened] = useState<{ scope: typeof scope; preview: WorkPanelPreview } | null>(null);
  const closePreview = useCallback(() => setOpened(null), []);
  const openPreview = useCallback((preview: WorkPanelPreview) => {
    if (scope !== null) setOpened({ scope, preview: { ...preview, returnLabel } });
  }, [scope, returnLabel]);
  const held = useHeld(opened?.preview.held ?? always);
  const activePreview = opened && held && opened.scope === scope ? opened.preview : null;
  useEffect(() => { if (opened && !activePreview) closePreview(); }, [opened, activePreview, closePreview]);
  return useMemo(() => ({
    activePreview, openPreview, closePreview,
  }), [activePreview, openPreview, closePreview]);
}

const OpenPreview = createContext<FilePreviewHostApi["openPreview"] | null>(null);
const Host = createContext<FilePreviewHostApi | null>(null);

export function FilePreviewHostProvider({ value, children }: { value: FilePreviewHostApi; children: ReactNode }) {
  return <Host.Provider value={value}><OpenPreview.Provider value={value.openPreview}>{children}</OpenPreview.Provider></Host.Provider>;
}

export const useOpenPreview = () => useContext(OpenPreview);
export const useFilePreviewHost = () => useContext(Host);

function OpenedDialog({ file, held, onClose }: OpenedFile & { onClose: () => void }) {
  const shown = useHeld(held);
  useEffect(() => { if (!shown) onClose(); }, [shown, onClose]);
  if (!shown) return null;
  const Viewer = previewKindOfFile(file) === "image" ? ImageLightbox : FilePreview;
  return <Viewer file={file} open onOpenChange={open => { if (!open) onClose(); }} />;
}

export function useConversationFilePreview() {
  const openPreview = useOpenPreview();
  const client = useClient();
  const server = useServerInfo();
  const owner = useContentOwner();
  const [opened, setOpened] = useState<OpenedFile | null>(null);
  const close = useCallback(() => setOpened(null), []);
  return {
    openFile(file: PreviewFile) {
      const held = holdRead(cardTarget(readDevice(client.device), owner));
      if (openPreview && previewKindOfFile(file) !== "image") openPreview({ origin: "conversation", file, held, returnLabel: null, scope: { client, server }, reading: { position: { top: 0, left: 0 } } });
      else setOpened({ file, held });
    },
    dialog: opened && <OpenedDialog file={opened.file} held={opened.held} onClose={close} />,
  };
}
