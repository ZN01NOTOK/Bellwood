import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { previewKindOfFile } from "./components/FileActions.tsx";
import { FilePreview } from "./components/FilePreview.tsx";
import { ImageLightbox } from "./components/ImageLightbox.tsx";
import { useClient } from "./device-scope.tsx";
import { useServerInfo } from "./server-info.tsx";
import type { PreviewFile } from "./components/FilePreview.tsx";

export interface WorkPanelPreview {
  origin: "conversation";
  scope?: { client: ReturnType<typeof useClient>; server: ReturnType<typeof useServerInfo> };
  file: PreviewFile;
  returnLabel: string | null;
}

export interface FilePreviewHostApi {
  activePreview: WorkPanelPreview | null;
  openPreview: (preview: WorkPanelPreview) => void;
  closePreview: () => void;
}

export function useWorkPanelPreview<Scope>(scope: Scope | null, returnLabel: string | null) {
  const [opened, setOpened] = useState<{ scope: typeof scope; preview: WorkPanelPreview } | null>(null);
  const closePreview = useCallback(() => setOpened(null), []);
  const openPreview = useCallback((preview: WorkPanelPreview) => {
    if (scope !== null) setOpened({ scope, preview: { ...preview, returnLabel } });
  }, [scope, returnLabel]);
  const activePreview = opened && opened.scope === scope ? opened.preview : null;
  useEffect(() => { if (opened && !activePreview) closePreview(); }, [opened, activePreview, closePreview]);
  return useMemo(() => ({
    activePreview, openPreview, closePreview,
    restorePreview: activePreview ? () => setOpened(opened) : null,
  }), [activePreview, openPreview, closePreview, opened]);
}

const OpenPreview = createContext<FilePreviewHostApi["openPreview"] | null>(null);
const Host = createContext<FilePreviewHostApi | null>(null);

export function FilePreviewHostProvider({ value, children }: { value: FilePreviewHostApi; children: ReactNode }) {
  return <Host.Provider value={value}><OpenPreview.Provider value={value.openPreview}>{children}</OpenPreview.Provider></Host.Provider>;
}

export const useOpenPreview = () => useContext(OpenPreview);
export const useFilePreviewHost = () => useContext(Host);

export function useConversationFilePreview() {
  const openPreview = useOpenPreview();
  const client = useClient();
  const server = useServerInfo();
  const [fallback, setFallback] = useState<PreviewFile | null>(null);
  const [image, setImage] = useState<PreviewFile | null>(null);
  return {
    openFile(file: PreviewFile) {
      if (previewKindOfFile(file) === "image") setImage(file);
      else if (openPreview) openPreview({ origin: "conversation", file, returnLabel: null, scope: { client, server } });
      else setFallback(file);
    },
    dialog: <>
      {fallback && <FilePreview file={fallback} open onOpenChange={open => { if (!open) setFallback(null); }} />}
      {image && <ImageLightbox file={image} open onOpenChange={open => { if (!open) setImage(null); }} />}
    </>,
  };
}
