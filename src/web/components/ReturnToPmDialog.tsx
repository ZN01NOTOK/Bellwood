import { useRef, useState } from "react";
import { validateSideChatReturnSummary, type ConversationId } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { errorText, newClientId } from "../format.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent, DialogFooter } from "../ui/dialog.tsx";
import { Textarea } from "../ui/input.tsx";
import { Switch } from "../ui/switch.tsx";

export interface ReturnToPmDialogProps {
  open: boolean;
  pmName: string;
  conversationId: ConversationId;
  initialSummary?: string;
  draftError?: string;
  drafting?: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (input: { clientId: string; summary: string; endAfterSend: boolean }) => Promise<void>;
}

export function ReturnToPmDialog(props: ReturnToPmDialogProps) {
  return props.open ? <ReturnForm key={props.conversationId} {...props} /> : null;
}

function ReturnForm({ onOpenChange, onSubmit, initialSummary, draftError, drafting, pmName }: ReturnToPmDialogProps) {
  const [edit, setEdit] = useState<string | null>(null);
  const [endAfterSend, setEnd] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(draftError ?? "");
  const [invalid, setInvalid] = useState(false);
  const [clientId] = useState(newClientId);
  const summary = edit ?? initialSummary ?? "";
  const submit = async () => {
    const checked = validateSideChatReturnSummary(summary);
    if (!checked.ok) { setInvalid(true); setError(checked.error); return; }
    setPending(true);
    try {
      await onSubmit({ clientId, summary: checked.text, endAfterSend });
      onOpenChange(false);
    } catch (cause) { setError(errorText(cause).text); }
    finally { setPending(false); }
  };
  return <Dialog open onOpenChange={next => { if (!pending) onOpenChange(next); }}>
    <DialogContent title="Send to PM" className="max-w-110">
      <Textarea aria-label="Summary" aria-invalid={invalid} placeholder="Summary" className="min-h-28" value={summary} disabled={drafting || pending}
        onChange={e => { setEdit(e.target.value); setError(""); setInvalid(false); }} />
      <label className="info-row flex items-center justify-between text-minor">End side chat<Switch checked={endAfterSend} onCheckedChange={setEnd} disabled={pending} /></label>
      {error && <div role="alert" className="text-minor text-danger">{error}</div>}
      <DialogFooter>
        <Button variant="ghost" size="sm" disabled={pending} onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button size="sm" aria-label={`Send side chat summary to ${pmName}`} disabled={drafting || pending || !summary.trim()} onClick={() => void submit()}>Send to PM</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

export function ReturnToPmAction({ conversationId, pmName, onExited }: { conversationId: number; pmName: string; onExited?: () => void }) {
  const client = useClient();
  const [draft, setDraft] = useState<{ summary: string; throughMessageId: number; error?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const open = async () => {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    try { setDraft(await client.draftSideChatSummary(conversationId)); }
    catch (cause) { setDraft({ summary: "", throughMessageId: 0, error: errorText(cause).text }); }
    finally { active.current = false; setBusy(false); }
  };
  return <>
    <Button variant="ghost" size="sm" disabled={busy} onClick={() => void open()}>Send to PM</Button>
    {draft && <ReturnToPmDialog open pmName={pmName} conversationId={conversationId} initialSummary={draft.summary} draftError={draft.error} onOpenChange={() => setDraft(null)}
      onSubmit={async input => {
        const res = await client.returnSideChat(conversationId, { ...input, throughMessageId: draft.throughMessageId });
        if (res.ended) onExited?.();
      }} />}
  </>;
}
