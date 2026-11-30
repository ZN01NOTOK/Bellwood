import { useRef, useState } from "react";
import { validateSideChatReturnSummary, type ConversationId } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { errorText, newClientId } from "../format.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent, DialogFooter } from "../ui/dialog.tsx";
import { Switch } from "../ui/switch.tsx";

export interface ReturnToPmDialogProps {
  open: boolean;
  pmName: string;
  conversationId: ConversationId;
  initialSummary?: string;
  drafting?: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (input: { clientId: string; summary: string; endAfterSend: boolean }) => Promise<void>;
}

export function ReturnToPmDialog({ open, onOpenChange, onSubmit, initialSummary, drafting, pmName }: ReturnToPmDialogProps) {
  const [edit, setEdit] = useState<string | null>(null);
  const [endAfterSend, setEnd] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [clientId] = useState(newClientId);
  const summary = edit ?? initialSummary ?? "";
  const submit = async () => {
    const checked = validateSideChatReturnSummary(summary);
    if (!checked.ok) { setError(checked.error); return; }
    setPending(true);
    try {
      await onSubmit({ clientId, summary: checked.text, endAfterSend });
      onOpenChange(false);
    } catch (cause) { setError(errorText(cause).text); }
    finally { setPending(false); }
  };
  return <Dialog open={open} onOpenChange={next => { if (!pending) onOpenChange(next); }}>
    <DialogContent title="Send to PM" className="max-w-110">
      <textarea aria-label="Summary" placeholder="Summary" className="min-h-28 w-full resize-y rounded-sm border border-border bg-background p-3 text-minor" value={summary} disabled={drafting || pending} onChange={e => setEdit(e.target.value)} />
      <label className="info-row flex items-center justify-between text-minor">End side chat<Switch checked={endAfterSend} onCheckedChange={setEnd} disabled={pending} /></label>
      {error && <div role="alert" className="text-minor text-danger">{error}</div>}
      <DialogFooter>
        <Button variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button aria-label={`Send side chat summary to ${pmName}`} disabled={drafting || pending || !summary.trim()} onClick={() => void submit()}>Send to PM</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

export function ReturnToPmAction({ conversationId, pmName }: { conversationId: number; pmName: string }) {
  const client = useClient();
  const [draft, setDraft] = useState<{ summary: string; throughMessageId: number } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const open = async () => {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setError("");
    try { setDraft(await client.draftSideChatSummary(conversationId)); }
    catch (cause) { setError(errorText(cause).text); }
    finally { active.current = false; setBusy(false); }
  };
  return <>
    <Button variant="ghost" size="sm" disabled={busy} onClick={() => void open()}>Send to PM</Button>
    {error && <span role="alert" className="text-minor text-danger">{error}</span>}
    {draft && <ReturnToPmDialog open pmName={pmName} conversationId={conversationId} initialSummary={draft.summary} onOpenChange={() => setDraft(null)}
      onSubmit={async input => { await client.returnSideChat(conversationId, { ...input, throughMessageId: draft.throughMessageId }); }} />}
  </>;
}
