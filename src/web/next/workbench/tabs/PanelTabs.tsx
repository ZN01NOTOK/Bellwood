import { TabPlace } from "../../../tab-state.ts";
import type { ReactNode } from "react";
import type { ShellModel } from "../../../components/WorkPanelShell.tsx";
import { useWorkerNow } from "../../../data-view.ts";
import { StateMark } from "../../../ui/status-glyphs.tsx";
import { Strip } from "../../../ui/strip.tsx";
import { TargetTabs } from "../../../ui/tabs.tsx";
import type { RightColumnState } from "../use-right-column.ts";
import { headerStateOf } from "../worker/subject.ts";

export function Mark({ device, id }: { device: string; id: number }) {
  const state = headerStateOf(useWorkerNow(device, id));
  return state && <StateMark state={state} />;
}

const names: Record<string, string> = {
  work: "Work", files: "Files", draft: "Side chat", terminal: "Terminal", "p:folders": "Folders", "p:memory": "Memory",
  "p:roles": "Worker roles", "p:history": "History", "p:triggers": "Triggers", "p:environment": "Environment",
  "p:worktree": "Worktree setup", "p:capabilities": "Capabilities",
};

export function PanelTabs({ tabs, model, leading, children, onHide }: {
  tabs: RightColumnState["tabs"]; model: ShellModel; leading: ReactNode; children: ReactNode; onHide: () => void;
}) {
  const items = tabs.keys.map(key => {
    if (!key.startsWith("w:")) return { key, title: names[key] ?? tabs.list.tabs.get(key)?.preview?.file.name ?? tabs.position.preview?.file.name ?? "File" };
    const id = Number(key.slice(2));
    const view = model.state.conversations[id];
    const title = view?.conversation.kind === "worker" && view.conversation.pmId === tabs.list.pmId ? view.conversation.title : "Worker";
    return { key, title, mark: <Mark device={model.current.key} id={id} /> };
  });
  return (
    <TargetTabs items={items} selected={tabs.key} onPick={tabs.open} onRemove={tabs.close} onHide={onHide} leading={leading}>
      {tabs.overflow && <Strip>100 tabs open. Close one to keep this tab.</Strip>}
      <TabPlace.Provider key={tabs.owner + tabs.key} value={tabs.position}>{children}</TabPlace.Provider>
    </TargetTabs>
  );
}
