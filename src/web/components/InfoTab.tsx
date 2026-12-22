import { StatusShimmer } from "./StatusShimmer.tsx";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  type TriggerRecord,
} from "../../shared/index.ts";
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
import { useMobileShell } from "../shell-layout.ts";
import { Button } from "../ui/button.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { Dialog, DialogClose, DialogContent, DialogFooter } from "../ui/dialog.tsx";
import { ChevronRight, Pin, PinFilled } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { PanelBody, PanelRow, PanelState } from "../ui/panel.tsx";
import { AgentRows } from "./AgentRows.tsx";
import { CapabilitiesPanel } from "./CapabilitiesPanel.tsx";
import { PmFallbackRow } from "./FallbackSettings.tsx";
import { MemoryEditor } from "./MemoryEditor.tsx";
import { MemoryEnvEditor } from "./MemoryEnvEditor.tsx";
import { WorktreeSetupGroup } from "./ProjectGroups.tsx";
import { TriggerGroup } from "./TriggerGroup.tsx";
import { INFO_ROW, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";
import { ArchiveRemaining } from "./TimeAgo.tsx";
import { WorkerRolesRow } from "./WorkerRolesRow.tsx";

const INFO_SHEET = "settings-ui info-sheet";

export interface InfoTabProps {
  onBrowseFolder?: (id: number) => void;
  pm: Pm;
  project: Project | null;
  folders: ProjectFolder[];
  triggers: TriggerRecord[];
  rev: number;
  renewing: boolean;
  /** null shows the summary rows. */
  page: InfoPage | null;
  /** The PM's computer is offline: every edit is disabled. */
  readOnly: boolean;
  onNavigate: (page: InfoPage | null) => void;
  /** After Archive succeeds. */
  onArchived: () => void;
  pinDisabled?: boolean;
  pinned?: boolean | undefined;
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
            {unarchiving ? <StatusShimmer text="Restoring…" /> : "Restore"}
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
  const renewDisabled = readOnly || renewBusy || switchingVendor;
  const mobile = useMobileShell();
  const renewGroup = useRef<HTMLSpanElement>(null);
  const enabledRenew = useRef<HTMLButtonElement>(null);
  const trackEnabledRenew = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    enabledRenew.current = button;
    if (document.activeElement === renewGroup.current) button.focus({ preventScroll: true });
    // A late handoff update can disable the button again. Ref cleanup runs before the browser drops focus.
    return () => {
      enabledRenew.current = null;
      if (document.activeElement === button) renewGroup.current?.focus({ preventScroll: true });
    };
  }, []);

  const restoreRenewFocus = () => {
    if (document.activeElement !== document.body) return;
    (enabledRenew.current ?? renewGroup.current)?.focus({ preventScroll: true });
  };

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

  const renewButton = (
    <button
      ref={mobile || renewDisabled ? undefined : trackEnabledRenew}
      type="button"
      disabled={renewDisabled}
      onClick={() => setConfirmRenew(true)}
      className="info-action touch-target"
    >
      {renewBusy ? <StatusShimmer text="Handing off…" /> : "New session"}
    </button>
  );
  return (
    <div className="info-sec">
      <div className="flex flex-wrap items-center gap-2">
        {mobile ? renewButton : (
          <span
            ref={renewGroup}
            role="group"
            aria-label="New session"
            tabIndex={-1}
            className="inline-flex rounded-pill focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-2"
          >
            {renewButton}
          </span>
        )}
        <button
          type="button"
          disabled={readOnly || archiving}
          onClick={() => setConfirmArchive(true)}
          className="info-action info-action-danger touch-target"
        >
          {archiving && <BusyIcon className="size-4" aria-hidden="true" />}
          Archive
        </button>
      </div>
      {actionError && (
        <div className="mt-2">
          <RowError error={actionError} />
        </div>
      )}

      <Dialog open={confirmRenew} onOpenChange={setConfirmRenew}>
        <DialogContent title="Start a new session?" className="max-w-110" onCloseAutoFocus={restoreRenewFocus}>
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
          <p className="type-prose">Archiving stops the current session, ends unfinished Workers and pauses triggers. You can restore it within 7 days. After that, its chat and internal data are deleted for good. Your project folder stays untouched.</p>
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
  triggers,
  persona,
  onNavigate,
}: {
  pm: Pm;
  project: Project | null;
  folders: ProjectFolder[];
  triggers: TriggerRecord[];
  persona: PersonaView;
  onNavigate: (page: InfoPage, keyboard: boolean) => void;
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
    triggers,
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
                data-info-page={row.page}
                onClick={(event) => onNavigate(row.page, event.detail === 0)}
                className="info-row"
              >
                <span className="min-w-0 truncate type-control text-foreground" title={row.label}>
                  {row.label}
                </span>
                <span className="ml-auto flex min-w-0 shrink items-center gap-2">
                  {row.value !== null && (
                    <span title={row.value} className="info-val max-w-44 truncate type-meta">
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
            <li key={f.id}>
              <button
                type="button"
                disabled={!onBrowseFolder}
                onClick={() => onBrowseFolder?.(f.id)}
                className={cn(INFO_ROW, "info-row-multiline touch-target min-h-11 gap-3 py-2")}
              >
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="truncate type-control text-foreground" title={folderBaseName(f.path)}>
                    {folderBaseName(f.path)}
                  </span>
                  <span className="truncate type-meta text-muted-foreground" title={f.path}>
                    {shortPath(f.path)}
                  </span>
                </span>
                {f.isMain && <span className="shrink-0 whitespace-nowrap type-meta text-muted-foreground">Main folder</span>}
                {onBrowseFolder && <ChevronRight className="info-chevron size-4 shrink-0" aria-hidden="true" />}
              </button>
            </li>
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
  triggers,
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
  triggers: TriggerRecord[];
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
                {agent.saving && <BusyIcon aria-hidden="true" />}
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
  if (page === "triggers") return <TriggerGroup pmId={pm.id} triggers={triggers} disabled={locked} />;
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

export function InfoTab({
  onBrowseFolder,
  pm,
  project,
  folders,
  triggers,
  rev,
  renewing,
  page,
  readOnly,
  onNavigate,
  onArchived,
  pinDisabled = false,
  pinned = pm.pinnedAt != null,
  onTogglePin,
  onManageProviders,
  onEditDefaults,
  onOpenWorker,
  defaultFallback = "off",
}: InfoTabProps): React.ReactElement {
  const { load, retry, set } = usePersona(pm.id, rev);
  const mobile = useMobileShell();
  const heading = useRef<HTMLHeadingElement>(null);
  const pinButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!mobile && !pinDisabled && document.activeElement === heading.current) pinButton.current?.focus();
  }, [mobile, pinDisabled]);
  const archived = pm.archivedAt != null;
  const activePage = (archived && page === "capabilities") || (project === null && page === "roles") ? null : page;
  const pinLabel = pinned ? "Unpin project" : "Pin project";
  const body = useRef<HTMLDivElement>(null);
  const keyboardPage = useRef<InfoPage | null>(null);
  useLayoutEffect(() => {
    const origin = keyboardPage.current;
    if (!origin) return;
    if (mobile || activePage !== origin) keyboardPage.current = null;
    if (mobile || document.activeElement !== document.body) return;
    if (activePage === origin) {
      body.current?.closest(".work-panel")?.querySelector<HTMLElement>("[data-panel-back]")?.focus();
    } else if (activePage === null) {
      body.current?.querySelector<HTMLElement>(`[data-info-page="${origin}"]`)?.focus();
    }
  }, [activePage, mobile]);

  if (activePage !== null) {
    return (
      <PanelBody ref={body} mode="scroll" paddedTop className={INFO_SHEET}>
        <div className="info-list grid w-full grid-cols-1">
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
              triggers={triggers}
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
    <PanelBody ref={body} mode="scroll" className={INFO_SHEET}>
      <div className="info-id">
        <div className="min-w-0 flex-1">
          <h1 ref={heading} tabIndex={mobile ? undefined : -1} title={pm.name} className="type-page-title truncate text-foreground">
            {pm.name}
          </h1>
          {project !== null && (mobile || project.name !== pm.name) && (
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
            ref={pinButton}
            aria-label={pinLabel}
            title={pinLabel}
            disabled={readOnly || pinDisabled}
            onClick={event => {
              if (!mobile && event.detail === 0) heading.current?.focus({ preventScroll: true });
              onTogglePin(!pinned);
            }}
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
          triggers={triggers}
          persona={load.persona}
          onNavigate={(next, keyboard) => {
            keyboardPage.current = keyboard && !mobile ? next : null;
            onNavigate(next);
          }}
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
