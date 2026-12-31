import { useMemo } from "react";
import { WorkGroupIcon } from "../../../ui/target-icons.ts";
import { homeLines } from "../work/group-order.ts";
import { TabPlace } from "../../../tab-state.ts";
import type { ReactNode } from "react";
import type { ShellModel } from "../../../components/WorkPanelShell.tsx";
import { useWorkerNow } from "../../../data-view.ts";
import { StateMark } from "../../../ui/status-glyphs.tsx";
import { Strip } from "../../../ui/strip.tsx";
import { TargetTabs } from "../../../ui/tabs.tsx";
import type { RightColumnState } from "../use-right-column.ts";
import { Loader } from "../../../ui/loader.tsx";
import { useWorkAccess } from "../../../work-visit.ts";
import { useWorkerRecord, workerMarkOf } from "../worker/worker-record.ts";

export function Mark({ device, id, state: { conversations, lookups } }: { device: string; id: number; state: ShellModel["state"] }) {
  const now = useWorkerNow(device, id);
  const { record } = useWorkerRecord(useWorkAccess(), id, now.guess ? conversations[id]?.workerId ?? null : null);
  const state = workerMarkOf(now, record);
  if (state) return <StateMark state={state} />;
  if (conversations[id]) return null;
  return lookups[id] === "missing" || lookups[id] === "error" ? <StateMark state="error" /> : <Loader />;
}

const names: Record<string, string> = {
  work: "Work", files: "Files", draft: "Side chat", terminal: "Terminal", "p:folders": "Folders", "p:memory": "Memory",
  "p:roles": "Worker roles", "p:history": "History", "p:triggers": "Triggers", "p:environment": "Environment",
  "p:worktree": "Worktree setup", "p:capabilities": "Capabilities",
};

export function PanelTabs({ tabs, model, leading, children, onHide }: {
  tabs: RightColumnState["tabs"]; model: ShellModel; leading: ReactNode; children: ReactNode; onHide: () => void;
}) {
  const groups = useMemo(() => {
    const map = new Map<number, { title: string; waiting: boolean }>();
    for (const line of homeLines(tabs.workers, false)) {
      if (line.kind === "group") map.set(line.groupId, { title: line.name, waiting: line.fact.state === "needsYou" });
    }
    return map;
  }, [tabs.workers]);
  const items = tabs.keys.map(key => {
    const place = key === tabs.key ? tabs.position : tabs.list.tabs.get(key);
    const identity = place?.id ?? key;
    if (key.startsWith("g:")) {
      const id = Number(key.slice(2));
      const group = groups.get(id);
      return { key, identity, title: group?.title ?? (place?.groupName ?? "Group") + " G" + id, mark: <WorkGroupIcon />, waiting: group?.waiting };
    }
    if (!key.startsWith("w:")) return { key, identity, title: names[key] ?? tabs.list.tabs.get(key)?.preview?.file.name ?? tabs.position.preview?.file.name ?? "File" };
    const id = Number(key.slice(2));
    const view = model.state.conversations[id];
    const title = view?.conversation.kind === "worker" && view.conversation.pmId === tabs.list.pmId ? view.conversation.title : "Worker";
    return { key, identity, title, mark: <Mark device={model.current.key} id={id} state={model.state} /> };
  });
  return (
    <TargetTabs key={tabs.owner} items={items} selected={tabs.key} onPick={tabs.open} onRemove={tabs.close} onHide={onHide} leading={leading}>
      {tabs.overflow && <Strip>100 tabs open. Close one to keep this tab.</Strip>}
      <TabPlace.Provider key={tabs.owner + tabs.key} value={tabs.position}>{children}</TabPlace.Provider>
    </TargetTabs>
  );
}
