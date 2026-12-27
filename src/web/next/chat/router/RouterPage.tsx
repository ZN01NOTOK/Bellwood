import { useMemo, useRef } from "react";
import type { ShellContent } from "../../../components/WorkPanelShell.tsx";
import { DeviceScope, FleetDeviceScopes } from "../../../device-scope.tsx";
import type { DeviceView } from "../../../devices.ts";
import { openCard } from "../../../kept-cards.ts";
import { ROUTER_DRAFT_KEY } from "../../../shell-model.ts";
import { AreaRoot } from "../../../ui/area.tsx";
import { Loader } from "../../../ui/loader.tsx";
import { useUnsavedGuard } from "../../../unsaved-guard.tsx";
import { useRouterLabels } from "../../../router-labels.ts";
import { useRouterChat } from "../../../use-router-chat.ts";
import type { RouterActs } from "./router-acts.ts";
import { RouterBox } from "./RouterBox.tsx";
import { RouterLog } from "./RouterLog.tsx";

export interface RouterPageProps {
  readonly pageId?: string;
  readonly content: ShellContent;
  readonly devices: readonly DeviceView[];
  readonly selfId: string | null;
}

/** The conversation with Router, for every project on every computer. */
export function RouterPage({ pageId, content, devices, selfId }: RouterPageProps) {
  const { routerView: view, routerHost, clientForDevice, storeForDevice, openDeviceConversation, openDeviceWorker, openManageProviders } = content;
  const draft = content.drafts.of(ROUTER_DRAFT_KEY);
  const staging = content.staging.of(ROUTER_DRAFT_KEY);
  const labels = useRouterLabels(devices, view.targets);
  const chat = useRouterChat({ names: labels.names, devices, routerHost, selfId, view, draft, staging, clientForDevice });
  const { host, hostClient, hostState, stream, scopeOf } = chat;
  const { retries, retryCommand: onRetry } = chat.commands;
  const { guard } = useUnsavedGuard();
  const zone = useRef<HTMLDivElement>(null);
  const isFleet = stream.multiDevice;
  const acts = useMemo<RouterActs>(() => ({
    clientForDevice,
    storeForDevice,
    onOpenConversation: (device, id, card) => guard(() => {
      if (card !== undefined) openCard(card);
      openDeviceConversation(device, id);
    }),
    onOpenWorker: (device, id) => guard(() => openDeviceWorker(device, id)),
    onRetry,
    retries,
    isFleet,
    destination: labels.destination,
  }), [clientForDevice, storeForDevice, guard, openDeviceConversation, openDeviceWorker, onRetry, retries, isFleet, labels]);
  const isReady = !host.resolving && (host.ready || host.self);
  return (
    <AreaRoot area="chat">
      <FleetDeviceScopes lookup={scopeOf}>
        <DeviceScope client={hostClient} server={hostState.server}>
          <div ref={zone} className="nc-chat">
            {isReady ? (
              <RouterLog
                pageId={pageId}
                key={host.key}
                hostKey={host.key}
                stream={stream}
                pendingTurns={chat.commands.pendingTurns}
                onForbiddenPeer={chat.markForbiddenPeer}
                computerPms={content.computerPms}
                wanted={content.routerCard}
                selfId={selfId ?? undefined}
                acts={acts}
              />
            ) : <Loader size="page" />}
            <div className="nc-box">
              <div className="nc-box-column">
                <RouterBox chat={chat} autoFocus={content.autoFocusComposer} draft={draft} staging={staging} dropZone={zone} onManageProviders={() => openManageProviders(host.key)} />
              </div>
            </div>
          </div>
        </DeviceScope>
      </FleetDeviceScopes>
    </AreaRoot>
  );
}
