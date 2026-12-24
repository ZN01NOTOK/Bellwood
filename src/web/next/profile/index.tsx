import { SetupPage } from "./SetupPage.tsx";
import { archiveDaysLeft } from "../../format.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { MINUTE_TICK_MS } from "../../limits.ts";
import { useNow } from "../../useNow.ts";
import { Strip } from "../../ui/strip.tsx";
import { Roles } from "./Roles.tsx";
import { Triggers } from "./Triggers.tsx";
import { Environment } from "./Environment.tsx";
import { Memory } from "./Memory.tsx";
import { useClient } from "../../device-scope.tsx";
import { sendForRead } from "../../data-view.ts";
import { useHubQueryClient } from "../../query-client.ts";
import { personaQueryKey } from "../../pm-persona.ts";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { FallbackChoice, Pm, Project, ProjectFolder, TriggerRecord } from "../../../shared/index.ts";
import { infoPageTitle } from "../../info-rows.ts";
import type { InfoPage } from "../../info-rows.ts";
import { usePersona } from "../../pm-persona.ts";
import { AreaRoot } from "../../ui/area.tsx";
import { Empty, LoadFailed } from "../../ui/empty.tsx";
import { Loader } from "../../ui/loader.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { useArchive } from "./home-model.ts";
import { ProfileActions } from "./ProfileActions.tsx";
import { ProfileHistory } from "./ProfileHistory.tsx";
import { ProfileHome } from "./ProfileHome.tsx";

/** The page of its own that an address opens. Model and Capabilities open from the home instead. */
function ownPageOf(page: InfoPage | null, project: Project | null): Exclude<InfoPage, "model" | "capabilities"> | null {
  if (page === null || page === "model" || page === "capabilities") return null;
  return project === null && (page === "roles" || page === "worktree") ? null : page;
}

