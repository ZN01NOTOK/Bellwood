import { memo, useMemo, useState } from "react";
import type * as React from "react";
import type { PmId } from "../../shared/index.ts";
import { conversationKey, type DeviceKey, type DeviceStatus } from "../devices.ts";
import { NEEDS_YOU, YOUR_TURN } from "../format.ts";
import { cn } from "../lib/utils.ts";
import type { ConversationRef } from "../notify.ts";
import { filterProjectList, isPinned, type ProjectListComputerSwitcher, projectListOf } from "../project-list.ts";
import type { ConversationEntry } from "../selectors.ts";
import { Button } from "../ui/button.tsx";
import { ChevronDown, ChevronRight, MessageSquare, Pin, PinFilled, Plus } from "../ui/icons.ts";
import { WorkStatusGlyph } from "../ui/status-glyphs.tsx";
import { ComputerSwitcher } from "./ComputerSwitcher.tsx";
import { SearchField } from "./SearchField.tsx";
import { ArchiveRemaining } from "./TimeAgo.tsx";

export interface ProjectListComputer {
  key: DeviceKey;
  name: string;
  status: DeviceStatus;
}

export interface ProjectListProps {
  switcher?: ProjectListComputerSwitcher | null;
  search?: string;
  onSearch?: (query: string) => void;
  computer: ProjectListComputer;
  entries: readonly ConversationEntry[];
  waiting: ReadonlySet<string>;
  asking: ReadonlySet<string>;
  /** Pin toggles require a ready, writable connection. */
  readOnly: boolean;
  onSelect: (ref: ConversationRef) => void;
  onNewPm: () => void;
  onTogglePin: (pmId: PmId, pinned: boolean, device: DeviceKey) => void;
}

const GROUP_HEADING = "flex h-6.5 items-center gap-1.5 pr-2 text-minor font-medium text-list-ink-soft";
const GROUP_ICON = "size-3.5 shrink-0";

function GroupGroove() {
  return <div aria-hidden="true" data-testid="group-groove" className="groove" />;
}

export const ProjectRow = memo(function ProjectRow({
  deviceKey,
  deviceName,
  showDevice,
  entry,
  pageLayout,
  pinned = isPinned(entry),
  active,
  working,
  waiting,
  asking,
  readOnly,
  onSelect,
  onTogglePin,
}: {
  deviceKey: DeviceKey;
  deviceName?: string;
  showDevice?: boolean;
  entry: ConversationEntry;
  pageLayout: boolean;
  pinned?: boolean;
  active: boolean;
  working?: boolean;
  waiting: boolean;
  asking: boolean;
  readOnly: boolean;
  onSelect: (ref: ConversationRef) => void;
  onTogglePin: (pmId: PmId, pinned: boolean, device: DeviceKey) => void;
}) {
  const pm = entry.pm;
  const archivedAt = pm?.archivedAt ?? null;
  const waitsOnYou = asking ? NEEDS_YOU : waiting ? YOUR_TURN : null;

  return (
    <div
      data-pin-row={pageLayout ? undefined : conversationKey(deviceKey, entry.id)}
      data-device={pageLayout ? undefined : deviceKey}
      className={cn(
        "project-row flex min-w-0 items-center gap-1 rounded-pill transition-[background-color,box-shadow] duration-150 motion-reduce:transition-none",
        pageLayout ? "min-h-11 pr-3 pl-2" : "pointer-coarse:h-11 h-9 px-3",
        active ? "row-selected" : "hover:bg-list-hover",
      )}
    >
      <button
        type="button"
        title={deviceName ? `${entry.name} (${deviceName})` : undefined}
        aria-current={active ? "page" : undefined}
        onClick={() => onSelect({ device: deviceKey, id: entry.id })}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 self-stretch text-left focus-visible:outline-2 focus-visible:outline-border-focus"
      >
        <span className="project-identity contents">
          <span
            title={entry.name}
            className={cn("min-w-0 flex-1 truncate text-list-ink", pageLayout ? "text-body" : "ml-2 text-minor")}
          >
            {entry.name}
          </span>
        </span>{" "}
        {showDevice && <span className="max-w-[45%] truncate type-meta text-list-ink-soft">{deviceName}</span>}
        {working && !waitsOnYou && <WorkStatusGlyph status="running" className="size-4 shrink-0" />}
        {waitsOnYou !== null && (
          <>
            <span
              aria-hidden="true"
              data-testid="project-row-attention"
              data-attention={asking ? "asking" : "waiting"}
              title={waitsOnYou}
              className={cn("mx-1 size-2 shrink-0 rounded-full", pageLayout && asking ? "bg-rail-warn" : "bg-attention")}
            />
            <span className="sr-only">{waitsOnYou}</span>
          </>
        )}
        {archivedAt !== null && (
          <span className="project-row-meta shrink-0 text-xs text-list-ink-soft tabular-nums"><ArchiveRemaining archivedAt={archivedAt} /></span>
        )}
      </button>

      {pm !== null && (!pageLayout || archivedAt === null) && (
        <div className={cn("shrink-0 items-center", pageLayout ? "flex" : "row-shortcuts")}>
          <button
            type="button"
            aria-label={pinned ? `Unpin ${entry.name}` : `Pin ${entry.name}`}
            title={pinned ? "Unpin" : "Pin"}
            disabled={readOnly || archivedAt !== null}
            onClick={() => onTogglePin(pm.id, !pinned, deviceKey)}
            className={cn(
              "grid cursor-pointer place-items-center text-list-ink-soft transition-colors hover:bg-list-hover hover:text-list-ink focus-visible:outline-2 focus-visible:outline-border-focus disabled:cursor-not-allowed disabled:text-list-ink-disabled disabled:hover:bg-transparent disabled:hover:text-list-ink-disabled",
              pageLayout ? "size-11 rounded-sm" : "size-6 rounded-full",
            )}
          >
            {pinned ? <PinFilled className="size-3" /> : <Pin className="size-3" />}
          </button>
        </div>
      )}
    </div>
  );
});

