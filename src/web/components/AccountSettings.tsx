import { ArrowDown, ArrowUp, ExternalLink, Loader2 } from "../ui/icons.ts";
import { useId, useState } from "react";
import type { DeviceId, MeshApprovalView, MeshDeviceView, RelayConnectionState } from "../../shared/index.ts";
import { platformLabel } from "../devices.ts";
import { cn } from "../lib/utils.ts";
import { movePriority, useAccount } from "../settings-model.ts";
import type { RelayDraftApi } from "../settings-drafts.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { PlatformIcon } from "./DeviceBadges.tsx";
import { InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

const RELAY_TEXT: Readonly<Record<RelayConnectionState, string>> = {
  connecting: "Connecting to relay…",
  connected: "Connected",
  unreachable: "Relay unreachable",
};

type Account = ReturnType<typeof useAccount>;

const RELAY_DOT: Readonly<Record<RelayConnectionState, string>> = {
  connecting: "bg-caution",
  connected: "bg-success",
  unreachable: "bg-disabled-foreground",
};

function RelayStatus({ relay, waiting = false }: { relay: RelayConnectionState; waiting?: boolean }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3">
      {waiting && <span>Waiting for approval</span>}
      <span className="inline-flex items-center gap-2">
        <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", RELAY_DOT[relay])} />
        {RELAY_TEXT[relay]}
      </span>
    </span>
  );
}

function SasCode({ code }: { code: string }) {
  return (
    <span data-testid="sas-code" className="mr-2 type-pairing-code tracking-widest">
      {code.slice(0, 3)} {code.slice(3)}
    </span>
  );
}

function ApprovalRow({ account, approval, joining }: { account: Account; approval: MeshApprovalView; joining: boolean }) {
  const { device, requestId, sas } = approval;
  const busy = account.busy?.endsWith(`:${requestId}`) ?? false;
  return (
    <SettingsRow
      label={joining ? `Approve on ${device.name}` : device.name}
      icon={<PlatformIcon platform={device.platform} size="inherit" />}
      detail={sas === null ? (joining ? "Waiting for verification" : `${platformLabel(device.platform)} wants to join`) : platformLabel(device.platform)}
    >
      {() =>
        sas === null ? (
          joining ? null : (
            <InfoAction disabled={busy} onClick={() => void account.beginApproval(requestId)}>
              {busy && <Loader2 className="size-3.5" aria-hidden="true" />}
              Verify
            </InfoAction>
          )
        ) : (
          <span className="info-actions justify-end pointer-coarse:gap-y-3.5">
            <SasCode code={sas} />
            <InfoAction disabled={busy} onClick={() => void account.answerApproval(requestId, false)}>
              Doesn't match
            </InfoAction>
            <Button size="sm" disabled={busy} onClick={() => void account.answerApproval(requestId, true)}>
              Match
            </Button>
          </span>
        )
      }
    </SettingsRow>
  );
}

function SignInRow({ account, lastError, draft }: { account: Account; lastError: string | null; draft?: RelayDraftApi }) {
  const [localUrl, setLocalUrl] = useState("");
  const [localCustom, setLocalCustom] = useState(false);
  const custom = draft ? draft.open : localCustom;
  const setCustom = draft ? draft.setOpen : setLocalCustom;
  const relayUrl = draft ? draft.url : localUrl;
  const setRelayUrl = draft ? draft.setUrl : setLocalUrl;
  const relayInputId = useId();
  const signInError = account.error ?? lastError;

  const submitSignIn = () => {
    if (account.busy !== null) return;
    void account.signIn(custom && relayUrl.trim() !== "" ? relayUrl.trim() : undefined).then((ok) => {
      if (ok) draft?.reset();
    });
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submitSignIn();
      }}
    >
      <SettingsRow label="GitHub" error={!custom ? signInError : null}>
        {() => (
          <span className="info-actions justify-end py-0.5 pointer-coarse:gap-y-2.5">
            <InfoAction aria-expanded={custom} onClick={() => setCustom(!custom)}>
              {custom ? "Default relay" : "Relay…"}
            </InfoAction>
            {!custom && (
              <Button type="submit" size="sm" className="h-7" disabled={account.busy !== null}>
                {account.busy === "login" && <Loader2 aria-hidden="true" />}
                Sign in with GitHub
              </Button>
            )}
          </span>
        )}
      </SettingsRow>
      {custom && (
        <div className="grid grid-cols-1 gap-3 pt-2 pb-1">
          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <label htmlFor={relayInputId} className="shrink-0 text-minor text-foreground">
              Relay URL
            </label>
            <Input
              id={relayInputId}
              type="url"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={relayUrl}
              placeholder="https://relay.example.com"
              className="h-7.5 w-full text-minor sm:w-64"
              onChange={(e) => setRelayUrl(e.target.value)}
            />
          </div>
          {signInError && <RowError error={signInError} />}
          <div className="flex justify-end">
            <Button
              type="submit"
              size="sm"
              className="h-7 max-sm:h-11 max-sm:w-full"
              disabled={account.busy !== null}
            >
              {account.busy === "login" && <Loader2 aria-hidden="true" />}
              Sign in with GitHub
            </Button>
          </div>
        </div>
      )}
    </form>
  );
}

