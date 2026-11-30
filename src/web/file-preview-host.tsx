import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { FilePreview } from "./components/FilePreview.tsx";
import { useClient } from "./device-scope.tsx";
import { useServerInfo } from "./server-info.tsx";
import type { PreviewFile } from "./components/FilePreview.tsx";
import type { StagedFiles } from "./upload.ts";

export type WorkPanelPreview =
  | {
      origin: "staged";
      file: PreviewFile;
      stagedKey: string;
      conversationKey: string;
      returnLabel: string | null;
    }
  | {
      origin: "conversation";
      scope?: { client: ReturnType<typeof useClient>; server: ReturnType<typeof useServerInfo> };
      file: PreviewFile;
      returnLabel: string | null;
    };

export interface FilePreviewHostApi {
  activePreview: WorkPanelPreview | null;
  openPreview: (preview: WorkPanelPreview) => void;
  closePreview: () => void;
}

export function useWorkPanelPreview<Scope>(scope: Scope | null, returnLabel: string | null, stagedFiles: (key: string) => StagedFiles) {
  const [opened, setOpened] = useState<{ scope: typeof scope; preview: WorkPanelPreview } | null>(null);
  const closePreview = useCallback(() => setOpened(null), []);
  const openPreview = useCallback((preview: WorkPanelPreview) => {
    if (scope !== null) setOpened({ scope, preview: { ...preview, returnLabel } });
  }, [scope, returnLabel]);
  const candidate = opened && opened.scope === scope ? opened.preview : null;
  const activePreview = candidate?.origin === "staged" && !stagedFiles(candidate.conversationKey).files.some(
    item => item.key === candidate.stagedKey && item.previewUrl === candidate.file.url) ? null : candidate;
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
  return {
    openFile(file: PreviewFile) {
      if (openPreview) openPreview({ origin: "conversation", file, returnLabel: null, scope: { client, server } });
      else setFallback(file);
    },
    dialog: fallback && <FilePreview file={fallback} open onOpenChange={open => { if (!open) setFallback(null); }} />,
  };
}
