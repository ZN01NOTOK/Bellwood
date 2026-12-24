import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import type { FeishuBindCodeResponse, FeishuChatView, FeishuConnectionState, FeishuRegistrationView } from "../../shared/feishu.ts";
import type { DeviceId } from "../../shared/index.ts";
import { formatCountdown } from "../browser-sessions.ts";
import { useFeishuChannels, type ChannelsActions, type FeishuBot, type FeishuChannelsView, type FeishuNode, type HubOrderRow } from "../channels-model.ts";
import { ApiError } from "../client.ts";
import { LOCAL_DEVICE, type DeviceKey } from "../devices.ts";
import { CHANNELS_GROUPS_AUTO_COLLAPSE_COUNT, SECOND_TICK_MS } from "../limits.ts";
import { cn } from "../lib/utils.ts";
import type { SettingsComputer } from "../settings-device-target.ts";
import { promotePriority, useAccount } from "../settings-model.ts";
import { useMobileShell } from "../shell-layout.ts";
import { Button } from "../ui/button.tsx";
import { ChevronDown, FeishuLogo } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { Switch } from "../ui/switch.tsx";
import { useNow } from "../useNow.ts";
import { PlatformIcon } from "./DeviceBadges.tsx";
import { CredentialsForm, ProjectPolicy } from "./FeishuForms.tsx";
import { QrImage as QrCode } from "./QrCode.tsx";
import { SearchField } from "./SearchField.tsx";
import { INFO_ROW, InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

const CHANNEL = "Lark / Feishu";
const STATE_DOT: Record<FeishuConnectionState, string> = {
  unconfigured: "bg-disabled-foreground",
  registering: "bg-caution",
  connecting: "bg-caution",
  awaiting_owner: "bg-caution",
  connected: "bg-success",
  needs_permission: "bg-caution",
  auth_failed: "bg-danger",
  disabled: "bg-disabled-foreground",
};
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
const REQUEST_FAILED = "The request failed. Check your connection and try again.";

type Account = ReturnType<typeof useAccount>;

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

function failureText(error: unknown): string {
  if (error instanceof ApiError && error.code === "unavailable") return "Feishu is unavailable on this computer.";
  if (error instanceof ApiError && error.code === "device_offline") return "This computer is offline.";
  return REQUEST_FAILED;
}

function Dot({ className }: { className: string }) {
  return <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", className)} />;
}

function Pill({ tone = "default", children }: { tone?: "default" | "positive"; children: ReactNode }) {
  return (
    <span data-tone={tone === "positive" ? "positive" : undefined} className="tool-badge type-pill shrink-0 px-2 py-0.5">
      {children}
    </span>
  );
}

function nodeStatus(node: FeishuNode): { dot: string; label: string } {
  switch (node.phase) {
    case "loading": return { dot: "bg-disabled-foreground", label: "Loading…" };
    case "offline": return { dot: "bg-disabled-foreground", label: "Offline" };
    case "needs_update": return { dot: "bg-caution", label: "Needs update" };
    case "unavailable": return { dot: "bg-disabled-foreground", label: "Unavailable" };
    case "error": return { dot: "bg-danger", label: "Couldn't load" };
    case "ready": break;
  }
  const state = node.status!.state;
  if (node.sync === "unconfigured") return { dot: "bg-caution", label: "Not synced" };
  if (node.sync === "out_of_sync" && state !== "auth_failed") return { dot: "bg-caution", label: "Out of sync" };
  return { dot: STATE_DOT[state], label: LABELS[state] };
}

function NodeStatus({ node }: { node: FeishuNode }) {
  const { dot, label } = nodeStatus(node);
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      <Dot className={dot} />
      {label}
    </span>
  );
}

const retryable = (node: FeishuNode) => node.phase === "error" || node.phase === "needs_update";

