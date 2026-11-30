import { useState } from "react";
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
import { LOCAL_DEVICE } from "../devices.ts";
import { Avatar } from "./Avatar.tsx";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.tsx";
import { InfoAction, RowError, SettingsGroup, SettingsRow } from "./SettingsList.tsx";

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

export function ProjectPolicy({
  chat,
  busy,
  save,
}: {
  chat: FeishuChatView;
  busy: boolean;
  save: (policy: FeishuChatPolicyRequest) => void;
}) {
  const lookOf = useFleetLookOf();
  const [pending, setPending] = useState<FeishuGuestTier | null>(null);
  if (chat.target.kind !== "pm" || chat.archived) return null;
  const { pmId } = chat.target;
  return (
    <SettingsGroup title={chat.name} titleIcon={<Avatar look={lookOf(LOCAL_DEVICE, pmId)} size={22} />}>
      <ChoiceRow
        label="Respond to"
        value={chat.triggerMode}
        options={FEISHU_TRIGGER_MODES}
        labels={{ auto: "Automatic", mention_only: "Mentions only" }}
        disabled={busy}
        change={(triggerMode) => save({ pmId, triggerMode })}
      />
      <ChoiceRow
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
      {pending && (
        <div className="grid gap-1 py-2 text-minor">
          <p>
            Guests can start project manager sessions with your computer’s permissions.
            {pending === "collaborator" && " They can also send files, answer decisions, and stop sessions."}
          </p>
          <div className="flex justify-end gap-4">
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
          </div>
        </div>
      )}
    </SettingsGroup>
  );
}
