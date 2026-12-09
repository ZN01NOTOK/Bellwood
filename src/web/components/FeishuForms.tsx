import { useId, useState } from "react";
import {
  FEISHU_BRANDS,
  FEISHU_TRIGGER_MODES,
  feishuGuestTierOrder,
  feishuGuestTierPolicy,
  parseFeishuAppId,
  type FeishuChatPolicyRequest,
  type FeishuChatView,
  type FeishuCredentialsRequest,
  type FeishuGuestTier,
} from "../../shared/feishu.ts";
import { useFleetLookOf } from "../device-scope.tsx";
import type { DeviceKey } from "../devices.ts";
import { Avatar } from "./Avatar.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { cn } from "../lib/utils.ts";
import { INFO_ROW, InfoAction, RowError, SettingsRow } from "./SettingsList.tsx";

function ChoiceRow<T extends string>({
  label,
  value,
  options,
  labels,
  disabled,
  change,
}: {
  label: string;
  value: T;
  options: readonly T[];
  labels: Record<T, string>;
  disabled: boolean;
  change: (value: T) => void;
}) {
  return (
    <SettingsRow label={label}>
      {(id) => (
        <Select value={value} disabled={disabled} onValueChange={(next) => change(next as T)}>
          <SelectTrigger id={id} variant="plain">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end">
            {options.map((option) => (
              <SelectItem key={option} value={option}>
                {labels[option]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </SettingsRow>
  );
}

export function CredentialsForm({ busy, connect }: { busy: boolean; connect: (input: FeishuCredentialsRequest) => void }) {
  const [brand, setBrand] = useState<FeishuCredentialsRequest["brand"]>("feishu");
  const [appId, setAppId] = useState("");
  const [secret, setSecret] = useState("");
  const validId = parseFeishuAppId(appId.trim()) !== null;
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (validId && secret.trim() && !busy) connect({ brand, appId: appId.trim(), appSecret: secret.trim() });
      }}
    >
      <ChoiceRow
        label="Platform"
        value={brand}
        options={FEISHU_BRANDS}
        labels={{ feishu: "Feishu", lark: "Lark" }}
        disabled={busy}
        change={setBrand}
      />
      <SettingsRow label="App ID">
        {(id) => (
          <Input
            id={id}
            className="h-7.5 w-48 text-minor sm:w-60"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="off"
            placeholder="cli_…"
            maxLength={64}
            value={appId}
            aria-invalid={Boolean(appId.trim()) && !validId}
            disabled={busy}
            onChange={(event) => setAppId(event.target.value)}
          />
        )}
      </SettingsRow>
      {appId.trim() && !validId && <RowError>Enter an app ID starting with cli_ followed by letters or digits.</RowError>}
      <SettingsRow label="App secret">
        {(id) => (
          <Input
            id={id}
            className="h-7.5 w-48 text-minor sm:w-60"
            type="password"
            autoComplete="off"
            maxLength={256}
            value={secret}
            disabled={busy}
            onChange={(event) => setSecret(event.target.value)}
          />
        )}
      </SettingsRow>
      <div className="flex justify-end py-2">
        <Button type="submit" size="sm" disabled={busy || !validId || !secret.trim()}>
          Connect
        </Button>
      </div>
    </form>
  );
}

const TIER_LABELS = { observer: "Observer", chat_only: "Chat only", collaborator: "Collaborator" };

function PolicySelect<T extends string>({
  label,
  value,
  options,
  labels,
  disabled,
  change,
}: {
  label: string;
  value: T;
  options: readonly T[];
  labels: Record<T, string>;
  disabled: boolean;
  change: (value: T) => void;
}) {
  const id = useId();
  return (
    <span className="inline-flex items-center gap-2">
      <label htmlFor={id} className="settings-meta whitespace-nowrap">
        {label}
      </label>
      <Select value={value} disabled={disabled} onValueChange={(next) => change(next as T)}>
        <SelectTrigger id={id} variant="plain">
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end">
          {options.map((option) => (
            <SelectItem key={option} value={option}>
              {labels[option]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </span>
  );
}

export function ProjectPolicy({
  deviceKey,
  chat,
  busy,
  save,
}: {
  deviceKey: DeviceKey;
  chat: FeishuChatView;
  busy: boolean;
  save: (policy: FeishuChatPolicyRequest) => void;
}) {
  const lookOf = useFleetLookOf();
  const [pending, setPending] = useState<FeishuGuestTier | null>(null);
  if (chat.target.kind !== "pm" || chat.archived) return null;
  const { pmId } = chat.target;
  return (
    <section aria-label={chat.name}>
      <div className={cn(INFO_ROW, "flex-wrap justify-between gap-x-6")}>
        <div className="info-lead flex min-w-40 flex-1 items-center">
          <Avatar look={lookOf(deviceKey, pmId)} size={32} />
          <div className="flex min-w-0 flex-1 flex-col">
            <span title={chat.name} className="info-label truncate text-foreground">
              {chat.name}
            </span>
            <span className="info-detail text-muted-foreground tabular-nums">{chat.guestCount === 1 ? "1 guest" : `${chat.guestCount} guests`}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-x-6 gap-y-2 pl-11">
          <PolicySelect
            label="Respond to"
            value={chat.triggerMode}
            options={FEISHU_TRIGGER_MODES}
            labels={{ auto: "Automatic", mention_only: "Mentions only" }}
            disabled={busy}
            change={(triggerMode) => save({ pmId, triggerMode })}
          />
          <PolicySelect
            label="Guest access"
            value={pending ?? chat.guestTier}
            options={feishuGuestTierOrder()}
            labels={TIER_LABELS}
            disabled={busy}
            change={(guestTier) => {
              if (guestTier !== chat.guestTier && feishuGuestTierPolicy(guestTier).wakesUnsandboxedPm) setPending(guestTier);
              else {
                setPending(null);
                if (guestTier !== chat.guestTier) save({ pmId, guestTier });
              }
            }}
          />
        </div>
      </div>
      {pending && (
        <div className="flex flex-wrap items-center justify-end gap-x-6 gap-y-2 pb-3 text-minor">
          <p className="min-w-60 flex-1">
            Guests can start project manager sessions with your computer’s permissions.
            {pending === "collaborator" && " They can also send files, answer decisions, and stop sessions."}
          </p>
          <span className="info-actions shrink-0">
            <InfoAction onClick={() => setPending(null)}>Cancel</InfoAction>
            <InfoAction
              disabled={busy}
              onClick={() => {
                save({ pmId, guestTier: pending });
                setPending(null);
              }}
            >
              Allow {TIER_LABELS[pending].toLowerCase()}
            </InfoAction>
          </span>
        </div>
      )}
    </section>
  );
}