function BotGroup({ view, bot, actions, fetching }: { view: FeishuChannelsView; bot: FeishuBot; actions: ChannelsActions; fetching: boolean }) {
  const { status, hostKey } = bot;
  const showName = useMobileShell() || status.botName?.trim();
  const botName = status.botName ?? CHANNEL;
  const [manual, setManual] = useState(false);
  // A code only works on the hub that issued it, so it is shown only while that computer still holds the hub.
  const [issued, setIssued] = useState<{ hostKey: DeviceKey; code: FeishuBindCodeResponse } | null>(null);
  const bindRequest = useRef(0);
  const mountedRef = useRef(true);
  const hostKeyRef = useRef(hostKey);
  hostKeyRef.current = hostKey;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      bindRequest.current += 1;
    };
  }, []);
  useEffect(() => {
    bindRequest.current += 1;
  }, [hostKey]);
  const binding = issued !== null && issued.hostKey === hostKey ? issued.code : null;
  const issueBindCode = (host: DeviceKey) => {
    const request = ++bindRequest.current;
    void actions.issueBindCode(host).then((code) => {
      if (mountedRef.current && code !== null && hostKeyRef.current === host && request === bindRequest.current) {
        setIssued({ hostKey: host, code });
      }
    });
  };
  const [confirm, setConfirm] = useState(false);
  const [dissolve, setDissolve] = useState(false);
  const busy = actions.busy !== null;
  const error = actions.errors.bot;
  return (
    <SettingsGroup title={CHANNEL}>
      <div className={cn(INFO_ROW, "flex-wrap justify-between gap-x-4")}>
        <div className="info-lead flex min-w-40 flex-1 items-center">
          <FeishuLogo className="size-8 shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col">
            {showName && <span title={botName} className="info-label truncate text-foreground">{botName}</span>}
            <span className="info-detail flex min-w-0 flex-wrap items-center gap-x-3 text-muted-foreground">
              <span className="inline-flex items-center gap-2 whitespace-nowrap">
                <Dot className={STATE_DOT[status.state]} />
                {LABELS[status.state]}
              </span>
              {status.ownerOpenId && <span className="truncate" title={status.ownerName ?? status.ownerOpenId}>Owner {status.ownerName ?? status.ownerOpenId}</span>}
            </span>
          </div>
        </div>
        <span className="info-actions shrink-0">
          {confirm ? (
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
              <InfoAction danger disabled={busy} onClick={() => void actions.disconnect(dissolve).then((ok) => { if (mountedRef.current && ok) setConfirm(false); })}>
                Confirm disconnect
              </InfoAction>
            </>
          ) : (
            <>
              <InfoAction disabled={busy || fetching} onClick={actions.refresh}>
                Refresh
              </InfoAction>
              {status.appId && (
                <InfoAction danger disabled={busy} onClick={() => setConfirm(true)}>
                  Disconnect…
                </InfoAction>
              )}
            </>
          )}
        </span>
      </div>
      {confirm && (
        <SettingsRow label="Also dissolve project groups" detail={view.hasOfflineComputers ? "Offline computers disconnect when they reconnect" : undefined}>
          {(id) => <Switch variant="settings" id={id} disabled={busy} checked={dissolve} onCheckedChange={setDissolve} />}
        </SettingsRow>
      )}
      {status.lastError && status.state !== "connected" && (
        <RowError>
          {status.state === "auth_failed"
            ? "Check your app credentials and reconnect."
            : "Feishu reported a connection error. Check the daemon log for details."}
        </RowError>
      )}
      {bot.missing.length > 0 && <RowError>Grant the missing permissions and resync: {bot.missing.join(", ")}</RowError>}
      {error !== undefined && <RowError>{failureText(error)}</RowError>}
      {(bot.canSetUp || status.registration) && (
        <SettingsRow label="QR registration">
          {(id) =>
            status.registration ? (
              <InfoAction id={id} disabled={busy} onClick={actions.cancelRegistration}>
                Cancel registration
              </InfoAction>
            ) : (
              <InfoAction id={id} disabled={busy} onClick={actions.startRegistration}>
                Show QR code
              </InfoAction>
            )
          }
        </SettingsRow>
      )}
      {status.registration && <CodeDisplay code={status.registration} />}
      {bot.canSetUp && (
        <SettingsRow label="App credentials">
          {(id) => (
            <InfoAction id={id} disabled={busy} aria-expanded={manual} onClick={() => setManual(!manual)}>
              {manual ? "Hide form" : "Enter manually"}
            </InfoAction>
          )}
        </SettingsRow>
      )}
      {bot.canSetUp && manual && <CredentialsForm busy={busy} connect={actions.connect} />}
      {status.state === "awaiting_owner" && (
        <>
          <SettingsRow label="Owner binding">
            {(id) =>
              hostKey === null ? (
                <InfoAction id={id} disabled>
                  Waiting for hub…
                </InfoAction>
              ) : (
                <InfoAction id={id} disabled={busy} onClick={() => issueBindCode(hostKey)}>
                  {binding ? "New binding code" : "Show binding code"}
                </InfoAction>
              )
            }
          </SettingsRow>
          {binding && <CodeDisplay code={binding} />}
        </>
      )}
    </SettingsGroup>
  );
}

