import type { ReactNode } from "react";
import { useEffect, useState, createContext, useContext } from "react";
import type { DraftSideChatSummaryResponse } from "../../../shared/index.ts";
import { validateSideChatReturnSummary } from "../../../shared/index.ts";
import { TargetSettingsRow } from "../../components/SettingsList.tsx";
import { useDeviceRead, useLiveRead } from "../../data-view.ts";
import { useClient } from "../../device-scope.tsx";
import { newClientId } from "../../format.ts";
import { FormDialog, FormLine } from "../../ui/form-dialog.tsx";
import { PermissionStrip, Strip } from "../../ui/strip.tsx";
import { TargetSwitch } from "../../ui/switch.tsx";
import { useRegisterUnsaved, useUnsavedGuard } from "../../unsaved-guard.tsx";
import type { ChatTarget } from "../chat-place.ts";

const Offer = createContext<ReactNode>(null);
export const useReturnOffer = () => useContext(Offer);

export function ReturnChat({ target: { device, conversationId: id }, children }: { target: ChatTarget; children: ReactNode }) {
  const { writable } = useDeviceRead(device);
  const pmId = useLiveRead(device, state => state?.conversations[id]?.conversation.pmId);
  const pm = useLiveRead(device, state => state?.pms.find(p => p.id === pmId));
  const name = useLiveRead(device, state => state?.projects.find(p => p.pmId === pmId)?.name) ?? pm?.name;
  const [mode, set] = useState<"offer" | "later" | "edit" | "sent">("offer");
  const available = pm && name && pm.archivedAt == null;
  const offer = !available || !writable || mode === "edit" ? null :
    mode === "sent" ? <Strip news id="sent" onDismiss={() => set("later")}>Sent to {name}</Strip> :
    mode === "later" ? <Strip news id="later" action={{ label: "Send", onClick: () => set("edit") }}>Send to {name}</Strip> :
    <PermissionStrip id={String(id)} deny={{ label: "Not now", onClick: () => set("later") }} allow={{ label: "Send", onClick: () => set("edit") }}>
      Send this chat to {name}?
    </PermissionStrip>;
  return (
    <Offer.Provider value={offer}>
      {children}
      {available && mode === "edit" && <ReturnForm id={id} name={name} writable={writable} onClose={() => set("later")} onSent={() => set("sent")} />}
    </Offer.Provider>
  );
}

export function ReturnForm({ id, name, writable, onClose, onSent }: {
  id: number; name: string; writable: boolean; onClose: () => void; onSent: () => void;
}) {
  const client = useClient();
  const { guard } = useUnsavedGuard();
  const [draft, setDraft] = useState<DraftSideChatSummaryResponse>();
  const [attempt, retry] = useState(0);
  const [failed, fail] = useState(false);
  const [edit, change] = useState<string | null>(null);
  const [endAfterSend, end] = useState(true);
  const [busy, sending] = useState(false);
  const [error, setError] = useState<string>();
  const [clientId] = useState(newClientId);
  const summary = edit ?? draft?.summary ?? "";
  useRegisterUnsaved(edit !== null && summary !== draft?.summary);
  useEffect(() => {
    let active = true;
    fail(false);
    void client.draftSideChatSummary(id).then(
      answer => { if (active) setDraft(answer); },
      () => { if (active) fail(true); },
    );
    return () => { active = false; };
  }, [attempt, client, id]);
  const checked = validateSideChatReturnSummary(summary);
  const send = async () => {
    if (!draft || !checked.ok || !writable || busy) return;
    sending(true);
    try {
      await client.returnSideChat(id, { clientId, summary: checked.text, endAfterSend, throughMessageId: draft.throughMessageId });
      onSent();
    } catch {
      setError("Couldn’t send summary. Try again.");
    } finally {
      sending(false);
    }
  };
  const problem = !writable ? "Can’t send while offline" : failed ? "Couldn’t prepare summary" :
    !checked.ok && summary ? checked.error : error;
  return (
    <FormDialog open title={"Send to " + name} verb="Send" onClose={() => guard(onClose)} onSubmit={() => void send()}
      ready={writable && !!draft && checked.ok} busy={busy} error={problem}
      errorAction={failed && writable ? { label: "Try again", onClick: () => retry(attempt + 1) } : undefined}>
      <FormLine label="Summary" tall placeholder={draft ? "Summary" : "Preparing summary…"} value={summary}
        onChange={e => { change(e.target.value); setError(undefined); }} />
      <TargetSettingsRow label="Close it after sending" control={<TargetSwitch aria-label="Close it after sending" checked={endAfterSend} onCheckedChange={end} />} />
    </FormDialog>
  );
}
