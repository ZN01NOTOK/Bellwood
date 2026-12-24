import { useCallback, useState } from "react";
import { canOpenWithDefault, type FileAction } from "../shared/index.ts";
import { useClient } from "./device-scope.tsx";
import type { PreviewFile } from "./components/FilePreview.tsx";
import { errorText, type ErrorLike } from "./format.ts";
import { useServerInfo } from "./server-info.tsx";

export type FileActionResult =
  | { kind: "failed"; action: FileAction; text: ErrorLike }
  /** The original is gone, and the computer used the copy saved when the file was sent. */
  | { kind: "copy"; action: FileAction };

export interface FileActionRun {
  /** This computer can show and open the file for the reader. */
  readonly available: boolean;
  /** Some types would run when opened, so they can only be shown in their folder. */
  readonly canOpen: boolean;
  readonly busy: FileAction | null;
  /** How the last action ended. It stays while the next one runs. */
  readonly result: FileActionResult | null;
  readonly run: (action: FileAction) => Promise<void>;
  readonly dismiss: () => void;
}

/** What can be done with a previewed file on its own computer, and how the last action went. */
export function useFileActionRun(file: PreviewFile): FileActionRun {
  const client = useClient();
  const { fileActions } = useServerInfo();
  const [busy, setBusy] = useState<FileAction | null>(null);
  const [result, setResult] = useState<FileActionResult | null>(null);
  const { target } = file;
  const run = useCallback(async (action: FileAction) => {
    if (target === null) return;
    setBusy(action);
    try {
      const response = await client.postFileAction(target, action);
      setResult(response.target === "copy" && target.kind === "sent" ? { kind: "copy", action } : null);
    } catch (error) {
      setResult({ kind: "failed", action, text: errorText(error) });
    } finally {
      setBusy(null);
    }
  }, [client, target]);
  const dismiss = useCallback(() => setResult(null), []);
  return { available: target !== null && fileActions, canOpen: canOpenWithDefault(file.name), busy, result, run, dismiss };
}