// Mirrors daemon FeishuService.eligibleForLease(): only ready, synced, enabled, non-auth-failed nodes can take the lease.
const LEASE_ELIGIBLE_STATES: ReadonlySet<FeishuConnectionState> = new Set([
  "connecting",
  "awaiting_owner",
  "needs_permission",
  "connected",
]);

function canHost(row: HubOrderRow, feishuConfigured: boolean): boolean {
  const node = row.node;
  if (node === null || node.phase !== "ready") return false;
  if (!feishuConfigured) return true;
  if (node.status === null || node.sync === "unconfigured") return false;
  return LEASE_ELIGIBLE_STATES.has(node.status.state);
}

function HubRow({
  row,
  priority,
  anyHost,
  feishuConfigured,
  account,
  actions,
}: {
  row: HubOrderRow;
  priority: readonly DeviceId[];
  anyHost: boolean;
  feishuConfigured: boolean;
  account: Account;
  actions: ChannelsActions;
}) {
  const moving = account.busy?.startsWith("priority") ?? false;
  const promoting = account.busy === `priority:${row.id}`;
  const node = row.node;
  const eligible = row.rank !== null && canHost(row, feishuConfigured);
  const canKeepAsHost = row.isHub && eligible && row.rank !== null && row.rank > 1;
  return (
    <SettingsRow
      label={row.name}
      icon={<PlatformIcon platform={row.platform} size="inherit" />}
      badge={row.self ? <Pill>This computer</Pill> : undefined}
      detail={node === null ? <span className="inline-flex items-center gap-2"><Dot className="bg-disabled-foreground" />Offline</span> : <NodeStatus node={node} />}
    >
      {() => (
        <span className="info-actions shrink-0">
          {node !== null && retryable(node) && <InfoAction onClick={() => actions.retryNode(node.key)}>Retry</InfoAction>}
          {row.isHub ? (
            <>
              <Pill tone="positive">Host</Pill>
              {canKeepAsHost && (
                <InfoAction
                  aria-label={`Keep ${row.name} as host`}
                  disabled={moving}
                  onClick={() => void account.setPriority(promotePriority(priority, row.id), row.id)}
                >
                  {promoting && <BusyIcon className="size-4" aria-hidden="true" />}
                  Keep as host
                </InfoAction>
              )}
            </>
          ) : eligible && row.rank === 1 ? (
            <span className="settings-meta">{anyHost ? "Switching…" : "Preferred host"}</span>
          ) : eligible ? (
            <InfoAction
              aria-label={`Set ${row.name} as host`}
              disabled={moving}
              onClick={() => void account.setPriority(promotePriority(priority, row.id), row.id)}
            >
              {promoting && <BusyIcon className="size-4" aria-hidden="true" />}
              Set as host
            </InfoAction>
          ) : null}
        </span>
      )}
    </SettingsRow>
  );
}

