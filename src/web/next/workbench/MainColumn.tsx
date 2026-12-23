import { useMemo, type Ref } from "react";
import { TargetIconButton } from "../../ui/button.tsx";
import { Empty, LoadFailed } from "../../ui/empty.tsx";
import { Loader } from "../../ui/loader.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { Folder, PanelRight, Terminal } from "../../ui/target-icons.ts";
import type { ChatPlace } from "../chat-place.ts";
import { ProjectChat } from "../chat/index.tsx";

/** The conversation that the address names, under the name of its project. */
export function MainColumn({ place, name, isArchived, terminal, isFilesShown, onToggleFiles, isWorkShown, focus, onFocusDone, onToggleWork, workButton }: {
  place: ChatPlace;
  /** Null on Router, which has a header of its own. */
  name: string | null;
  isArchived: boolean;
  terminal: { shown: boolean; online: boolean; toggle: () => void } | null;
  isFilesShown: boolean;
  onToggleFiles: () => void;
  isWorkShown: boolean;
  /** The message to show and mark, counted so that the same one can be asked for again. */
  focus: { readonly id: number; readonly n: number } | null;
  onFocusDone: () => void;
  onToggleWork: () => void;
  workButton: Ref<HTMLButtonElement>;
}) {
  const asked = useMemo(() => focus && { messageId: focus.id, n: focus.n }, [focus]);
  if (place.kind === "loading") return <Loader size="page" />;
  if (place.kind === "failed") return <LoadFailed>{place.text}</LoadFailed>;
  if (place.kind === "none" || name === null) return <Empty>Not ready yet</Empty>;
  return (
    <TargetPanel
      place="chat"
      mode="fill"
      title={name}
      actions={
        <>
          {terminal && <TargetIconButton aria-label="Terminal" aria-pressed={terminal.shown} disabled={!terminal.online} onClick={terminal.toggle}><Terminal /></TargetIconButton>}
          {!isArchived && <TargetIconButton aria-label="Files" aria-pressed={isFilesShown} onClick={onToggleFiles}><Folder /></TargetIconButton>}
          <TargetIconButton ref={workButton} aria-label="Work" aria-pressed={isWorkShown} onClick={onToggleWork}><PanelRight /></TargetIconButton>
        </>
      }
    >
      {isArchived ? <Empty>Not ready yet</Empty> : <ProjectChat target={place.target} focus={asked} onFocusDone={onFocusDone} />}
    </TargetPanel>
  );
}