function PriorityGroup({
  account,
  priority,
  devices,
  holder,
}: {
  account: Account;
  priority: readonly DeviceId[];
  devices: ReadonlyMap<DeviceId, MeshDeviceView>;
  holder: DeviceId | null;
}) {
  const busy = account.busy === "priority";
  return (
    <SettingsGroup title="Hub order" className="order-last">
      {priority.length === 0 ? (
        <p className="py-1.5 text-minor text-muted-foreground">No computer can host the Feishu bot</p>
      ) : (
        priority.map((id, index) => {
          const device = devices.get(id);
          const name = device?.name ?? id.slice(0, 8);
          const detail = id === holder ? "Hosting the Feishu bot now" : device?.online === false ? "Offline" : undefined;
          return (
            <SettingsRow key={id} label={name} icon={<span className="settings-rank">{index + 1}</span>} detail={detail}>
              {() => (
                <span className="flex items-center gap-2 pointer-coarse:gap-3.5">
                  <Button variant="outline" size="icon" aria-label={`Move ${name} up`} disabled={busy || index === 0} onClick={() => void account.setPriority(movePriority(priority, id, -1))}>
                    <ArrowUp aria-hidden="true" />
                  </Button>
                  <Button
                    variant="outline"
                    size="icon"
                    aria-label={`Move ${name} down`}
                    disabled={busy || index === priority.length - 1}
                    onClick={() => void account.setPriority(movePriority(priority, id, 1))}
                  >
                    <ArrowDown aria-hidden="true" />
                  </Button>
                </span>
              )}
            </SettingsRow>
          );
        })
      )}
    </SettingsGroup>
  );
}

export function AccountSettings({ draft }: { draft?: RelayDraftApi }) {
  const account = useAccount();
  const { status } = account;
  if (status === null) {
    return account.loadError === null ? null : (
      <SettingsGroup title="Account">
        <RowError error={account.loadError} />
      </SettingsGroup>
    );
  }
  if (status.state === "signed_out") {
    return (
      <SettingsGroup title="Account">
        <SignInRow account={account} lastError={status.lastError} draft={draft} />
      </SettingsGroup>
    );
  }
  if (status.state === "signing_in") {
    return (
      <SettingsGroup title="Account">
        <SettingsRow
          label={`Enter ${status.userCode} on GitHub`}
          detail={
            <a className="info-action touch-target" href={status.verificationUri} target="_blank" rel="noreferrer">
              {status.verificationUri}
              <ExternalLink className="size-3" aria-hidden="true" />
            </a>
          }
          error={account.error}
        >
          {() => (
            <InfoAction disabled={account.busy !== null} onClick={() => void account.cancelSignIn()}>
              Cancel
            </InfoAction>
          )}
        </SettingsRow>
      </SettingsGroup>
    );
  }
  if (status.state === "awaiting_approval") {
    return (
      <SettingsGroup title="Account">
        <SettingsRow label={status.login.login} detail={<RelayStatus relay={status.relay} waiting />} error={account.error}>
          {() => (
            <InfoAction disabled={account.busy !== null} onClick={() => void account.signOut()}>
              Sign out
            </InfoAction>
          )}
        </SettingsRow>
        {status.approval !== null && <ApprovalRow account={account} approval={status.approval} joining />}
      </SettingsGroup>
    );
  }
  const devicesById = new Map(status.devices.map((d) => [d.id, d]));
  return (
    <>
      <SettingsGroup title="Account">
        <SettingsRow label={status.login.login} detail={<RelayStatus relay={status.relay} />} error={account.error}>
          {() => (
            <InfoAction disabled={account.busy !== null} onClick={() => void account.signOut()}>
              {account.busy === "logout" && <Loader2 className="size-3.5" aria-hidden="true" />}
              Sign out
            </InfoAction>
          )}
        </SettingsRow>
      </SettingsGroup>
      {status.approvals.length > 0 && (
        <SettingsGroup title="Waiting to join" badge={<span className="settings-count">{status.approvals.length}</span>} className="order-first">
          {status.approvals.map((approval) => (
            <ApprovalRow key={approval.requestId} account={account} approval={approval} joining={false} />
          ))}
        </SettingsGroup>
      )}
      <PriorityGroup account={account} priority={status.centerPriority} devices={devicesById} holder={status.feishuHolder} />
    </>
  );
}
