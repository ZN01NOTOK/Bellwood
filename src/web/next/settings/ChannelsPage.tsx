import { memo, useEffect, useRef, useState } from "react";
import { useFeishuChannels } from "../../channels-model.ts";
import { errorLine } from "../../format.ts";
import { SECOND_TICK_MS } from "../../limits.ts";
import { useNow } from "../../useNow.ts";
import { useDeviceRead } from "../../read-view.ts";
import type { SettingsComputer } from "../../settings-device-target.ts";
import { useAccount } from "../../settings-model.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { Empty, Unread } from "../../ui/empty.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { SettingsRefresh } from "./SettingsRefresh.tsx";
import { computerIssue } from "./computer-issue.ts";
import { TargetPanel } from "../../ui/panel.tsx";
import { Strip } from "../../ui/strip.tsx";
import { Hash } from "../../ui/target-icons.ts";
import { ChannelBot } from "./ChannelBot.tsx";
import { ChannelGroups } from "./ChannelGroups.tsx";
import { ChannelSetup } from "./ChannelSetup.tsx";

export const ChannelsPage = memo(function ChannelsPage({ computers, onClose }: { computers: readonly SettingsComputer[]; onClose: () => void }) {
  const account = useAccount({ enabled: computers.length > 1 });
  const { view, shown, display, fetching, actions } = useFeishuChannels(computers, account.status, { keep: true });
  const { writable } = useDeviceRead("");
  const [setup, setSetup] = useState(false);
  const [hidden, hide] = useState("");
  const { bot, local, nodes } = view;
  const status = bot?.status ?? display;
  useEffect(() => {
    if (status?.appId && status.state !== "auth_failed") setSetup(false);
  }, [status]);
  const ready = local.phase === "ready" && writable;
  const busy = actions.busy !== null;
  const registering = actions.busy === "register";
  const expires = status?.registration?.expiresAt;
  const now = useNow(SECOND_TICK_MS, expires ?? null);
  const expired = useRef<number | null>(null);
  const renewed = useRef<number | null>(null);
  useEffect(() => {
    // The first recheck can already have dropped the cached expired code.
    if (expires !== undefined && expires <= now) expired.current = expires;
    else if (expires !== undefined || status?.appId) expired.current = null;
    if (!ready || busy || expired.current === null || expired.current === renewed.current) return;
    if (status?.appId || (!status?.registration && status?.state !== "unconfigured")) return;
    renewed.current = expired.current;
    setSetup(true);
    actions.startRegistration();
  }, [actions, busy, expires, now, ready, status]);
  const groups = nodes.some(node => node.groups.length > 0);
  // One computer alone may have no channel at all, so there is no row to name before it answers.
  const isUnread = !status && !groups && !view.multiDevice;
  const empty = status?.state === "unconfigured" && !status.registration && !setup && !groups && !view.multiDevice;
  const problem = computerIssue(writable) ?? (local.phase === "unavailable" ? "Feishu is unavailable on this computer" :
    local.phase !== "loading" && !ready ? "Couldn’t load channels" : null);
  const failed = actions.errors.bot;
  const missing = bot?.missing.join(", ");
  const accountError = view.multiDevice && (account.error ?? account.loadError);
  const lost = status?.state === "auth_failed" || (status?.lastError && status.state !== "connected");
  const notice = problem ?? (failed ? "Couldn’t save the channel change. Try again." : accountError ? errorLine(accountError) :
    missing ? `Grant the missing permissions and resync groups. ${missing}` : lost ? "Check your app credentials and reconnect." : "");
  const refresh = () => { hide(""); actions.refresh(); };
  const connect = () => {
    setSetup(true);
    if (ready && !busy) actions.startRegistration();
  };
  return (
    <TargetPanel place="settings" title="Channels" mode={isUnread || empty ? "fill" : "scroll"} onClose={onClose}
      actions={<SettingsRefresh busy={fetching} disabled={!writable || busy} refresh={refresh} />}
      strip={notice && hidden !== notice && !isUnread && (
        <Strip place="settings" id={notice} onDismiss={() => hide(notice)}
          {...(lost && ready && bot?.canSetUp ? { action: { label: "Connect again", onClick: connect, busy: registering, off: busy } } :
            problem || accountError ? { action: { label: "Try again", onClick: refresh, busy: fetching } } : {})}>{notice}</Strip>
      )}>
      {isUnread ? (
        <Unread failed={problem ?? (local.phase !== "loading" && "Couldn’t load channels")} busy={fetching} onRetry={refresh} />
      ) : empty ? (
        <Empty icon={Hash} {...(ready ? { action: { label: "Connect Lark or Feishu", onClick: connect, busy: registering, off: busy } } : {})}>No channels yet</Empty>
      ) : (
        <>
          {!status && view.multiDevice && <div>
            <GroupTitle name="Lark / Feishu" />
            {["Lark / Feishu", "Host computer"].map(name => <TargetSettingsRow key={name} label={name} unknown={local.phase === "loading" && writable ? "loading" : "failed"} />)}
          </div>}
          {status && <div>
            <ChannelBot key={status.appId ?? "setup"} status={status} view={view} shown={shown} account={account} actions={actions} off={!ready} />
            {(bot?.canSetUp || status.registration || status.state === "registering") && (
              <ChannelSetup now={now} status={status} actions={actions} off={!ready} onCancel={() => { expired.current = null; setSetup(false); }} />
            )}
          </div>}
          {(groups || bot?.canManageGroups || view.multiDevice) && <ChannelGroups view={view} shown={shown} actions={actions} off={!writable} />}
        </>
      )}
    </TargetPanel>
  );
});
