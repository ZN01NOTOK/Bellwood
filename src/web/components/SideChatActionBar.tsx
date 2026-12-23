import { useEffect, useId, useRef, useState } from "react";
import { validateSideChatReturnSummary, type ConversationId } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { errorText, newClientId } from "../format.ts";
import { useLeaveCheck } from "../leave-checks.ts";
import { Button } from "../ui/button.tsx";
import { Textarea } from "../ui/input.tsx";
import { Switch } from "../ui/switch.tsx";

export interface SideChatReturnSubmitInput {
  clientId: string;
  summary: string;
  endAfterSend: boolean;
}

export interface SideChatReturnPanelProps {
  conversationId: ConversationId;
  pmName: string;
  initialSummary?: string;
  draftError?: string;
  drafting?: boolean;
  onCancel: () => void;
  onSubmit: (input: SideChatReturnSubmitInput) => Promise<void>;
}

export interface SideChatActionBarProps {
  conversationId: ConversationId;
  pmName: string;
  closing?: boolean;
  disabled?: boolean;
  onCloseWithoutSending: () => void | Promise<void>;
  onExited?: () => void;
}

export function SideChatReturnPanel({ pmName, initialSummary, drafting, draftError, onCancel, onSubmit }: SideChatReturnPanelProps) {
  const [edit, setEdit] = useState<string | null>(null);
  const [endAfterSend, setEnd] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [clientId] = useState(newClientId);
  const summary = edit ?? initialSummary ?? "";
  useLeaveCheck("unsaved", edit !== null && edit !== (initialSummary ?? ""));
  async function submit() {
    const checked = validateSideChatReturnSummary(summary);
    if (!checked.ok) { setInvalid(true); setError(checked.error); return; }
    setPending(true);
    try {
      await onSubmit({ clientId, summary: checked.text, endAfterSend });
    } catch (cause) {
      setError(errorText(cause).text);
    } finally {
      setPending(false);
    }
  }
  const switchId = useId();
  return <section aria-label={`Send summary to ${pmName}`} aria-busy={drafting || pending}
    className="flex max-h-[45%] shrink-0 flex-col gap-2 overflow-y-auto border-b border-border px-[var(--panel-pad-x)] py-3">
    <Textarea aria-label="Summary" aria-invalid={invalid} placeholder={drafting ? "Preparing summary…" : "Summary"}
      className="min-h-16 shrink-0" value={summary} disabled={pending}
      onChange={event => { setEdit(event.target.value); setError(""); setInvalid(false); }} />
    <label htmlFor={switchId} className="type-row flex items-center justify-between gap-2 pointer-coarse:min-h-11">
      Close side chat after sending<Switch id={switchId} checked={endAfterSend} onCheckedChange={setEnd} disabled={pending} />
    </label>
    {(error || (!edit && draftError)) && <div role="alert" className="type-row text-danger">{error || draftError}</div>}
    <div className="flex flex-wrap justify-end gap-2 pointer-coarse:[&>button]:min-h-11">
      <Button variant="ghost" size="sm" disabled={pending} onClick={onCancel}>Cancel</Button>
      <Button size="sm" disabled={drafting || pending || !summary.trim()} onClick={() => void submit()}>
        {endAfterSend ? "Send to PM & close" : "Send to PM"}
      </Button>
    </div>
  </section>;
}

function ReturnEditor({ conversationId, pmName, onCancel, onExited }: Pick<SideChatActionBarProps, "conversationId" | "pmName" | "onExited"> & { onCancel: () => void }) {
  const client = useClient();
  const [draft, setDraft] = useState<{ summary: string; throughMessageId: number; error?: string } | null>(null);
  useEffect(() => {
    let active = true;
    client.draftSideChatSummary(conversationId).then(result => {
      if (active) setDraft(result);
    }, cause => {
      if (active) setDraft({ summary: "", throughMessageId: 0, error: errorText(cause).text });
    });
    return () => { active = false; };
  }, [client, conversationId]);
  return <SideChatReturnPanel conversationId={conversationId} pmName={pmName} drafting={!draft}
    initialSummary={draft?.summary} draftError={draft?.error} onCancel={onCancel} onSubmit={async input => {
      if (!draft) return;
      await client.returnSideChat(conversationId, { ...input, throughMessageId: draft.throughMessageId });
      onCancel();
      if (input.endAfterSend) onExited?.();
    }} />;
}

export function SideChatActionBar({ conversationId, pmName, closing, disabled, onCloseWithoutSending, onExited }: SideChatActionBarProps) {
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  async function close() {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError("");
    try {
      await onCloseWithoutSending();
      onExited?.();
    } catch (cause) {
      setError(errorText(cause).text);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }
  return <>
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-[var(--panel-pad-x)] py-2">
      <Button variant="outline" size="sm" aria-expanded={editing} disabled={disabled || closing || pending || editing}
        onClick={() => { setError(""); setEditing(true); }}>Send to PM</Button>
      <Button variant="ghost" size="sm" disabled={disabled || closing || pending || editing}
        onClick={() => void close()}>Close without sending</Button>
    </div>
    {error && <div role="alert" className="type-row px-[var(--panel-pad-x)] py-2 text-danger">{error}</div>}
    {editing && <ReturnEditor conversationId={conversationId} pmName={pmName} onCancel={() => setEditing(false)} onExited={onExited} />}
  </>;
}
