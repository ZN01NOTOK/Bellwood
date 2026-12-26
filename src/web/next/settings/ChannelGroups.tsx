import { useState } from "react";
import { LABELS } from "../../channel-status.ts";
import type { ChannelsActions, FeishuChannelsView } from "../../channels-model.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { CHANNELS_GROUP_SEARCH_THRESHOLD } from "../../limits.ts";
import { TargetButton } from "../../ui/button.tsx";
import { TargetField } from "../../ui/input.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { Search } from "../../ui/target-icons.ts";
import { feishuGuestTierOrder, feishuGuestTierPolicy } from "../../../shared/feishu.ts";
import type { FeishuChatPolicyRequest, FeishuChatView, FeishuGuestTier, FeishuTriggerMode } from "../../../shared/feishu.ts";
import { TargetSelect } from "../../ui/select.tsx";

const PHASE = { loading: "", offline: "Offline", needs_update: "Needs update", unavailable: "Unavailable", error: "Couldn’t load", ready: "" };

export function ChannelGroups({ view, shown, actions, off }: { view: FeishuChannelsView; shown: FeishuChannelsView; actions: ChannelsActions; off: boolean }) {
  const [query, search] = useState("");
  const ready = view.nodes.filter(node => node.phase === "ready").map(node => node.key);
  const busy = off || !!actions.busy;
  // One computer alone has no row of its own, so its resync shows here.
  const resyncing = actions.busy === "resync:all" || (!view.multiDevice && actions.busy === `resync:${ready[0]}`);

  const groups = view.nodes.flatMap(node => node.groups.map(chat => ({ chat, node })));
  const searchable = groups.length > CHANNELS_GROUP_SEARCH_THRESHOLD;
  const needle = searchable ? query.toLowerCase().trim() : "";
  // None is an answer only once some computer gave it and no other one can still add to it.
  const unknown = shown.nodes.some(node => node.phase === "loading") ? "loading" : shown.nodes.some(node => node.phase === "ready") ? undefined : "failed";
  const visible = groups.filter(({ chat }) => chat.name.toLowerCase().includes(needle));
  return (
    <>
      <div>
        {searchable && <TargetField icon={<Search />} aria-label="Search project groups" placeholder="Search" value={query} onChange={e => search(e.target.value)} />}
        <GroupTitle name="Project groups" columns={[{ id: "channel-replies", label: "Replies" }, { id: "channel-guests", label: "Guests can" }]} />
        {visible.map(({ chat, node }) => (
          <ChannelPolicy key={JSON.stringify([node.deviceId, chat.chatId, chat.guestTier])} chat={chat}
            off={busy || node.phase !== "ready" || !view.bot?.canManageGroups} computer={view.multiDevice ? node.name : ""}
            save={policy => actions.setPolicy(node.key, policy)} />
        ))}
        {!visible.length && <TargetSettingsRow label={!groups.length && unknown ? "Groups" : needle ? "No matching project groups" : "No project groups yet"} unknown={groups.length ? undefined : unknown} />}
        <TargetSettingsRow label="Resync groups" acts busy={resyncing} off={busy || !ready.length} onOpen={() => actions.resync(ready)} />
      </div>
      {view.multiDevice && <div>
        <GroupTitle name="Computers" />
        {shown.nodes.map(node => (
          <TargetSettingsRow key={node.key} label={node.name} unknown={node.phase === "loading" ? "loading" : undefined}
            value={node.sync === "out_of_sync" ? "Out of sync" : node.sync === "unconfigured" ? "Not synced" : node.status ? LABELS[node.status.state] : PHASE[node.phase]}
            error={actions.errors[`node:${node.key}`] ? "Couldn’t save changes. Try again." : null}
            control={node.phase === "ready" ? <TargetButton busy={actions.busy === `resync:${node.key}`} off={busy || !ready.includes(node.key)} onClick={() => actions.resync([node.key])}>Resync</TargetButton> :
              <TargetButton off={busy || node.phase === "offline"} onClick={() => actions.retryNode(node.key)}>Try again</TargetButton>} />
        ))}
      </div>}
      {!view.multiDevice && !!actions.errors["node:"] && <TargetSettingsRow label="Project groups" error="Couldn’t save changes. Try again." />}
    </>
  );
}

const TIERS = { observer: "Observer", chat_only: "Chat only", collaborator: "Collaborator" };
const OPTIONS = feishuGuestTierOrder().map(value => ({ value, label: TIERS[value] }));

export function ChannelPolicy({ chat, computer, off, save }: {
  chat: FeishuChatView;
  computer: string;
  off: boolean;
  save: (policy: FeishuChatPolicyRequest) => void;
}) {
  const [pending, ask] = useState<FeishuGuestTier | null>(null);
  if (chat.target.kind !== "pm" || chat.archived) return null;
  const { pmId } = chat.target;
  const label = computer ? `${chat.name} (${computer})` : chat.name;
  const choose = (tier: FeishuGuestTier) => {
    if (tier === chat.guestTier || off) return;
    if (feishuGuestTierPolicy(tier).wakesUnsandboxedPm) ask(tier);
    else save({ pmId, guestTier: tier });
  };
  if (pending && !off) {
    const more = pending === "collaborator" ? " They can also send files, answer decisions, and stop sessions." : "";
    return <TargetSettingsRow label={label} question={{
      id: JSON.stringify([chat.chatId, pending]),
      text: `Allow guests in ${label} to start project manager sessions with your computer’s permissions?${more}`,
      verb: `Allow ${TIERS[pending].toLowerCase()}`,
      onConfirm: () => { save({ pmId, guestTier: pending }); ask(null); }, onCancel: () => ask(null),
    }} />;
  }
  return (
    <TargetSettingsRow label={label} columns={[
      { headerId: "channel-replies", control: <TargetSelect label={`Replies for ${label}`} value={chat.triggerMode} disabled={off}
        options={[{ value: "auto", label: "Automatic" }, { value: "mention_only", label: "Mentions only" }]}
        onValueChange={mode => save({ pmId, triggerMode: mode as FeishuTriggerMode })} /> },
      { headerId: "channel-guests", control: <TargetSelect label={`Guests can for ${label}`} value={chat.guestTier} options={OPTIONS} disabled={off}
        onValueChange={v => choose(v as FeishuGuestTier)} /> },
    ]} />
  );
}