/** All of the right column for one project, with its header. Give it a new key for another project or computer. */
export function ProfilePane({ pm, project, folders, triggers, rev, renewing, page, readOnly, pinned, pinDisabled, defaultFallback, onNavigate, onClose, onTogglePin, onArchived, onBrowseFolder, onOpenCapabilities, onManageProviders }: {
  pm: Pm;
  project: Project | null;
  folders: readonly ProjectFolder[];
  triggers: readonly TriggerRecord[];
  /** Goes up when the computer says that the profile changed. */
  rev: number;
  renewing: boolean;
  /** The page in the address, or null for the home. */
  page: InfoPage | null;
  /** The computer is offline, so nothing can be changed. */
  readOnly: boolean;
  pinned: boolean;
  pinDisabled: boolean;
  /** What this computer uses when the project is set to Default. */
  defaultFallback: FallbackChoice;
  onNavigate: (page: InfoPage | null) => void;
  onClose: () => void;
  onTogglePin: (pinned: boolean) => void;
  onArchived: () => void;
  onBrowseFolder: (id: number) => void;
  /** Opens Settings on the capabilities of this project. */
  onOpenCapabilities: () => void;
  onManageProviders: () => void;
}) {
  const { load, retry, set } = usePersona(pm.id, rev);
  const qc = useHubQueryClient();
  const client = useClient();
  const [isRetrying, setRetrying] = useState(false);
  const archived = pm.archivedAt != null;
  const now = useNow(MINUTE_TICK_MS);
  const remaining = pm.archivedAt == null ? null : archiveDaysLeft(pm.archivedAt, now);
  const archive = useArchive(pm, onArchived);
  const own = ownPageOf(page, project);

  const openCapabilities = useEffectEvent(onOpenCapabilities);
  const asksCapabilities = page === "capabilities" && !archived;
  useEffect(() => {
    if (asksCapabilities) openCapabilities();
  }, [asksCapabilities]);

  const rows = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const opened = useRef<{ page: InfoPage; row: number } | null>(null);
  useLayoutEffect(() => {
    const from = opened.current;
    if (from === null || document.activeElement !== document.body) return;
    if (own === from.page) body.current?.closest("section")?.querySelector("button")?.focus({ preventScroll: true });
    else if (own === null) rows.current?.querySelectorAll('[role="group"]')[from.row]?.querySelector("button")?.focus({ preventScroll: true });
  }, [own]);
  const openPage = (next: InfoPage, row: number) => {
    opened.current = { page: next, row };
    onNavigate(next);
  };

  if (own === "history" && load.phase === "ready") {
    return (
      <AreaRoot area="profile">
        <ProfileHistory
          pm={pm}
          persona={load.persona}
          readOnly={readOnly}
          bodyRef={body}
          onPersona={set}
          onReload={retry}
          onBack={() => onNavigate(null)}
          onClose={onClose}
        />
      </AreaRoot>
    );
  }
  if (load.phase !== "ready") {
    return (
      <AreaRoot area="profile">
        <TargetPanel title={own === null ? pm.name : infoPageTitle(own)} mode="fill" onClose={onClose} {...(own === null ? {} : { onBack: () => onNavigate(null) })}>
          {load.phase === "error" || isRetrying ? (
            <LoadFailed
              busy={load.phase === "loading"}
              onRetry={() => {
                setRetrying(true);
                retry();
              }}
            >
              Couldn’t load {pm.name}
            </LoadFailed>
          ) : <Loader size="page" />}
        </TargetPanel>
      </AreaRoot>
    );
  }
  const { persona } = load;
  const props = { bodyRef: body, rev, readOnly: archived || readOnly, onBack: () => onNavigate(null), onClose };
  const owner = { kind: "pm", pmId: pm.id } as const;
  const saveMemory = async (text: string) => {
    const ref = { queryKey: personaQueryKey(client.device, pm.id) };
    const result = await sendForRead(qc, ref, () => client.putPersona(pm.id, { text }), answer => set(answer.persona));
    const id = result.persona.revertableChangeId;
    if (id == null || !result.changed) return undefined;
    return async () => {
      try {
        await sendForRead(qc, ref, () => client.postRevertPersonaChange(id), answer => set(answer.persona));
      } finally {
        retry();
      }
    };
  };
  if (own === "worktree" && project) return <AreaRoot area="profile"><SetupPage {...props} project={project} /></AreaRoot>;
  if (own === "folders") return (
    <AreaRoot area="profile">
      <TargetPanel {...props} title="Folders">
        {!folders.length && <Empty>No folders</Empty>}
        {folders.map(folder => <TargetSettingsRow key={folder.id} label={folder.path} value={folder.isMain ? "Main folder" : null}
          onOpen={archived ? undefined : () => onBrowseFolder(folder.id)} />)}
      </TargetPanel>
    </AreaRoot>
  );
  if (own === "memory" || own === "persona") {
    return <AreaRoot area="profile"><Memory {...props} owner={owner} resident={persona.text} onSave={saveMemory} onChange={retry} /></AreaRoot>;
  }
  if (own === "roles" && project) return <AreaRoot area="profile"><Roles {...props} projectId={project.id} onChange={retry} /></AreaRoot>;
  if (own === "triggers") return <AreaRoot area="profile"><Triggers {...props} triggers={triggers} pmId={pm.id} /></AreaRoot>;
  if (own === "environment") {
    return <AreaRoot area="profile"><Environment {...props} owner={owner} onChange={retry} /></AreaRoot>;
  }
  return (
    <AreaRoot area="profile">
      <TargetPanel title={pm.name} bodyRef={body} onClose={onClose}>
        <ProfileHome
          pm={pm}
          project={project}
          folders={folders}
          triggers={triggers}
          persona={persona}
          onPersona={set}
          readOnly={readOnly}
          onOpenPage={openPage}
          onOpenCapabilities={onOpenCapabilities}
          onBrowseFolder={onBrowseFolder}
          onManageProviders={onManageProviders}
          defaultFallback={defaultFallback}
          rowsRef={rows}
        />
        {archived ? <Strip news>{remaining ? "Archived, " + remaining : "Archived"}</Strip> : (
          <ProfileActions
            pm={pm}
            renewing={renewing}
            switching={persona.switchingToVendor != null}
            readOnly={readOnly}
            pinned={pinned}
            pinDisabled={pinDisabled}
            archive={archive}
            onTogglePin={onTogglePin}
            onArchived={onArchived}
          />
        )}
      </TargetPanel>
    </AreaRoot>
  );
}