export const ProjectList = memo(function ProjectList({
  search,
  onSearch,
  computer,
  switcher,
  entries,
  waiting,
  asking,
  readOnly,
  onSelect,
  onNewPm,
  onTogglePin,
}: ProjectListProps): React.ReactElement {

  const [localQuery, setLocalQuery] = useState("");
  const query = search ?? localQuery;
  const setQuery = onSearch ?? setLocalQuery;
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);

  const sections = useMemo(() => projectListOf(entries), [entries]);
  const filtered = useMemo(() => filterProjectList(sections, query), [sections, query]);

  const showArchived = archivedOpen || query.trim() !== "";
  const drawer = switcher && switcher.computers.length >= 2 ? switcher : null;
  if (!drawer && switcherOpen) setSwitcherOpen(false);

  const hasMatches = filtered.pinned.length + filtered.active.length + filtered.archived.length > 0;

  return (
    <section
      aria-label={computer.name}
      className="side-surface flex min-h-0 min-w-0 flex-1 flex-col pt-[var(--safe-top)] text-list-ink"
    >
      <header data-window-drag className="groove-bottom flex h-11 min-w-0 shrink-0 items-center justify-between gap-3 pr-3 pl-4">
        <div className={cn("flex min-w-0 flex-1 items-center", drawer && "-ml-1.5")}>
          {drawer ? (
            <ComputerSwitcher
              open={switcherOpen}
              computers={drawer.computers}
              selected={computer.key}
              trigger={
                <button
                  type="button"
                  aria-label={`Switch computer (${computer.name})`}
                  className="touch-target flex h-7 max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-sm px-1.5 text-left text-title font-semibold text-list-ink transition-colors hover:bg-list-hover focus-visible:outline-2 focus-visible:outline-border-focus"
                >
                  <span title={computer.name} className="min-w-0 truncate">
                    {computer.name}
                  </span>
                  <ChevronDown className="size-3 shrink-0 text-list-ink-soft" aria-hidden="true" />
                </button>
              }
              onOpenChange={setSwitcherOpen}
              onSelect={drawer.onSelectComputer}
              onManage={drawer.onManageComputers}
            />
          ) : (
            <h1 title={computer.name} className="min-w-0 truncate text-title font-semibold text-list-ink">
              {computer.name}
            </h1>
          )}
        </div>
        <Button variant="slot" size="icon" className="size-7 shrink-0" aria-label="New project manager" title="New project manager" onClick={onNewPm}>
          <Plus aria-hidden="true" />
        </Button>
      </header>

      <div className="shrink-0 px-2 pt-3 pb-1">
        <SearchField label="Search conversations" tone="list" value={query} onChange={setQuery} />
      </div>

      <div className="sidebar-list page-fade min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain px-2 pt-2 pb-4">
        {!hasMatches ? (
          <p className="px-4 py-6 text-center text-minor text-list-ink-soft">
            {query.trim() === "" ? "No project managers yet" : "No matching conversations"}
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-3">
            {filtered.pinned.length > 0 && (
              <section aria-label="Pinned" className="min-w-0">
                <h2 className={GROUP_HEADING}>
                  <Pin className={GROUP_ICON} aria-hidden="true" />
                  <span className="trim-cap">Pinned</span>
                </h2>
                <div className="grid grid-cols-1">
                  {filtered.pinned.map((entry) => {
                    const key = conversationKey(computer.key, entry.id);
                    return (
                      <ProjectRow
                        key={entry.id}
                        deviceKey={computer.key}
                        entry={entry}
                        pageLayout
                        active={false}
                        waiting={waiting.has(key)}
                        asking={asking.has(key)}
                        readOnly={readOnly}
                        onSelect={onSelect}
                        onTogglePin={onTogglePin}
                      />
                    );
                  })}
                </div>
              </section>
            )}

            {filtered.active.length > 0 && filtered.pinned.length > 0 && <GroupGroove />}
            {filtered.active.length > 0 && (
              <section aria-label="Project managers" className="min-w-0">
                <h2 className={GROUP_HEADING}>
                  <MessageSquare className={GROUP_ICON} aria-hidden="true" />
                  <span className="trim-cap">Project managers</span>
                </h2>
                <div className="grid grid-cols-1">
                  {filtered.active.map((entry) => {
                    const key = conversationKey(computer.key, entry.id);
                    return (
                      <ProjectRow
                        key={entry.id}
                        deviceKey={computer.key}
                        entry={entry}
                        pageLayout
                        active={false}
                        waiting={waiting.has(key)}
                        asking={asking.has(key)}
                        readOnly={readOnly}
                        onSelect={onSelect}
                        onTogglePin={onTogglePin}
                      />
                    );
                  })}
                </div>
              </section>
            )}

            {filtered.archived.length > 0 && filtered.pinned.length + filtered.active.length > 0 && <GroupGroove />}
            {filtered.archived.length > 0 && (
              <section aria-label="Archived" className="min-w-0">
                <button
                  type="button"
                  aria-expanded={showArchived}
                  onClick={() => setArchivedOpen((open) => !open)}
                  className={cn(GROUP_HEADING, "pointer-coarse:min-h-11 w-full cursor-pointer rounded-sm text-left hover:bg-list-hover focus-visible:outline-2 focus-visible:outline-border-focus")}
                >
                  <ChevronRight className={cn(GROUP_ICON, showArchived && "rotate-90")} aria-hidden="true" />
                  <span className="flex min-w-0 flex-1 items-baseline">
                    <span className="trim-cap">Archived</span>
                    <span className="trim-cap ml-auto text-xs tabular-nums">{filtered.archived.length}</span>
                  </span>
                </button>
                {showArchived && (
                  <div className="grid grid-cols-1">
                    {filtered.archived.map((entry) => {
                      const key = conversationKey(computer.key, entry.id);
                      return (
                        <ProjectRow
                          key={entry.id}
                          deviceKey={computer.key}
                          entry={entry}
                          pageLayout
                          active={false}
                          waiting={waiting.has(key)}
                          asking={asking.has(key)}
                          readOnly={readOnly}
                          onSelect={onSelect}
                          onTogglePin={onTogglePin}
                        />
                      );
                    })}
                  </div>
                )}
              </section>
            )}
          </div>
        )}
      </div>
    </section>
  );
});
