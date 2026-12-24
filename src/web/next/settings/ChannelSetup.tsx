import { useEffect, useRef, useState } from "react";
import { parseFeishuAppId } from "../../../shared/feishu.ts";
import type { FeishuBrandName, FeishuStatusView } from "../../../shared/feishu.ts";
import { formatCountdown } from "../../browser-sessions.ts";
import type { ChannelsActions } from "../../channels-model.ts";
import { TargetQrCode } from "../../ui/registration-code.tsx";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { SECOND_TICK_MS } from "../../limits.ts";
import { TargetButton } from "../../ui/button.tsx";
import { TargetField } from "../../ui/input.tsx";
import { TargetSelect } from "../../ui/select.tsx";
import { useNow } from "../../useNow.ts";

export function ChannelSetup({ status, actions, off, onCancel }: {
  status: FeishuStatusView;
  actions: ChannelsActions;
  off: boolean;
  onCancel: () => void;
}) {
  const [manual, show] = useState(false);
  const [brand, setBrand] = useState<FeishuBrandName>("feishu");
  const [appId, setId] = useState("");
  const [secret, setSecret] = useState("");
  const id = parseFeishuAppId(appId.trim());
  const qr = status.registration;
  const now = useNow(SECOND_TICK_MS, qr?.expiresAt ?? null);
  const expired = qr && now >= qr.expiresAt;
  const renewed = useRef<number | null>(null);
  const locked = off || !!actions.busy;
  useEffect(() => {
    if (!expired || locked || renewed.current === qr.expiresAt) return;
    renewed.current = qr.expiresAt;
    actions.startRegistration();
  }, [actions, expired, locked, qr]);
  const cancel = () => {
    if (qr) actions.cancelRegistration();
    onCancel();
  };
  const connect = () => {
    if (id && secret.trim() && !locked) actions.connect({ appId: id, appSecret: secret.trim(), brand });
  };
  return (
    <>
      {qr && !expired ? (
        <>
          <TargetSettingsRow label="Scan with Lark or Feishu" value={formatCountdown(qr.expiresAt - now)}
            control={<TargetButton off={locked} onClick={cancel}>Cancel</TargetButton>} />
          {!off && <TargetQrCode text={qr.url} label="Feishu registration QR code" />}
        </>
      ) : (
        <TargetSettingsRow label={expired ? "Code expired" : "Connect Lark or Feishu"}
          control={<TargetButton busy={actions.busy === "register"} off={locked} onClick={actions.startRegistration}>{expired ? "Try again" : "Show QR code"}</TargetButton>} />
      )}
      <TargetSettingsRow label="App credentials" expanded={manual} onOpen={() => show(!manual)} />
      {manual && (
        <>
          <TargetSettingsRow label="Platform" control={<TargetSelect label="Platform" value={brand} disabled={locked}
            options={[{ value: "feishu", label: "Feishu" }, { value: "lark", label: "Lark" }]} onValueChange={v => setBrand(v as FeishuBrandName)} />} />
          <TargetSettingsRow label="App ID" swap={{ keepsLabel: true, buttons: null, field: (
            <TargetField aria-label="App ID" autoComplete="off" spellCheck={false} placeholder="cli_…" disabled={locked} maxLength={64} value={appId}
              error={appId.trim() && !id ? "Enter cli_ followed by letters or digits" : null} onChange={e => setId(e.target.value)} />
          ) }} />
          <TargetSettingsRow label="App secret" swap={{ keepsLabel: true, field: (
            <TargetField aria-label="App secret" type="password" autoComplete="off" disabled={locked} maxLength={256} value={secret}
              onChange={e => setSecret(e.target.value)} onKeyDown={e => { if (e.key === "Enter") connect(); }} />
          ), buttons: <TargetButton kind="main" busy={actions.busy === "connect"} off={locked || !id || !secret.trim()} onClick={connect}>Connect</TargetButton> }} />
        </>
      )}
    </>
  );
}
