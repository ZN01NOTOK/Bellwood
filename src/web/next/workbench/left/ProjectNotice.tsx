import type { ShellContent } from "../../../components/WorkPanelShell.tsx";
import { Toast, ToastPlace } from "../../../ui/toast.tsx";

export function ProjectNotice({ shell }: { shell: ShellContent }) {
  const { notice, dismiss, sidebar } = shell.pins;
  if (!notice) return shell.reconnecting ? (
    <ToastPlace><Toast id="reconnecting" kind="busy">Reconnecting</Toast></ToastPlace>
  ) : null;
  const item = sidebar?.groups.flatMap(group => [...group.active, ...group.pinned]).find(row => `${row.key}/${row.entry.pm?.id}` === notice.id);
  const pm = item?.entry.pm;
  const retry = notice.severity === "error" && item?.writable && !item.pinLocked && pm
    ? { label: "Try again", onClick: () => shell.togglePin(pm.id, !item.pinned, item.key) } : undefined;
  return (
    <ToastPlace>
      <Toast id={notice.id} kind={notice.severity === "error" ? "error" : "done"} action={retry} onDismiss={dismiss}>{notice.text}</Toast>
    </ToastPlace>
  );
}
