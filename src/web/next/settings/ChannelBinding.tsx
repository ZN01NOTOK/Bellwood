import { useState } from "react";
import type { FeishuBindCodeResponse } from "../../../shared/feishu.ts";
import { formatCountdown } from "../../browser-sessions.ts";
import type { ChannelsActions } from "../../channels-model.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import type { DeviceKey } from "../../devices.ts";
import { SECOND_TICK_MS } from "../../limits.ts";
import { TargetButton } from "../../ui/button.tsx";
import { useNow } from "../../useNow.ts";

export function ChannelBinding({ actions, host, off }: { actions: ChannelsActions; host: DeviceKey | null; off: boolean }) {
  const [binding, set] = useState<FeishuBindCodeResponse | null>(null);
  const now = useNow(SECOND_TICK_MS, binding?.expiresAt ?? null);
  return (
    <>
      <TargetSettingsRow label="Owner binding" value={host === null ? "Waiting for host" : undefined}
        control={host !== null && <TargetButton busy={actions.busy === "bind"} off={off} onClick={() => void actions.issueBindCode(host).then(set)}>{binding ? "New binding code" : "Show binding code"}</TargetButton>} />
      {binding && (binding.expiresAt <= now ? <TargetSettingsRow label="Code expired" /> :
        <TargetSettingsRow label="Send this code to the bot in a direct message" value={`${binding.code} — ${formatCountdown(binding.expiresAt - now)}`} />)}
    </>
  );
}