function HubGroup({
  rows,
  priority,
  feishuConfigured,
  account,
  actions,
}: {
  rows: readonly HubOrderRow[];
  priority: readonly DeviceId[];
  feishuConfigured: boolean;
  account: Account;
  actions: ChannelsActions;
}) {
  const error = account.error ?? account.loadError;
  const anyHost = rows.some((row) => row.isHub);
  return (
    <SettingsGroup title="Computers">
      {rows.length === 0 ? (
        <p className="py-2 text-minor text-muted-foreground">No computer can host the Feishu bot</p>
      ) : (
        rows.map((row) => <HubRow key={row.id} row={row} priority={priority} anyHost={anyHost} feishuConfigured={feishuConfigured} account={account} actions={actions} />)
      )}
      {error && <RowError error={error} />}
    </SettingsGroup>
  );
}

function ComputerHead({ node, actions }: { node: FeishuNode; actions: ChannelsActions }) {
  const busy = actions.busy !== null;
  return (
    <div className={cn(INFO_ROW, "channel-computer justify-between gap-x-4")}>
      <h3 className="info-lead flex min-w-0 flex-1 items-center gap-2">
        <span className="info-icon flex shrink-0 [&_svg]:size-4">
          <PlatformIcon platform={node.platform} size="inherit" />
        </span>
        <span title={node.name} className="settings-name min-w-0 truncate">{node.name}</span>
        {node.self && <Pill>This computer</Pill>}
      </h3>
      <span className="info-actions shrink-0">
        {node.phase === "ready" ? (
          <InfoAction aria-label={`Resync ${node.name}`} disabled={busy} onClick={() => actions.resync([node.key])}>
            Resync
          </InfoAction>
        ) : (
          <span className="settings-meta"><NodeStatus node={node} /></span>
        )}
      </span>
    </div>
  );
}

function NodeGroups({ node, groups, multi, actions }: { node: FeishuNode; groups: readonly FeishuChatView[]; multi: boolean; actions: ChannelsActions }) {
  const busy = actions.busy !== null;
  const error = actions.errors[`node:${node.key}`];
  return (
    <>
      {multi && <ComputerHead node={node} actions={actions} />}
      {error !== undefined && <RowError>{failureText(error)}</RowError>}
      {node.phase === "ready" && groups.length === 0 && (
        <p className="py-3 text-minor text-muted-foreground">{multi ? "No project groups" : "No project groups yet."}</p>
      )}
      {groups.map((chat) => (
        <ProjectPolicy key={chat.chatId} chat={chat} busy={busy} save={(policy) => actions.setPolicy(node.key, policy)} />
      ))}
    </>
  );
}

