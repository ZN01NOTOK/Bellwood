import type { ShellContent } from "../../../components/WorkPanelShell.tsx";
import { Toast, ToastPlace } from "../../../ui/toast.tsx";
import type { NoticeItem } from "../../../ui/toast.tsx";

export function pinNotice(shell: ShellContent): NoticeItem | null {
  const { notice, dismiss, sidebar } = shell.pins;
  if (!notice) return null;
  const item = sidebar?.groups.flatMap(group => [...group.active, ...group.pinned]).find(row => `${row.key}/${row.entry.pm?.id}` === notice.id);
  const pm = item?.entry.pm;
  const retry = notice.severity === "error" && item?.writable && !item.pinLocked && pm
    ? { label: "Try again", onClick: () => shell.togglePin(pm.id, !item.pinned, item.key) } : undefined;
  return {
    id: JSON.stringify([notice.id, notice.text, item?.pinned, !!retry]),
    kind: notice.severity === "error" ? "error" : "done",
    children: notice.text, onDismiss: dismiss, ...(retry && { action: retry }),
  };
}

export function ProjectNotice({ shell }: { shell: ShellContent }) {
  const pin = pinNotice(shell);
  return pin && <ToastPlace><Toast id={pin.id} kind={pin.kind} action={pin.action} onDismiss={pin.onDismiss}>{pin.children}</Toast></ToastPlace>;
}
