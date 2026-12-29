import type { ReactNode } from "react";
import type { Pm } from "../../../shared/index.ts";
import type { ShellContent, ShellModel } from "../../components/WorkPanelShell.tsx";
import { isDeviceWritable, isReadOnly } from "../../devices.ts";
import type { InfoPage } from "../../info-rows.ts";
import { isRenewing, sessionOf } from "../../selectors.ts";
import { useUnsavedGuard } from "../../unsaved-guard.tsx";
import { ProfilePane, ProjectMenu } from "../profile/index.tsx";

/** Hands one project of the ledger to its Profile. */
export function ProfilePage({ model, shell, pm, page, onBrowseFolder, onClose, trigger, initial, onFiles }: {
  trigger?: ReactNode;
  initial?: boolean;
  onFiles?: () => void;
  model: ShellModel;
  shell: ShellContent;
  pm: Pm;
  page: InfoPage | null;
  onBrowseFolder: (folderId: number) => void;
  onClose: () => void;
}) {
  const { guard } = useUnsavedGuard();
  const { state, current } = model;
  const entry = trigger ? shell.active : shell.profileEntry;
  const pin = shell.pins.placements?.get(current.key)?.get(pm.id);
  const props: React.ComponentProps<typeof ProfilePane> = {
    pm,
    project: entry?.project ?? null,
    folders: entry?.folders ?? [],
    triggers: state.triggers.filter((trigger) => trigger.pmId === pm.id),
    rev: state.personaRev[pm.id] ?? 0,
    renewing: entry != null && isRenewing(state, entry.id),
    page,
    readOnly: isReadOnly(current.status),
    pinned: pin?.pinned ?? (pm.pinnedAt != null),
    pinDisabled: !!pin?.locked || !isDeviceWritable(current.status, state),
    defaultFallback: state.fallback ?? "off",
    handoverThreshold: state.handoverThreshold,
    handoverAt: entry ? sessionOf(state, entry.id)?.handoverAt : undefined,
    onNavigate: (next) => guard(() => shell.openProfile(pm.id, next ?? undefined)),
    onClose,
    onTogglePin: (pinned) => shell.togglePin(pm.id, pinned, current.key),
    onArchived: onClose,
    onBrowseFolder,
    onOpenCapabilities: () => shell.openSettingsSection("capabilities", current.key, "pm"),
    onManageProviders: () => shell.openManageProviders(current.key),
  };
  const key = shell.keyOf(pm.id) + ":" + pm.createdAt;
  return trigger ? <ProjectMenu key={key} {...props} trigger={trigger} initial={!!initial} onFiles={onFiles ?? onClose} />
    : <ProfilePane key={key} {...props} />;
}