function ProjectGroups({ view, actions }: { view: FeishuChannelsView; actions: ChannelsActions }) {
  const mobile = useMobileShell();
  const ready = view.nodes.filter((n) => n.phase === "ready").map((n) => n.key);
  const nodes = view.multiDevice ? view.nodes : [view.local];
  const totalGroups = nodes.reduce((sum, node) => sum + node.groups.length, 0);
  const [query, setQuery] = useState("");
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const needle = query.trim().toLowerCase();
  const searching = needle !== "";
  const open = searching ? true : (manualOpen ?? totalGroups <= CHANNELS_GROUPS_AUTO_COLLAPSE_COUNT);
  const visibleNodes = searching
    ? nodes.flatMap((node) => {
        const groups = node.groups.filter((chat) => chat.name.toLowerCase().includes(needle));
        return groups.length > 0 ? [{ node, groups }] : [];
      })
    : nodes.map((node) => ({ node, groups: node.groups }));
  const matchedCount = visibleNodes.reduce((sum, entry) => sum + entry.groups.length, 0);
  const showCard = open || totalGroups === 0;
  const renderedNodeKeys = new Set(showCard && !(searching && matchedCount === 0) ? visibleNodes.map(({ node }) => node.key) : []);
  const hiddenErrors = nodes.flatMap((node) => {
    if (renderedNodeKeys.has(node.key)) return [];
    const error = actions.errors[`node:${node.key}`];
    return error === undefined ? [] : [{ node, error }];
  });
  const showBody = showCard || hiddenErrors.length > 0;

  return (
    <SettingsGroup
      title="Project groups"
      badge={
        totalGroups > 0 ? (
          <span className="font-normal text-muted-foreground tabular-nums">
            {searching ? `${matchedCount} of ${totalGroups}` : totalGroups}
          </span>
        ) : undefined
      }
      bare
      action={
        <InfoAction disabled={actions.busy !== null || ready.length === 0} onClick={() => actions.resync(view.multiDevice ? ready : [LOCAL_DEVICE])}>
          {view.multiDevice ? "Resync all" : "Resync groups"}
        </InfoAction>
      }
    >
      {totalGroups > 0 && (
        <div className={cn("flex items-center gap-3", showBody && "mb-3")}>
          <SearchField label="Search project groups" value={query} onChange={setQuery} />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="info-toolbar-action shrink-0"
            aria-expanded={open}
            onClick={() => {
              if (searching) {
                setQuery("");
                setManualOpen(false);
              } else {
                setManualOpen(!open);
              }
            }}
          >
            <ChevronDown
              className={cn("size-4 shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-180")}
              aria-hidden="true"
            />
            {open ? "Hide" : mobile ? `Show ${totalGroups}` : "Show"}
          </Button>
        </div>
      )}
      {showBody && (
        <div className="info-card">
          {hiddenErrors.map(({ node, error }) => (
            <RowError key={node.key}>{view.multiDevice ? `${node.name}: ${failureText(error)}` : failureText(error)}</RowError>
          ))}
          {showCard &&
            (searching && matchedCount === 0 ? (
              <div className={cn(INFO_ROW, "justify-between gap-x-4")}>
                <p role="status" className="text-minor text-muted-foreground">
                  No project groups match “{query.trim()}”.
                </p>
                <InfoAction onClick={() => setQuery("")}>Show all</InfoAction>
              </div>
            ) : (
              visibleNodes.map(({ node, groups }) => (
                <NodeGroups key={node.key} node={node} groups={groups} multi={view.multiDevice} actions={actions} />
              ))
            ))}
        </div>
      )}
    </SettingsGroup>
  );
}

function LoadingGroup({ node, fetching, onRetry }: { node: FeishuNode; fetching: boolean; onRetry: () => void }) {
  const failed = node.phase !== "loading";
  return (
    <SettingsGroup
      title={CHANNEL}
      action={
        failed && (
          <InfoAction disabled={fetching} onClick={onRetry}>
            Retry
          </InfoAction>
        )
      }
    >
      {failed ? (
        <RowError>{node.phase === "unavailable" ? "Feishu is unavailable on this computer." : "Could not load Feishu settings."}</RowError>
      ) : (
        <p role="status" className="py-4 text-minor text-muted-foreground">
          Loading…
        </p>
      )}
    </SettingsGroup>
  );
}

export function ChannelsSettings({ devices = null }: { devices?: readonly SettingsComputer[] | null }) {
  const account = useAccount({ enabled: devices !== null && devices.length > 1 });
  const { view, fetching, actions } = useFeishuChannels(devices, account.status);
  const { bot } = view;
  if (bot === null) return <LoadingGroup node={view.local} fetching={fetching} onRetry={() => actions.retryNode(LOCAL_DEVICE)} />;
  return (
    <>
      <BotGroup key={bot.status.appId ?? "setup"} view={view} bot={bot} actions={actions} fetching={fetching} />
      {view.hubOrder !== null && (
        <HubGroup
          rows={view.hubOrder}
          priority={view.priority}
          feishuConfigured={bot.status.appId !== null}
          account={account}
          actions={actions}
        />
      )}
      {bot.canManageGroups && <ProjectGroups view={view} actions={actions} />}
    </>
  );
}
