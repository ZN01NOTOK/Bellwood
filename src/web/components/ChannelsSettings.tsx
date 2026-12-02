import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { memo, useState } from "react";
import type { FeishuBindCodeResponse, FeishuConnectionState, FeishuRegistrationView, FeishuStatusView } from "../../shared/feishu.ts";
import { ApiError, feishuSetup } from "../client.ts";
import { formatCountdown } from "../browser-sessions.ts";
import { FEISHU_SETUP_POLL_MS, SECOND_TICK_MS } from "../limits.ts";
import { useClient } from "../device-scope.tsx";
import { useNow } from "../useNow.ts";
import { FeishuLogo } from "../ui/icons.ts";
import { Switch } from "../ui/switch.tsx";
import { CredentialsForm, ProjectPolicy } from "./FeishuForms.tsx";
import { QrCode } from "./QrCode.tsx";
import { InfoAction, ReadonlyValue, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

const channelIcon = <FeishuLogo className="size-5 shrink-0" />;
const QUERY_KEY = ["feishu-setup"] as const;
const LABELS: Record<FeishuConnectionState, string> = {
  unconfigured: "Not connected",
  registering: "Waiting for scan",
  connecting: "Connecting…",
  awaiting_owner: "Waiting for owner",
  connected: "Connected",
  needs_permission: "Missing permissions",
  auth_failed: "Authentication failed",
  disabled: "Disabled",
};

const RegistrationQr = memo(QrCode);

function CodeDisplay({ code }: { code: FeishuRegistrationView | FeishuBindCodeResponse }) {
  const now = useNow(SECOND_TICK_MS, code.expiresAt);
  if (now >= code.expiresAt)
    return (
      <p role="status" className="py-2 text-center text-minor">
        Code expired
      </p>
    );
  return (
    <div className="flex flex-col items-center gap-2 py-3">
      {"url" in code ? (
        <RegistrationQr text={code.url} label="Feishu registration QR code" className="size-40" />
      ) : (
        <>
          <strong className="font-mono text-title tracking-widest">{code.code}</strong>
          <p className="text-minor">Send this code to the bot in a direct message.</p>
        </>
      )}
      <p className="info-val text-minor tabular-nums">Expires in {formatCountdown(code.expiresAt - now)}</p>
    </div>
  );
}

function unavailable(error: unknown) {
  if (error instanceof ApiError && error.code === "forbidden_peer") return "Open Channels on the host computer.";
  if (error instanceof ApiError && error.code === "unavailable") return "Feishu is unavailable on this computer.";
  return null;
}

function FeishuChannel({ status, refresh, refreshing }: { status: FeishuStatusView; refresh: () => void; refreshing: boolean }) {
  const client = useQueryClient();
  const [manual, setManual] = useState(false);
  const [binding, setBinding] = useState<FeishuBindCodeResponse | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [dissolve, setDissolve] = useState(false);
  const mutation = useMutation({
    gcTime: 0,
    mutationFn: (operation: () => Promise<unknown>) => operation(),
    onSettled: () => client.invalidateQueries({ queryKey: QUERY_KEY }),
  });
  const busy = mutation.isPending;
  const change = mutation.mutate;
  const canSetUp = status.state === "unconfigured" || status.state === "auth_failed";
  const ready = ["awaiting_owner", "connected", "needs_permission"].includes(status.state);
  const projects = status.chats.filter((chat) => chat.target.kind === "pm" && !chat.archived);
  return (
    <>
      <SettingsGroup
        title="Lark / Feishu"
        titleIcon={channelIcon}
        action={
          <InfoAction disabled={busy || refreshing} onClick={refresh}>
            Refresh
          </InfoAction>
        }
      >
        <SettingsRow label="Status">{(id) => <ReadonlyValue id={id}>{LABELS[status.state]}</ReadonlyValue>}</SettingsRow>
        {status.botName && <SettingsRow label="Bot">{(id) => <ReadonlyValue id={id}>{status.botName}</ReadonlyValue>}</SettingsRow>}
        {status.ownerOpenId && (
          <SettingsRow label="Owner">
            {(id) => <ReadonlyValue id={id}>{status.ownerName ?? status.ownerOpenId}</ReadonlyValue>}
          </SettingsRow>
        )}
        {status.lastError && status.state !== "connected" && (
          <RowError>
            {status.state === "auth_failed"
              ? "Check your app credentials and reconnect."
              : "Feishu reported a connection error. Check the daemon log for details."}
          </RowError>
        )}
        {status.missing.length > 0 && <RowError>Grant the missing permissions and resync: {status.missing.join(", ")}</RowError>}
        {mutation.isError && (
          <RowError>{unavailable(mutation.error) ?? "The request failed. Check your connection and try again."}</RowError>
        )}
        {(canSetUp || status.registration) && (
          <SettingsRow label="QR registration">
            {(id) =>
              status.registration ? (
                <InfoAction id={id} disabled={busy} onClick={() => change(feishuSetup.cancel)}>
                  Cancel registration
                </InfoAction>
              ) : (
                <InfoAction id={id} disabled={busy} onClick={() => change(feishuSetup.register)}>
                  Show QR code
                </InfoAction>
              )
            }
          </SettingsRow>
        )}
        {status.registration && <CodeDisplay code={status.registration} />}
        {canSetUp && (
          <SettingsRow label="App credentials">
            {(id) => (
              <InfoAction id={id} disabled={busy} aria-expanded={manual} onClick={() => setManual(!manual)}>
                {manual ? "Hide form" : "Enter manually"}
              </InfoAction>
            )}
          </SettingsRow>
        )}
        {canSetUp && manual && <CredentialsForm busy={busy} connect={(input) => change(() => feishuSetup.connect(input))} />}
        {status.state === "awaiting_owner" && (
          <>
            <SettingsRow label="Owner binding">
              {(id) => (
                <InfoAction id={id} disabled={busy} onClick={() => change(async () => setBinding(await feishuSetup.bind()))}>
                  {binding ? "New binding code" : "Show binding code"}
                </InfoAction>
              )}
            </SettingsRow>
            {binding && <CodeDisplay code={binding} />}
          </>
        )}
      </SettingsGroup>
      {ready && (
        <SettingsGroup
          title="Project groups"
          action={
            <InfoAction disabled={busy} onClick={() => change(feishuSetup.resync)}>
              Resync groups
            </InfoAction>
          }
        >
          {projects.length === 0 && <p className="py-2 text-minor">No project groups yet.</p>}
        </SettingsGroup>
      )}
      {ready &&
        projects.map((chat) => (
          <ProjectPolicy
            key={chat.chatId}
            chat={chat}
            busy={busy}
            save={(policy) => change(() => feishuSetup.policy(policy))}
          />
        ))}
      {status.appId && (
        <SettingsGroup label="Connection">
          <SettingsRow label={confirm ? "Disconnect this app?" : "Connection"}>
            {(id) =>
              confirm ? (
                <>
                  <InfoAction
                    disabled={busy}
                    onClick={() => {
                      setConfirm(false);
                      setDissolve(false);
                    }}
                  >
                    Cancel
                  </InfoAction>
                  <InfoAction id={id} danger disabled={busy} onClick={() => change(() => feishuSetup.disconnect(dissolve))}>
                    Confirm disconnect
                  </InfoAction>
                </>
              ) : (
                <InfoAction id={id} danger disabled={busy} onClick={() => setConfirm(true)}>
                  Disconnect…
                </InfoAction>
              )
            }
          </SettingsRow>
          {confirm && (
            <SettingsRow label="Also dissolve project groups">
              {(id) => <Switch id={id} disabled={busy} checked={dissolve} onCheckedChange={setDissolve} />}
            </SettingsRow>
          )}
        </SettingsGroup>
      )}
    </>
  );
}

export function ChannelsSettings() {
  const client = useClient();
  if (client.device !== null)
    return (
      <SettingsGroup title="Lark / Feishu" titleIcon={channelIcon}>
        <p className="py-2 text-minor">Open Channels on the host computer.</p>
      </SettingsGroup>
    );
  return <LocalChannelsSettings />;
}

function LocalChannelsSettings() {
  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: ({ signal }) => feishuSetup.status(signal),
    retry: false,
    gcTime: 0,
    refetchInterval: ({ state }) =>
      state.data && !state.error && ["registering", "connecting", "awaiting_owner"].includes(state.data.state)
        ? FEISHU_SETUP_POLL_MS
        : false,
  });
  if (query.error || !query.data)
    return (
      <SettingsGroup
        title="Lark / Feishu"
        titleIcon={channelIcon}
        action={
          query.error && (
            <InfoAction disabled={query.isFetching} onClick={() => void query.refetch()}>
              Retry
            </InfoAction>
          )
        }
      >
        {query.error ? (
          <RowError>{unavailable(query.error) ?? "Could not load Feishu settings."}</RowError>
        ) : (
          <p role="status" className="py-2 text-minor">
            Loading…
          </p>
        )}
      </SettingsGroup>
    );
  return (
    <FeishuChannel
      key={query.data.appId ?? "setup"}
      status={query.data}
      refresh={() => void query.refetch()}
      refreshing={query.isFetching}
    />
  );
}
