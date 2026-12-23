import { useState } from "react";
import { errorLine } from "../../../format.ts";
import type { useNewPmDraft } from "../../../new-pm-draft.ts";
import { TargetButton } from "../../../ui/button.tsx";
import { Chip } from "../../../ui/chip.tsx";
import { TargetField } from "../../../ui/input.tsx";
import { Popover, PopoverTrigger, TargetPopoverContent } from "../../../ui/popover.tsx";
import { Folder } from "../../../ui/target-icons.ts";

export function FolderChoice({ draft }: { draft: ReturnType<typeof useNewPmDraft> }) {
  const [open, setOpen] = useState(false);
  const { folder, setFolder, canPick, pickFolder, pickError, setPickError, picking, locked, writable } = draft;
  const path = folder.trim();
  return (
    <Popover open={open} onOpenChange={next => { if (!picking) setOpen(next); }}>
      <PopoverTrigger asChild>
        <Chip icon={Folder} aria-label="Main folder" title={path || "Choose folder"} disabled={locked}>
          {path.split(/[\\/]/).filter(Boolean).at(-1) || path || "Choose folder"}
        </Chip>
      </PopoverTrigger>
      <TargetPopoverContent aria-label="Main folder" side="top" align="start">
        <div className="nw-folder-choice flex items-start gap-2 p-3">
          <div className="min-w-0 flex-1">
            <TargetField aria-label="Folder path" placeholder="Folder path" value={folder} disabled={picking}
              autoCapitalize="none" autoCorrect="off" spellCheck={false} error={pickError && errorLine(pickError)}
              onChange={event => { setPickError(null); setFolder(event.target.value); }}
              onKeyDown={event => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                setOpen(false);
              }} />
          </div>
          {canPick && <TargetButton busy={picking} off={!writable} onClick={() => void pickFolder()}>Choose…</TargetButton>}
        </div>
      </TargetPopoverContent>
    </Popover>
  );
}
