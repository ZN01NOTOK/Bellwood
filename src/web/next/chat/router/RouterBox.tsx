import { useMemo, useRef } from "react";
import type { RefObject } from "react";
import { useDeviceRead } from "../../../data-view.ts";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import type { DraftSlot, StagedFiles } from "../../../upload.ts";
import type { RouterChat } from "../../../use-router-chat.ts";
import { useNow } from "../../../useNow.ts";
import { useStop } from "../../../useStop.ts";
import { ClosedInput } from "../box/ClosedInput.tsx";
import { closedOf } from "../box/closed.ts";
import type { EdgeItem } from "../box/edge.ts";
import { InputEditor } from "../box/InputEditor.tsx";
import { pendingOf } from "./pending.ts";
import { RouterModel } from "./RouterModel.tsx";

/** The message box of Router. What is typed goes to the computer that Router runs on, which can change while it is written. */
export function RouterBox({ chat, autoFocus, draft, staging, dropZone, onManageProviders }: {
  chat: RouterChat;
  autoFocus: boolean;
  draft: DraftSlot;
  staging: StagedFiles;
  dropZone: RefObject<HTMLElement | null>;
  onManageProviders: () => void;
}) {
  const { host, hostState, hostNeedsUpdate, commands, target, source, selectTarget, send } = chat;
  const read = useDeviceRead(host.key);
  const now = useNow(MINUTE_TICK_MS);
  const stop = useStop(null, null);
  const hadFocus = useRef(autoFocus);
  const pending = useMemo(() => commands.pendingTurns.filter((turn) => turn.command === null).map(pendingOf), [commands.pendingTurns]);
  const canWrite = !host.resolving && read.writable;
  const closed = host.resolving ? null : closedOf({ computer: host.name, device: read, project: "", archivedAt: null, worker: null, now });
  if (closed) return <ClosedInput id="router" closed={closed} pmId={null} draft={draft} staging={staging} />;

  const news: EdgeItem | null = hostNeedsUpdate ? { id: "update", text: `Update Bellwood on ${host.name} to share Router`, isOwn: false, isNews: true, dismiss: null }
    : !host.self && !host.resolving && !read.writable ? { id: "reconnecting", text: `Reconnecting to ${host.name}`, isOwn: false, isNews: true, dismiss: null }
    : null;
  return (
    <InputEditor
      source={{ view: null, pending, pm: null, personaRev: 0, project: "", computer: host.name }}
      commands={null}
      router={{
        suggestions: source,
        target: target && (target.deviceName === null ? target.label : `${target.label} on ${target.deviceName}`),
        unavailable: target?.unavailable === true,
        onTarget: selectTarget,
        onSendAgain: commands.retryUnsent,
        model: <RouterModel live={hostState.router.settings} disabled={!canWrite} onManageProviders={onManageProviders} />,
      }}
      onSend={(text, files) => staging.track(send(text, files))}
      outside={news}
      draft={draft}
      staging={staging}
      stop={stop}
      canWrite={canWrite}
      showModel={false}
      dropZone={dropZone}
      hadFocus={hadFocus}
      onManageProviders={onManageProviders}
    />
  );
}
