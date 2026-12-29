import { memo } from "react";
import type { ShellContent } from "../../../components/WorkPanelShell.tsx";
import { useLiveRead } from "../../../data-view.ts";
import { archiveDaysLeft } from "../../../format.ts";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import { sessionOf } from "../../../selectors.ts";
import type { SidebarRow } from "../../../sidebar.ts";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Menu, MenuItem } from "../../../ui/menu.tsx";
import { Row } from "../../../ui/row.tsx";
import { Info, MoreHorizontal, Pin, PinFilled } from "../../../ui/target-icons.ts";
import { TruncatedText } from "../../../ui/truncated-text.tsx";
import { useNow } from "../../../useNow.ts";

export const ProjectRow = memo(function ProjectRow({ item, selected, floating, duplicate, waiting, register, onPick, onInfo, onPin }: {
  item: SidebarRow;
  selected: boolean;
  floating: boolean;
  duplicate: boolean;
  waiting: boolean;
  register: (item: SidebarRow, node: HTMLElement | null) => void;
  onPick: ShellContent["select"];
  onInfo: (device: string, pmId: number) => void;
  onPin: ShellContent["togglePin"];
}) {
  const { key, entry, pinned, writable, pinLocked, working } = item;
  const { pm, name, id } = entry;
  const archived = pm?.archivedAt != null;
  const now = useNow(MINUTE_TICK_MS, archived ? Infinity : null);
  const failed = useLiveRead(key, (state) => state && sessionOf(state, id)?.status === "broken");
  const state = archived ? undefined : waiting ? "needsYou" : working ? "working" : failed || entry.lastMessage?.status === "failed" ? "error" : undefined;
  const left = pm?.archivedAt != null ? archiveDaysLeft(pm.archivedAt, now) : undefined;
  const end = duplicate ? item.name : left;
  const pin = pm && writable && !archived ? () => onPin(pm.id, !pinned, key) : null;
  const verb = pinned ? "Unpin" : "Pin";
  return (
    <li ref={(node) => register(item, node)}>
      <Row
        project={duplicate ? "with-device" : "plain"}
        name={name}
        state={state}
        selected={selected}
        rail={!floating}
        end={end && <span className="nw-project-end flex min-w-0"><TruncatedText>{end}</TruncatedText></span>}
        onClick={() => onPick({ device: key, id })}
        actions={pm && (
          <>
            {pin && <TargetIconButton quiet={!pinned} aria-label={`${verb} ${name}`} disabled={pinLocked} onClick={pin}>{pinned ? <PinFilled /> : <Pin />}</TargetIconButton>}
            <Menu align="end" trigger={<TargetIconButton aria-label={`More for ${name}`}><MoreHorizontal /></TargetIconButton>}>
              {pin && <MenuItem name={verb} icon={pinned ? PinFilled : Pin} disabled={pinLocked} onSelect={pin} />}
              <MenuItem name="Open info" icon={Info} onSelect={() => onInfo(key, pm.id)} />
            </Menu>
          </>
        )}
      />
    </li>
  );
});
