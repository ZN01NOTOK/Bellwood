import { useEffect, useMemo, useState } from "react";
import type { Ref } from "react";
import type { ShellContent, ShellModel } from "../../../components/WorkPanelShell.tsx";
import { useAllWaiting } from "../../../data-view.ts";
import { conversationKey, isReadOnly } from "../../../devices.ts";
import type { SidebarRow } from "../../../sidebar.ts";
import { useProjectPins } from "../../../sidebar-pin.ts";
import { Badge } from "../../../ui/badge.tsx";
import { TargetIconButton } from "../../../ui/button.tsx";
import { LoadFailed } from "../../../ui/empty.tsx";
import { GroupTitle, Row } from "../../../ui/row.tsx";
import { useScrollArea } from "../../../ui/scroll-area.ts";
import { Strip } from "../../../ui/strip.tsx";
import { Archive, Bell, Monitor, Pin, Plus } from "../../../ui/target-icons.ts";
import { Footer } from "./Footer.tsx";
import { ProjectNotice } from "./ProjectNotice.tsx";
import { ProjectRow } from "./ProjectRow.tsx";

export interface ListActions {
  create: (device: string) => void;
  pick: ShellContent["select"];
  info: (device: string, pmId: number) => void;
  router: () => void;
  settings: () => void;
  account: () => void;
}

export function ProjectList({ model, shell, actions, floating, routerRef }: {
  model: ShellModel;
  shell: ShellContent;
  actions: ListActions;
  floating: boolean;
  routerRef: Ref<HTMLButtonElement>;
}) {
  const { groups, pinned, archived, sharedNames } = shell.pins.sidebar!;
  const { ref, register, heading } = useProjectPins(groups);
  const scroll = useScrollArea<HTMLDivElement>(undefined, "list");
  const { cards, complete } = useAllWaiting();
  const waiting = useMemo(() => new Set(cards.map(({ device, pmId }) => `${device}/${pmId}`)), [cards]);
  const [expanded, setExpanded] = useState(() => new Map<string, boolean>());
  const [archiveOpen, setArchiveOpen] = useState(false);
  useEffect(() => {
    const keys = new Set(groups.map(group => group.key));
    setExpanded(prev => [...prev.keys()].every(key => keys.has(key)) ? prev : new Map([...prev].filter(([key]) => keys.has(key))));
  }, [groups]);
  const { routerSummary: router, sidebarActiveRef: selected } = shell;
  const active = ({ key, entry }: SidebarRow) => !router.active && selected?.device === key && selected.id === entry.id;
  const row = (item: SidebarRow) => (
    <ProjectRow
      key={conversationKey(item.key, item.entry.id)}
      item={item}
      selected={active(item)}
      floating={floating}
      duplicate={(item.pinned || item.entry.pm?.archivedAt != null) && sharedNames.has(item.entry.name)}
      waiting={waiting.has(`${item.key}/${item.entry.pm?.id}`)}
      register={register}
      onPick={actions.pick}
      onInfo={actions.info}
      onPin={shell.togglePin}
    />
  );
  return (
    <nav ref={ref} aria-label="Projects" className="flex min-h-0 min-w-0 flex-1 flex-col py-2">
      <div className="shrink-0 px-2">
        <Row ref={routerRef} name="Router" icon={Bell} rail={!floating} selected={router.active} onClick={actions.router}
          end={complete && router.pendingCount > 0 ? <Badge count={router.pendingCount} /> : undefined} />
      </div>
      <div ref={scroll} className="flex-auto">
        {model.fleet.listFailed && (groups.some(group => group.snapshot)
          ? <Strip id="projects" action={{ label: "Try again", onClick: shell.refreshFleet }}>Can’t load your projects</Strip>
          : <LoadFailed onRetry={shell.refreshFleet}>Can’t load your projects</LoadFailed>)}
        {pinned.length > 0 && <section aria-label="Pinned"><GroupTitle small name="Pinned" icon={Pin} /><ul>{pinned.map(row)}</ul></section>}
        {groups.map(group => {
          const offline = isReadOnly(group.status);
          const status = offline ? "Offline" : group.status === "connecting" ? "Connecting" : group.status === "reconnecting" ? "Reconnecting" : undefined;
          const open = group.snapshot && (expanded.get(group.key) ?? !offline);
          return (
            <section key={group.key} aria-label={group.name}>
              <div ref={heading(group.key)}>
                <GroupTitle small name={group.name} icon={Monitor} end={status} open={open}
                  action={group.writable && (
                    <TargetIconButton aria-label={`New project manager on ${group.name}`} onClick={() => actions.create(group.key)}><Plus /></TargetIconButton>
                  )}
                  onToggle={group.active.length ? () => setExpanded(prev => new Map(prev).set(group.key, !open)) : undefined} />
              </div>
              {open && <ul>{group.active.map(row)}</ul>}
            </section>
          );
        })}
        {archived.length > 0 && (
          <section aria-label="Archived">
            <GroupTitle small name="Archived" icon={Archive} open={archiveOpen} onToggle={() => setArchiveOpen(!archiveOpen)} />
            <ul>{archived.filter(item => archiveOpen || active(item)).map(row)}</ul>
          </section>
        )}
      </div>
      <Footer key={model.current.key} model={model} shell={shell} actions={actions} />
      {floating && shell.pins.notice && <ProjectNotice shell={shell} />}
    </nav>
  );
}
