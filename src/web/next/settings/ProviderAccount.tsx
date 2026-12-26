import { useState } from "react";
import { isSelectable } from "../../../shared/index.ts";
import type { ProviderStatusItem } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { splitAccountSummaryParts, webErrorText } from "../../format.ts";
import { extractProviderAuthTargets } from "../../provider-auth-flow.ts";
import { isProviderAuthenticated } from "../../provider-sign-in.ts";
import type { ProvidersSettingModel } from "../../settings-model.ts";
import { TargetButton } from "../../ui/button.tsx";
import { GroupTitle } from "../../ui/row.tsx";
import { Strip } from "../../ui/strip.tsx";
import { ProviderJob } from "./ProviderJob.tsx";

export function ProviderAccount({ item, model, off, onSwitch, onDone }: {
  item: ProviderStatusItem;
  model: ProvidersSettingModel;
  off: boolean;
  onSwitch: () => void;
  onDone: () => void;
}) {
  const [asked, ask] = useState<string | null>(null);
  const [error, setError] = useState("");
  const targets = extractProviderAuthTargets(item.authMethods);
  const running = item.job?.phase === "running";
  const busy = !!model.busyKey || running;
  const reopening = model.busyKey === `auth-start:${item.vendor}` || model.busyKey === `auth-submit:${item.vendor}` || model.busyKey === `auth-cancel:${item.vendor}`;
  const account = item.accountSummary ? splitAccountSummaryParts(item.accountSummary).join(" ") : null;
  const leaving = model.busyKey === `auth-logout:${item.vendor}`;
  const logout = async (targetId?: string) => {
    if (off || busy) return;
    setError("");
    try {
      const updated = await model.logout(item.vendor, targetId ? { targetId } : {});
      if (!targetId && updated?.installed && updated.canSignOut) {
        setError(`${item.label} is still signed in. Check CLI credentials or environment variables.`);
      } else if (!targetId || (updated && !isSelectable(updated.availability) && !updated.canSignOut)) onDone();
    } catch (err) {
      setError(webErrorText(err).text);
    } finally {
      ask(null);
    }
  };
  const question = (name: string, targetId?: string) => !off && asked === (targetId ?? "") ? {
    id: JSON.stringify([item.vendor, targetId, item.accountSummary]),
    text: targetId ? `Remove ${name}?` : `Sign out of ${name}?`, verb: targetId ? "Remove" : "Sign out",
    onConfirm: () => void logout(targetId), onCancel: () => ask(null), busy: leaving, off: busy,
  } : null;
  return (
    <>
      {error && <Strip place="settings" id={error} onDismiss={() => setError("")}>{error}</Strip>}
      <div>
        <TargetSettingsRow label="Account" value={account ?? (isProviderAuthenticated(item) ? "Signed in" : "Signed out")} />
        {(item.version || item.canUpdate || item.job?.kind === "update") && <ProviderJob named={false} item={item} model={model} off={off} />}
        {!targets && item.authMethods.length > 0 && <TargetSettingsRow label="Switch account" off={off || running || (!!model.busyKey && !reopening)} onOpen={onSwitch} />}
        {item.canSignOut && <TargetSettingsRow label="Sign out" acts busy={leaving && !asked} off={off || busy} onOpen={() => ask("")} question={question(item.label)} />}
      </div>
      {targets && <div>
        <GroupTitle name="Model providers" action={<TargetButton off={off || busy} onClick={onSwitch}>Add</TargetButton>} />
        {targets.filter(t => t.configured).map(t => <TargetSettingsRow key={t.id} label={t.label} question={question(t.label, t.id)}
          control={<TargetButton off={off || busy} aria-label={`Remove ${t.label}`} onClick={() => ask(t.id)}>Remove</TargetButton>} />)}
      </div>}
    </>
  );
}
