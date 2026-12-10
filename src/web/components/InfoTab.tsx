import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import {
  DEFAULT_AGENT_VENDOR,
  effortLabel,
  modelShortLabel,
  splitModelEffort,
  type ConversationId,
  type MemoryOwner,
  type ModelCatalog,
  type PersonaChange,
  type PersonaView,
  type FallbackChoice,
  type Pm,
  type Project,
  type ProjectFolder,
  type ScheduleRecord,
} from "../../shared/index.ts";
import { resolvePmLook, type SlimeLook } from "../../shared/slimes.ts";
import { capabilitySections, capabilityTotals, useCapabilitiesView } from "../capabilities-model.ts";
import { useClient } from "../device-scope.tsx";
import { DEFAULT_CHOICE, errorLine, errorText, shortPath, type ErrorLike } from "../format.ts";
import { folderBaseName, infoRowsOf, type InfoPage } from "../info-rows.ts";
import { cn } from "../lib/utils.ts";
import { invalidateMemoryTree } from "../memory-model.ts";
import { useModelCatalog } from "../models.tsx";
import {
  formatChangeSummary,
  invalidatePersona,
  useAgentEditor,
  useAliveRef,
  usePersona,
  usePersonaText,
} from "../pm-persona.ts";
import { useHubQueryClient } from "../query-client.ts";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "../ui/dialog.tsx";
import { ChevronRight, Loader2, Pencil, Pin, PinFilled } from "../ui/icons.ts";
import { PanelBody, PanelRow, PanelState } from "../ui/panel.tsx";
import { AgentRows } from "./AgentRows.tsx";
import { Avatar } from "./Avatar.tsx";
import { CapabilitiesPanel } from "./CapabilitiesPanel.tsx";
import { PmFallbackRow } from "./FallbackSettings.tsx";
import { MemoryEditor } from "./MemoryEditor.tsx";
import { MemoryEnvEditor } from "./MemoryEnvEditor.tsx";
import { WorktreeSetupGroup } from "./ProjectGroups.tsx";
import { ScheduleGroup } from "./ScheduleGroup.tsx";
import { INFO_ROW, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";
import { SlimePicker } from "./SlimePicker.tsx";
import { ArchiveRemaining } from "./TimeAgo.tsx";
import { WorkerRolesRow } from "./WorkerRolesRow.tsx";

// Info shares the Settings sheet and card treatment; info-sheet keeps the narrow panel's compact overrides.
const INFO_SHEET = "settings-ui info-sheet";

export interface InfoTabProps {
  onBrowseFolder?: (id: number) => void;
  pm: Pm;
  project: Project | null;
  folders: ProjectFolder[];
  schedules: ScheduleRecord[];
  rev: number;
  renewing: boolean;
  /** null shows the summary rows. */
  page: InfoPage | null;
  /** The PM's computer is offline: every edit is disabled. */
  readOnly: boolean;
  onNavigate: (page: InfoPage | null) => void;
  /** After Archive succeeds. */
  onArchived: () => void;
  onTogglePin: (pinned: boolean) => void;
  onManageProviders?: () => void;
  onEditDefaults?: () => void;
  onOpenWorker?: (conversationId: ConversationId) => void;
  /** This computer's Fallback, which the PM follows when set to Default. */
  defaultFallback?: FallbackChoice;
}

export function formatModelSummary(persona: Pick<PersonaView, "vendor" | "model" | "effort">, catalog: ModelCatalog): string {
  const split = splitModelEffort(persona.vendor, persona.model, persona.effort, catalog);
  const modelPart =
    split.model === null
      ? catalog.defaultModel !== null
        ? modelShortLabel(persona.vendor, catalog.defaultModel, catalog)
        : DEFAULT_CHOICE
      : modelShortLabel(persona.vendor, split.model, catalog);
  const effortPart = split.effort === null ? null : effortLabel(split.effort, persona.vendor, catalog);
  return effortPart === null ? modelPart : `${modelPart} ${effortPart}`;
}

function LookAvatarButton({ pm, disabled }: { pm: Pm; disabled: boolean }) {
  const client = useClient();
  const saved = resolvePmLook(pm);
  const [preview, setPreview] = useState<{ look: SlimeLook; awaitingEchoFrom: Pm | null } | null>(null);
  const [error, setError] = useState<ErrorLike | null>(null);
  const queued = useRef<{ look: SlimeLook; before: Pm } | null>(null);
  const saving = useRef(false);
  useEffect(() => {
    if (preview?.look === saved && preview.awaitingEchoFrom !== null && pm !== preview.awaitingEchoFrom) {
      setPreview(null);
    }
  }, [preview, saved, pm]);
  const look = preview?.look ?? saved;
  const change = async (next: SlimeLook) => {
    queued.current = { look: next, before: pm };
    setPreview({ look: next, awaitingEchoFrom: null });
    setError(null);
    if (saving.current) return;
    saving.current = true;
    while (queued.current !== null) {
      const { look: pending, before } = queued.current;
      queued.current = null;
      try {
        await client.putPmLook(pm.id, pending);
        if (queued.current === null) setPreview({ look: pending, awaitingEchoFrom: before });
      } catch (err) {
        if (queued.current === null) {
          setPreview(null);
          setError(errorText(err));
        }
      }
    }
    saving.current = false;
  };
  return (
    <SlimePicker look={look} onChange={(next) => void change(next)} error={error}>
      <button
        type="button"
        disabled={disabled}
        aria-label="Change look"
        title="Change look"
        className="info-avatar touch-target shrink-0"
      >
        <Avatar look={look} size={44} />
        <span aria-hidden="true" data-testid="info-avatar-pencil" className="info-avatar-pen">
          <Pencil className="size-3" aria-hidden="true" />
        </span>
      </button>
    </SlimePicker>
  );
}

function ArchiveStatusGroup({ pmId, archivedAt, disabled }: { pmId: number; archivedAt: number; disabled: boolean }) {
  const client = useClient();
  const [unarchiving, setUnarchiving] = useState(false);
  const [unarchiveError, setUnarchiveError] = useState<ErrorLike | null>(null);
  const unarchive = async () => {
    setUnarchiving(true);
    setUnarchiveError(null);
    try {
      await client.postUnarchivePm(pmId);
    } catch (err) {
      setUnarchiveError(errorText(err));
    } finally {
      setUnarchiving(false);
    }
  };
  return (
    <SettingsGroup label="Archive status">
      <SettingsRow label="Archived" detail={<ArchiveRemaining archivedAt={archivedAt} />} error={unarchiveError}>
        {() => (
          <Button size="sm" disabled={disabled || unarchiving} onClick={() => void unarchive()}>
            {unarchiving && <Loader2 aria-hidden="true" />}
            {unarchiving ? "Restoring…" : "Restore"}
          </Button>
        )}
      </SettingsRow>
    </SettingsGroup>
  );
}

function InfoFooterActions({
  pm,
  renewing,
  readOnly,
  switchingVendor,
  onArchived,
}: {
  pm: Pm;
  renewing: boolean;
  readOnly: boolean;
  switchingVendor: boolean;
  onArchived: () => void;
}) {
  const client = useClient();
  const [confirmRenew, setConfirmRenew] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [sendingRenew, setSendingRenew] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [actionError, setActionError] = useState<ErrorLike | null>(null);
  const renewBusy = renewing || sendingRenew;

  const doRenew = async () => {
    setConfirmRenew(false);
    setSendingRenew(true);
    setActionError(null);
    try {
      await client.postRenewSession(pm.id);
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setSendingRenew(false);
    }
  };

  const doArchive = async () => {
    setConfirmArchive(false);
    setArchiving(true);
    setActionError(null);
    try {
      await client.postArchivePm(pm.id);
      onArchived();
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setArchiving(false);
    }
  };

  return (
    <div className="info-sec">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={readOnly || renewBusy || switchingVendor}
          onClick={() => setConfirmRenew(true)}
          className="info-action touch-target"
        >
          {renewBusy && <Loader2 className="size-4" aria-hidden="true" />}
          {renewBusy ? "Handing off…" : "New session"}
        </button>
        <button
          type="button"
          disabled={readOnly || archiving}
          onClick={() => setConfirmArchive(true)}
          className="info-action info-action-danger touch-target"
        >
          {archiving && <Loader2 className="size-4" aria-hidden="true" />}
          Archive
        </button>
      </div>
      {actionError && (
        <div className="mt-2">
          <RowError error={actionError} />
        </div>
      )}

      <Dialog open={confirmRenew} onOpenChange={setConfirmRenew}>
        <DialogContent title="Start a new session?" className="max-w-110">
          <p className="type-prose">The project manager writes a handoff, then continues in a fresh session. Your chat history stays.</p>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost" size="sm">Cancel</Button>
            </DialogClose>
            <Button size="sm" onClick={() => void doRenew()}>New session</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={confirmArchive} onOpenChange={setConfirmArchive}>
        <DialogContent title="Archive project manager?" className="max-w-110">
          <p className="type-prose">Archiving stops the current session, ends unfinished Workers and pauses schedules. You can restore it within 7 days. After that, its chat and internal data are deleted for good. Your project folder stays untouched.</p>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost" size="sm">Cancel</Button>
            </DialogClose>
            <Button variant="destructive" size="sm" onClick={() => void doArchive()}>
              Archive
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function InfoSummaryRows({
  pm,
  project,
  folders,
  schedules,
  persona,
  onNavigate,
}: {
  pm: Pm;
  project: Project | null;
  folders: ProjectFolder[];
  schedules: ScheduleRecord[];
  persona: PersonaView;
  onNavigate: (page: InfoPage) => void;
}) {
  const catalog = useModelCatalog(persona.vendor);
  const archived = pm.archivedAt != null;
  const { data: capsView } = useCapabilitiesView({ kind: "pm", pmId: pm.id }, !archived);
  const modelText = formatModelSummary(persona, catalog);
  const capabilities = capsView === undefined ? null : capabilityTotals(capabilitySections(capsView));
  const groups = infoRowsOf({
    pm,
    persona,
    modelText,
    folders,
    schedules,
    capabilities,
    memoryFiles: persona.memoryFileCount ?? null,
    hasProject: project !== null,
    setupCommand: project?.setupCommand ?? null,
  });

  return (
    <nav aria-label="Project manager settings pages">
      {groups.map((rows, groupIndex) => (
        <section key={groupIndex} data-info-group={groupIndex} className="info-sec">
          <div className="info-card">
            {rows.map((row) => (
              <PanelRow
                key={row.page}
                density="standard"
                bleed="flow"
                aria-label={row.value !== null && row.value !== "" ? `${row.label}, ${row.value}` : row.label}
                onClick={() => onNavigate(row.page)}
                className="info-row"
              >
                <span className="min-w-0 truncate text-foreground" title={row.label}>
                  {row.label}
                </span>
                <span className="ml-auto flex min-w-0 shrink items-center gap-2">
                  {row.value !== null && (
                    <span title={row.value} className="info-val max-w-44 truncate tabular-nums">
                      {row.value}
                    </span>
                  )}
                  <ChevronRight className="work-row-chevron size-4 shrink-0" aria-hidden="true" />
                </span>
              </PanelRow>
            ))}
          </div>
        </section>
      ))}
    </nav>
  );
}

function ChangeRow({
  change,
  revertable,
  busy,
  onRevert,
}: {
  change: PersonaChange;
  revertable: boolean;
  busy: boolean;
  onRevert: () => void;
}) {
  const [open, setOpen] = useState(false);
  const catalog = useModelCatalog(change.vendorAfter);
  const { actor, summary, timestamp } = formatChangeSummary(change, catalog);
  const textChanged = change.textBefore !== change.textAfter;
  return (
    <li className="py-2">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="type-row break-words">
            <span className="font-medium">{actor}</span> {summary}
            {change.reason && <span>: {change.reason}</span>}
          </div>
          <div className="type-meta mt-0.5 text-muted-foreground tabular-nums">{timestamp}</div>
        </div>
        {revertable && (
          <InfoAction className="info-action-meta shrink-0" disabled={busy} onClick={onRevert}>
            Undo
          </InfoAction>
        )}
      </div>
      {textChanged && (
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger className="info-action info-action-meta group mt-1">
            <ChevronRight className="size-4 transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
            View changes
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2 grid grid-cols-1 gap-2">
            {(["Before", "After"] as const).map((label) => (
              <div key={label} className="min-w-0">
                <div className="info-heading">{label}</div>
                <pre className="type-code min-h-10 max-h-60 overflow-auto rounded-panel bg-panel p-3 whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {label === "Before" ? change.textBefore : change.textAfter}
                </pre>
              </div>
            ))}
          </CollapsibleContent>
        </Collapsible>
      )}
    </li>
  );
}

function FoldersPage({ folders, onBrowseFolder }: { folders: ProjectFolder[]; onBrowseFolder?: (id: number) => void }) {
  return (
    <SettingsGroup label="Folders">
      {folders.length === 0 ? (
        <p className="type-meta py-2 text-muted-foreground">No folders</p>
      ) : (
        <ul>
          {folders.map((f) => (
            <li key={f.id} title={f.path}><button type="button" disabled={!onBrowseFolder} onClick={() => onBrowseFolder?.(f.id)} className={cn(INFO_ROW, "touch-target h-8 gap-4 type-row hover:bg-hover")}>
              <span className="min-w-0 shrink-0 truncate text-foreground" title={folderBaseName(f.path)}>
                {folderBaseName(f.path)}
              </span>
              <span className="info-val ml-auto flex min-w-0 items-center gap-3 tabular-nums">
                <span className="min-w-0 truncate" title={f.path}>
                  {shortPath(f.path)}
                </span>
                {f.isMain && <span className="shrink-0">Main folder</span>}
              </span>
            </button></li>
          ))}
        </ul>
      )}
    </SettingsGroup>
  );
}

function InfoDetailPage({
  onBrowseFolder,
  page,
  pm,
  project,
  folders,
  schedules,
  persona,
  rev,
  readOnly,
  onUpdate,
  onManageProviders,
  onEditDefaults,
  onOpenWorker,
  defaultFallback,
}: {
  onBrowseFolder?: (id: number) => void;
  page: InfoPage;
  pm: Pm;
  project: Project | null;
  folders: ProjectFolder[];
  schedules: ScheduleRecord[];
  persona: PersonaView;
  rev: number;
  readOnly: boolean;
  onUpdate: (p: PersonaView) => void;
  onManageProviders: (() => void) | undefined;
  onEditDefaults: (() => void) | undefined;
  onOpenWorker: ((conversationId: ConversationId) => void) | undefined;
  defaultFallback: FallbackChoice;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const aliveRef = useAliveRef();
  const agent = useAgentEditor(pm.id, persona, onUpdate, aliveRef);
  const text = usePersonaText({ pmId: pm.id, persona, onUpdate, aliveRef, onReverted: () => {} });
  const memoryOwner = useMemo<MemoryOwner>(() => ({ kind: "pm", pmId: pm.id }), [pm.id]);
  const handleFilesChanged = useCallback(() => {
    void invalidatePersona(qc, client.device, pm.id);
    void invalidateMemoryTree(qc, client.device, memoryOwner);
  }, [qc, client.device, pm.id, memoryOwner]);
  const revertableId = persona.revertableChangeId;
  const { revert: revertPersona } = text;
  const handleUndo = useCallback(() => {
    if (revertableId !== null) revertPersona(revertableId);
  }, [revertableId, revertPersona]);
  const locked = readOnly || pm.archivedAt != null;

  if (page === "model") {
    return (
      <SettingsGroup label="Model">
        <AgentRows
          value={agent.draft}
          onChange={agent.change}
          disabled={agent.saving || locked}
          switchingToVendor={persona.switchingToVendor}
          onCustomSubmit={() => void agent.save()}
          {...(onManageProviders !== undefined ? { onManageProviders } : {})}
        />
        {agent.edited && (
          <div className="py-2">
            {agent.error && <RowError error={agent.error} />}
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" disabled={agent.saving} onClick={agent.cancel}>
                Cancel
              </Button>
              <Button type="button" size="sm" disabled={!agent.canSave || locked} onClick={() => void agent.save()}>
                {agent.saving && <Loader2 aria-hidden="true" />}
                Save
              </Button>
            </div>
          </div>
        )}
        <PmFallbackRow pm={pm} defaultFallback={defaultFallback} disabled={locked} />
      </SettingsGroup>
    );
  }
  if (page === "folders") return <FoldersPage onBrowseFolder={pm.archivedAt === null ? onBrowseFolder : undefined} folders={folders} />;
  if (page === "schedules") return <ScheduleGroup pmId={pm.id} schedules={schedules} disabled={locked} />;
  if (page === "capabilities") {
    return (
      <CapabilitiesPanel
        scope={{ kind: "pm", pmId: pm.id }}
        lead={pm.vendor ?? DEFAULT_AGENT_VENDOR}
        disabled={locked}
        {...(onEditDefaults !== undefined ? { onEditDefaults } : {})}
      />
    );
  }
  if (page === "persona" || page === "memory") {
    return (
      <MemoryEditor
        key={pm.id}
        owner={memoryOwner}
        savedText={text.savedText}
        syncKey={text.syncKey}
        rev={rev}
        readOnly={locked}
        saving={text.busy === "text"}
        onSave={text.save}
        canUndo={!locked && revertableId !== null}
        undoing={text.busy === "revert"}
        onUndo={handleUndo}
        onFilesChanged={handleFilesChanged}
        {...(persona.findings !== undefined ? { initialFindings: persona.findings } : {})}
        {...(text.textError !== undefined ? { saveError: text.textError } : {})}
        {...(text.revertError !== undefined ? { undoError: text.revertError } : {})}
      />
    );
  }
  if (page === "roles") {
    return project !== null ? (
      <WorkerRolesRow
        projectId={project.id}
        pmId={pm.id}
        rev={rev}
        readOnly={locked}
        onRolesChanged={handleFilesChanged}
        {...(onOpenWorker !== undefined ? { onOpenWorker } : {})}
      />
    ) : null;
  }
  if (page === "environment") {
    return (
      <MemoryEnvEditor
        key={`pm-env-${pm.id}`}
        owner={memoryOwner}
        readOnly={locked}
        rev={rev}
        titled={false}
        onSaved={handleFilesChanged}
      />
    );
  }
  if (page === "worktree") {
    return project !== null ? <WorktreeSetupGroup project={project} readOnly={locked} titled={false} /> : null;
  }
  return (
    <SettingsGroup label="History">
      {text.revertError && <RowError error={text.revertError} />}
      {persona.changes.length === 0 ? (
        <PanelState variant="empty" message="No changes yet" />
      ) : (
        <ul aria-label="History">
          {persona.changes.map((change) => (
            <ChangeRow
              key={change.id}
              change={change}
              revertable={change.id === persona.revertableChangeId}
              busy={locked || text.busy !== null}
              onRevert={() => text.revert(change.id)}
            />
          ))}
        </ul>
      )}
    </SettingsGroup>
  );
}

/**
 * Postcondition: the summary shows the 44px avatar with no frame (hover shows a pencil badge; clicking opens the look
 * picker), the 16px name and the muted project name, the two row groups from infoRowsOf, and the `New session` and red
 * `Archive` text actions; an archived PM shows the existing archive status group instead of Archive. A page renders the
 * existing editor for that page (AgentRows, folders list, ScheduleGroup, CapabilitiesPanel, MemoryEditor,
 * WorktreeSetupGroup, history list).
 */
export function InfoTab({
  onBrowseFolder,
  pm,
  project,
  folders,
  schedules,
  rev,
  renewing,
  page,
  readOnly,
  onNavigate,
  onArchived,
  onTogglePin,
  onManageProviders,
  onEditDefaults,
  onOpenWorker,
  defaultFallback = "off",
}: InfoTabProps): React.ReactElement {
  const { load, retry, set } = usePersona(pm.id, rev);
  const archived = pm.archivedAt != null;
  const activePage = (archived && page === "capabilities") || (project === null && page === "roles") ? null : page;
  const pinned = pm.pinnedAt != null;
  const pinLabel = pinned ? "Unpin project" : "Pin project";

  if (activePage !== null) {
    return (
      <PanelBody mode="scroll" paddedTop className={INFO_SHEET}>
        <div className="info-list mx-auto grid w-full max-w-160 grid-cols-1">
          {load.phase === "loading" && <PanelState variant="loading" />}
          {load.phase === "error" && (
            <PanelState variant="error" message={errorLine(load.info)} onRetry={retry} />
          )}
          {load.phase === "ready" && (
            <InfoDetailPage
              onBrowseFolder={onBrowseFolder}
              page={activePage}
              pm={pm}
              project={project}
              folders={folders}
              schedules={schedules}
              persona={load.persona}
              rev={rev}
              readOnly={readOnly}
              onUpdate={set}
              onManageProviders={onManageProviders}
              onEditDefaults={onEditDefaults}
              onOpenWorker={onOpenWorker}
              defaultFallback={defaultFallback}
            />
          )}
        </div>
      </PanelBody>
    );
  }

  return (
    <PanelBody mode="scroll" className={INFO_SHEET}>
      <div className="info-id">
        <LookAvatarButton pm={pm} disabled={readOnly || archived} />
        <div className="min-w-0 flex-1">
          <h1 title={pm.name} className="type-page-title truncate text-foreground">
            {pm.name}
          </h1>
          {project !== null && (
            <p title={project.name} className="work-panel-muted type-meta mt-0.5 truncate">
              {project.name}
            </p>
          )}
        </div>
        {!archived && (
          <Button
            variant="ghost"
            size="icon"
            className="-mr-2 shrink-0"
            aria-label={pinLabel}
            title={pinLabel}
            disabled={readOnly}
            onClick={() => onTogglePin(!pinned)}
          >
            {pinned ? <PinFilled className="size-4" aria-hidden="true" /> : <Pin className="size-4" aria-hidden="true" />}
          </Button>
        )}
      </div>

      {load.phase === "loading" && <PanelState variant="loading" />}

      {load.phase === "error" && (
        <PanelState variant="error" message={errorLine(load.info)} onRetry={retry} />
      )}

      {load.phase === "ready" && (
        <InfoSummaryRows
          key={`rows-${pm.id}`}
          pm={pm}
          project={project}
          folders={folders}
          schedules={schedules}
          persona={load.persona}
          onNavigate={(next) => onNavigate(next)}
        />
      )}

      {archived ? (
        <ArchiveStatusGroup key={`archive-${pm.id}`} pmId={pm.id} archivedAt={pm.archivedAt!} disabled={readOnly} />
      ) : (
        <InfoFooterActions
          pm={pm}
          renewing={renewing}
          readOnly={readOnly}
          switchingVendor={load.phase === "ready" && load.persona.switchingToVendor != null}
          onArchived={onArchived}
        />
      )}
    </PanelBody>
  );
}
