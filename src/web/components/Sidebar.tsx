import { useEffect, useState, type ReactNode } from "react";
import { conversationKey, isReadOnly } from "../devices.ts";
import { cn } from "../lib/utils.ts";
import type { ConversationRef } from "../notify.ts";
import type { SidebarRow } from "../sidebar.ts";
import { useSidebarPin } from "../sidebar-pin.ts";
import { Bell, ChevronDown, ChevronRight, Monitor, Pin, Plus, X } from "../ui/icons.ts";
import { WorkStatusGlyph } from "../ui/status-glyphs.tsx";
import { ProjectRow } from "./ProjectList.tsx";
import { SearchField } from "./SearchField.tsx";
import type { ShellContent, ShellModel } from "./WorkPanelShell.tsx";

const heading = "mt-3 flex h-8 gap-2 min-w-0 items-center pl-3 pr-1 text-xs font-medium text-list-ink-soft";
const toggle = "flex min-w-0 flex-1 items-center gap-1 hover:text-list-ink";
const headingIcon = "size-3 shrink-0 text-muted-foreground";

export function Sidebar({ model, content: c, onSelect, onRouter, onClose, children }: {
  model: ShellModel;
  content: ShellContent;
  onSelect: (ref: ConversationRef) => void;
  onRouter: () => void;
  onClose?: (() => void) | undefined;
  children: ReactNode;
}) {
  const { fleet } = model;
  const { groups, pinned, archived, sharedNames } = c.pins.sidebar!;
  const interaction = useSidebarPin(groups);
  const { projectSearch: query, setProjectSearch: setQuery } = c;
  const [expanded, setExpanded] = useState(() => new Map<string, boolean>());
  const [archiveOpen, setArchiveOpen] = useState(false);
  const router = c.routerSummary;
  const needle = query.trim().toLowerCase();
  const matches = ({ entry }: SidebarRow) => entry.name.toLowerCase().includes(needle) || entry.project?.name.toLowerCase().includes(needle);
  useEffect(() => {
    if (!fleet.listed || fleet.listFailed) return;
    const keys = new Set(groups.map(g => g.key));
    setExpanded(prev => [...prev.keys()].every(k => keys.has(k)) ? prev : new Map([...prev].filter(([key]) => keys.has(key))));
  }, [fleet.listed, fleet.listFailed, groups]);

  const isActive = ({ entry, key }: SidebarRow) =>
    !router.active && c.sidebarActiveRef?.device === key && c.sidebarActiveRef.id === entry.id;
  const row = (item: SidebarRow) => {
    const { entry, key, name, working, writable } = item;
    const id = conversationKey(key, entry.id);
    return <ProjectRow key={id} deviceKey={key} deviceName={name} entry={entry} pageLayout={false}
      showDevice={sharedNames.has(entry.name) && (item.pinned || entry.pm?.archivedAt != null)}
      active={isActive(item)}
      working={working} waiting={c.reminders.waiting.has(id)} asking={c.reminders.asking.has(id)}
      pinned={item.pinned} readOnly={!writable || item.pinLocked} onSelect={onSelect} onTogglePin={c.togglePin} />;
  };
  const showArchive = archiveOpen || !!needle;
  return <nav {...interaction} aria-label="Workspace" className="flex h-full min-w-0 flex-col bg-list px-2 pb-[var(--safe-bottom)] text-list-ink">
    <div data-window-drag className="window-controls-space shrink-0" />
    <div className="mt-2 flex items-center">
      <button aria-label={router.pendingCount ? `Router (${router.pendingCount} waiting)` : "Router"} aria-current={router.active ? "page" : undefined}
        className={cn("flex h-9 min-w-0 flex-1 items-center gap-2 rounded-pill px-3 text-minor hover:bg-list-hover focus-visible:outline-2 focus-visible:outline-border-focus", router.active && "row-selected")} onClick={onRouter}>
        <Bell className="size-4" />Router
        {router.pendingCount > 0 && <span aria-hidden="true" className="ml-auto size-2 rounded-full bg-attention" />}
        {router.working && <WorkStatusGlyph status="running" className="size-4" />}
        {router.pendingCount > 0 && <span data-testid="rail-router-badge" className="min-w-4 text-center text-minor tabular-nums">{router.pendingCount}</span>}
      </button>
      {onClose && <button aria-label="Close" onClick={onClose}><X className="size-4" /></button>}
    </div>
    <SearchField label="Search conversations" tone="list" className="mt-2 h-9 flex-none border-0" value={query} onChange={setQuery} />
    <div className="sidebar-list page-fade min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain">
      {pinned.some(matches) && <section aria-label="Pinned"><h2 className={cn(heading, "text-muted-foreground")}><Pin className={headingIcon} aria-hidden="true" />Pinned</h2>{pinned.filter(matches).map(row)}</section>}
      <section aria-label="Project managers">
        {groups.map(g => {
          const offline = isReadOnly(g.status);
          const open = !!needle || (expanded.get(g.key) ?? !offline);
          const Chevron = open ? ChevronDown : ChevronRight;
          const rows = g.active.filter(matches);
          const status = offline ? "Offline" : g.status === "reconnecting" ? "Reconnecting" : "Connecting";
          const online = g.status === "online";
          const label = online ? g.name : `${g.name}, ${status.toLowerCase()}`;
          return <section key={g.key} aria-label={g.name}>
            <header className={heading}>
              <button data-device-toggle={g.key} className={toggle} aria-label={label} title={label} aria-expanded={open && g.snapshot} disabled={!g.snapshot || !!needle}
                onClick={() => setExpanded(prev => new Map(prev).set(g.key, !open))}>
                <Monitor className={headingIcon} aria-hidden="true" />
                {g.snapshot && <Chevron data-device-chevron className="size-3 shrink-0" />}
                <span className="min-w-0 truncate font-medium text-muted-foreground" title={g.name}>{g.name}</span>
              </button>
              {online ? <button className="grid size-8 shrink-0 place-items-center rounded-full hover:bg-list-hover" aria-label="New project manager" title={`New project manager on ${g.name}`} onClick={() => c.openNewPm(g.key)}><Plus className="size-4" /></button>
                : <span className="text-xs">{status}</span>}
            </header>
            {open && g.snapshot && rows.map(row)}
          </section>;
        })}
      </section>
      {needle && ![...pinned, ...archived, ...groups.flatMap(g => g.active)].some(matches) && <p className="p-3 text-minor text-list-ink-soft">No matching conversations</p>}
      {archived.some(matches) && <section aria-label="Archived">
        <div className={heading}><button className={cn(toggle, "group")} aria-expanded={showArchive} disabled={!!needle} onClick={() => setArchiveOpen(!archiveOpen)}>
          <span className="font-medium text-muted-foreground group-hover:text-list-ink">Archived</span>
          {showArchive ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        </button></div>
        {archived.filter(item => matches(item) && (showArchive || isActive(item))).map(row)}
      </section>}
    </div>
    {children}
  </nav>;
}
