import { useState } from "react";
import { useStore } from "zustand";
import { TargetMessageBox } from "../../../components/Composer.tsx";
import { useClient } from "../../../device-scope.tsx";
import { TargetButton } from "../../../ui/button.tsx";
import { EndBar } from "../../../ui/empty.tsx";
import { Strip } from "../../../ui/strip.tsx";
import type { StripAction } from "../../../ui/strip.tsx";
import type { DraftSlot, StagedFiles } from "../../../upload.ts";
import { CopyText } from "../messages/CopyText.tsx";
import type { Closed } from "./closed.ts";
import { EdgeStrip } from "./EdgeStrip.tsx";
import type { EdgeItem } from "./edge.ts";

/** What stands in place of the message box when nobody can write there. It still shows what was not sent. */
export function ClosedInput({ id, closed, pmId, draft, staging, uncertain, notice = null, onOpenReports }: {
  id: string;
  closed: Closed;
  uncertain?: boolean;
  pmId: number | null;
  draft: DraftSlot;
  staging: StagedFiles;
  /** What the reader did elsewhere and did not work. It goes before the words that were not sent. */
  notice?: EdgeItem | null;
  /** Opens every report of the Worker. */
  onOpenReports?: (() => void) | undefined;
}) {
  const client = useClient();
  const text = useStore(draft.store).trim();
  const [isFolded, setFolded] = useState(false);
  const [restoring, setRestoring] = useState<"no" | "busy" | "failed">("no");
  const restore = async () => {
    setRestoring("busy");
    try {
      await client.postUnarchivePm(pmId!);
      setRestoring("no");
    } catch {
      setRestoring("failed");
    }
  };
  const action: StripAction | null =
    closed.kind === "archived" && pmId !== null ? { label: restoring === "failed" ? "Try again" : "Restore", busy: restoring === "busy", onClick: () => void restore() }
    : closed.kind === "reported" && onOpenReports ? { label: "View reports", onClick: onOpenReports }
    : null;
  const sentence = restoring === "failed" ? "Couldn’t restore this project" : closed.text;
  const unsent = [text, ...staging.files.map(({ file }) => file.name)].filter(Boolean).join(", ");
  const hasUnsent = (unsent !== "" || uncertain) && !isFolded;
  if (!notice && !hasUnsent) return <EndBar id={`${id}:${closed.kind}:${restoring}`} {...(action ? { action } : {})}>{sentence}</EndBar>;

  // A Worker that ended never takes it, but a computer that comes back or a project that is restored still does.
  const isOver = closed.kind !== "offline" && closed.kind !== "archived" && closed.kind !== "waiting";
  const dismiss = () => {
    if (!isOver) return setFolded(true);
    draft.set("");
    draft.setPick(null);
    for (const { key } of staging.files) staging.remove(key);
  };
  return (
    <TargetMessageBox
      notice={notice ? <EdgeStrip item={notice} /> : (
        <Strip id={`${id}:draft`} news onDismiss={dismiss}>
          <span className="flex items-start gap-2">
            <span className="line-clamp-3 min-w-0 flex-1 wrap-anywhere" title={unsent}>{uncertain ? "Couldn’t confirm this was sent" : "Not sent"}{unsent ? ": " + unsent : ". Its files weren’t kept."}</span>
            {text !== "" && <CopyText text={text} />}
          </span>
        </Strip>
      )}
      editor={
        <div role="group" aria-label="Status" className="flex items-center justify-between gap-2">
          <span className="min-w-0 wrap-anywhere">{sentence}</span>
          {action && <TargetButton busy={action.busy ?? false} onClick={action.onClick}>{action.label}</TargetButton>}
        </div>
      }
      actions={null}
    />
  );
}
