import { handoverFact } from "../../handover-threshold.ts";
import { useNow } from "../../useNow.ts";
import { MINUTE_TICK_MS } from "../../limits.ts";
import type { ReactNode } from "react";
import { useLayoutEffect, useState } from "react";
import { PM_ARCHIVE_RETENTION_DAYS } from "../../../shared/limits.ts";
import { capabilitySections, capabilityTotals, useCapabilitiesView } from "../../capabilities-model.ts";
import { formatModelSummary } from "../../components/InfoTab.tsx";
import { useClient } from "../../device-scope.tsx";
import { archiveDaysLeft } from "../../format.ts";
import { useModelCatalog } from "../../models.tsx";
import { usePersona } from "../../pm-persona.ts";
import { Confirm } from "../../ui/confirm.tsx";
import { MenuBranches, MenuBranch, MenuChoice, MenuFacts, MenuLine, MenuPress } from "../../ui/menu.tsx";
import { Popover, TargetPopoverContent } from "../../ui/popover.tsx";
import { Strip } from "../../ui/strip.tsx";
import { useArchive, useConfirmed, useFallback } from "./home-model.ts";
import type { ProfilePane } from "./index.tsx";
import { homeRows } from "./rows.ts";

type Props = React.ComponentProps<typeof ProfilePane>;

export function ProjectMenu({ trigger, initial, onFiles, ...props }: Props & { trigger: ReactNode; initial: boolean; onFiles: () => void }) {
  const { pm, renewing, pinned, pinDisabled, readOnly, onTogglePin, onArchived } = props;
  const client = useClient();
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => { if (initial) requestAnimationFrame(() => setOpen(true)); }, [initial]);
  const [asking, setAsking] = useState<"renew" | "archive" | null>(null);
  const archive = useArchive(pm, () => { setAsking(null); onArchived(); });
  const renew = useConfirmed(pm.id, "Couldn’t start a new session", () => client.postRenewSession(pm.id));
  const subject = `${client.device ?? ""}:${pm.id}`;
  const close = () => {
    setAsking(null);
    renew.reset();
    archive.reset();
  };
  const select = (action: () => void) => () => { setOpen(false); action(); };
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        {trigger}
        <TargetPopoverContent size="small" align="start" aria-label={pm.name}>
          <ProjectRows props={props} select={select} onFiles={onFiles}>
            {switching => <>
              <MenuLine />
              <MenuPress name="New session" disabled={readOnly || switching || renewing} onSelect={select(() => setAsking("renew"))} />
              <MenuPress name={pinned ? "Unpin" : "Pin"} disabled={readOnly || pinDisabled} onSelect={select(() => onTogglePin(!pinned))} />
              <MenuPress name="Archive" disabled={readOnly} onSelect={select(() => setAsking("archive"))} />
            </>}
          </ProjectRows>
        </TargetPopoverContent>
      </Popover>
      <Confirm id={`renew:${subject}`} open={asking === "renew"} verb="New session" stops={false} busy={renew.busy} error={renew.error} onConfirm={() => renew.run(close)} onClose={close}>
        Start a new session? {pm.name} hands over its notes first, and your chat stays.
      </Confirm>
      <Confirm
        id={`archive:${subject}`}
        open={asking === "archive"}
        verb="Archive"
        busy={archive.busy}
        error={archive.error}
        onConfirm={() => archive.run(() => {
          close();
          onArchived();
        })}
        onClose={close}
      >
        Archive {pm.name}? Everything it’s running stops. You can bring it back for {PM_ARCHIVE_RETENTION_DAYS} days.
      </Confirm>
    </>
  );
}

export function ProjectRows({ props, select, onFiles, children }: {
  props: Props; select: (action: () => void) => () => void; onFiles: () => void; children: (switching: boolean) => ReactNode;
}) {
  const { pm, rev, defaultFallback, folders, triggers, project, readOnly, onNavigate, onOpenCapabilities } = props;
  const { load, retry } = usePersona(pm.id, rev);
  const persona = load.phase === "ready" ? load.persona : null;
  const archived = pm.archivedAt != null;
  const catalog = useModelCatalog(persona?.vendor ?? pm.vendor);
  const fallback = useFallback(pm, defaultFallback);
  const { data } = useCapabilitiesView({ kind: "pm", pmId: pm.id }, !archived);
  const rows = homeRows({ persona, folders, triggers, archived, project, changedCapabilities: data ? capabilityTotals(capabilitySections(data)).pinned : null });
  const now = useNow(MINUTE_TICK_MS);
  const remaining = pm.archivedAt == null ? null : archiveDaysLeft(pm.archivedAt, now);
  return (
    <>
      {load.phase === "error" && <Strip id="profile" action={{ label: "Try again", onClick: retry }}>Couldn’t load {pm.name}</Strip>}
      <MenuFacts rows={[{ label: "Model", value: persona ? formatModelSummary(persona, catalog) : "…" },
        ...(!archived ? handoverFact(props.handoverThreshold, props.handoverAt) : []),
        ...(archived ? [{ label: "Archived", value: remaining ?? "" }] : [])]} />
      <MenuLine />
      <MenuBranches label="Project">
        <MenuBranch name="Fallback" value={fallback.options.find(o => o.value === fallback.value)?.label} disabled={archived || readOnly}>
          {fallback.options.map(o => <MenuChoice key={o.value} name={o.label} checked={o.value === fallback.value} disabled={"disabled" in o && o.disabled} onSelect={() => fallback.change(o.value)} />)}
        </MenuBranch>
        {fallback.error && <Strip>{fallback.error}</Strip>}
        {rows.map(({ page, label, value }) => page === "folders" && folders.length === 1 && archived
          ? <MenuFacts key={page} rows={[{ label, value: value ?? "" }]} />
          : <MenuPress key={page} name={label} end={value ?? undefined} arrow onSelect={select(page === "capabilities" ? onOpenCapabilities :
            page === "folders" && folders.length === 1 ? onFiles : () => onNavigate(page))} />)}
        {!archived && children(!persona || persona.switchingToVendor != null)}
      </MenuBranches>
    </>
  );
}
