import { useState } from "react";
import type { FeishuStatusView } from "../../../shared/feishu.ts";
import { canHost, LABELS } from "../../channel-status.ts";
import type { ChannelsActions, FeishuChannelsView } from "../../channels-model.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { promotePriority } from "../../settings-model.ts";
import type { useAccount } from "../../settings-model.ts";
import { TargetButton, TargetIconButton } from "../../ui/button.tsx";
import { Menu, MenuItem } from "../../ui/menu.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { TargetSelect } from "../../ui/select.tsx";
import { TargetSwitch } from "../../ui/switch.tsx";
import { MoreHorizontal } from "../../ui/target-icons.ts";
import { ChannelBinding } from "./ChannelBinding.tsx";

export function ChannelBot({ status, view, shown, account, actions, off }: {
  status: FeishuStatusView;
  view: FeishuChannelsView;
  /** The same with earlier answers that are being checked, only to read. */
  shown: FeishuChannelsView;
  account: ReturnType<typeof useAccount>;
  actions: ChannelsActions;
  off: boolean;
}) {
  const [confirm, ask] = useState(false);
  const [dissolve, setDissolve] = useState(false);
  const name = status.botName || "Lark / Feishu";
  const locked = actions.busy !== null || off;
  const { priority, hubOrder, bot } = view;
  const host = hubOrder?.find(row => row.isHub);
  const shownHost = shown.hubOrder?.find(row => row.isHub);
  const isHostUnread = !shownHost && shown.nodes.some(node => node.phase === "loading");
  const options = hubOrder?.map(row => ({
    label: row.name, value: row.id, disabled: row.rank === null || !canHost(row, status.appId !== null),
  }));
  const promote = (id: string) => {
    const row = options?.find(option => option.value === id);
    if (!locked && row && !row.disabled) void account.setPriority(promotePriority(priority, row.value), row.value);
  };
  return (
    <>
      <GroupTitle name="Lark / Feishu" />
      {status.appId && <TargetSettingsRow label={name} value={LABELS[status.state]}
        control={<Menu align="end" trigger={<TargetIconButton quiet aria-label={`More for ${name}`} disabled={locked}><MoreHorizontal /></TargetIconButton>}>
          <MenuItem name="Disconnect" onSelect={() => { setDissolve(false); ask(true); }} />
        </Menu>}
        question={confirm && !off ? {
          id: JSON.stringify([status.appId, dissolve]), text: `Disconnect ${name}?`, verb: "Disconnect", busy: actions.busy === "disconnect", off: locked,
          onConfirm: () => void actions.disconnect(dissolve).then(ok => { if (ok) ask(false); }), onCancel: () => ask(false),
        } : null} />}
      {confirm && !off && <TargetSettingsRow label="Dissolve its project groups too"
        control={<TargetSwitch aria-label="Dissolve its project groups too" checked={dissolve} disabled={locked} onCheckedChange={setDissolve} />} />}
      {confirm && view.hasOfflineComputers && <TargetSettingsRow label="Offline computers disconnect when they reconnect" />}
      {!options && status.appId && <TargetSettingsRow label="Host computer" value={status.hosting === false ? "Waiting for host" : view.local.name || "This computer"} />}
      {options && <TargetSettingsRow label="Host computer" unknown={isHostUnread ? "loading" : undefined} value={account.busy ? "Switching…" : undefined}
        control={<TargetSelect label="Host computer" value={shownHost?.id ?? "Waiting for host"} options={options} disabled={locked || !!account.busy || !options.length}
          onValueChange={promote} />} />}
      {host?.rank && host.rank > 1 && canHost(host, !!status.appId) && <TargetSettingsRow label={host.name}
        control={<TargetButton off={locked || !!account.busy} onClick={() => promote(host.id)}>Keep as host</TargetButton>} />}
      {status.ownerOpenId && <TargetSettingsRow label="Owner" value={status.ownerName ?? status.ownerOpenId} />}
      {status.state === "awaiting_owner" && <ChannelBinding key={bot?.hostKey ?? "waiting"} actions={actions} host={bot?.hostKey ?? null} off={locked} />}
    </>
  );
}
