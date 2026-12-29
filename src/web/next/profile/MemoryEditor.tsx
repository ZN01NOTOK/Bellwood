import { useTabState } from "../../tab-state.ts";
import { useKeptScroll } from "../../use-kept-scroll.ts";
import { useUnsavedGuard } from "../../unsaved-guard.tsx";
import { useNow } from "../../useNow.ts";
import { useEffect, useRef, useState } from "react";
import type { MemoryOwner, MemoryTreeResponse } from "../../../shared/index.ts";
import { localDayFromMs, MAX_PERSONA_BYTES, PM_MEMORY_INDEX_FILE, utf8Bytes } from "../../../shared/index.ts";
import { MINUTE_TICK_MS, PROFILE_SAVED_MS } from "../../limits.ts";
import { useClient } from "../../device-scope.tsx";
import { lineRangeInText, memoryAuditViewOf, memoryTreeQueryKey } from "../../memory-model.ts";
import { TargetButton, TargetIconButton } from "../../ui/button.tsx";
import { Confirm } from "../../ui/confirm.tsx";
import { TargetTextarea } from "../../ui/input.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { Strip } from "../../ui/strip.tsx";
import { Trash2 } from "../../ui/target-icons.ts";
import type { PageProps } from "./editing.ts";
import { useAction, useDraft } from "./editing.ts";

type Undo = () => Promise<void>;

export function MemoryEditor({ owner, path, tree, saved, deletion, retry, onSave, readOnly, onBack, onClose, bodyRef }: PageProps & {
  owner: MemoryOwner;
  tree: MemoryTreeResponse;
  path: string;
  saved: string;
  deletion?: { warning: string; remove: () => Promise<void> };
  retry?: (() => void) | undefined;
  onSave: (text: string) => Promise<Undo | undefined>;
}) {
  const { guard } = useUnsavedGuard();
  const input = useRef<HTMLTextAreaElement>(null);
  const [position] = useTabState(path, { top: 0, left: 0 });
  useKeptScroll(input, position, saved);
  const cursor = useRef(0);
  const draft = useDraft(saved, memoryTreeQueryKey(useClient().device, owner));
  const [ask, setAsk] = useState<"delete" | "save" | null>(null);
  const [receipt, setReceipt] = useState<{ text: string; undo: Undo | undefined } | null>(null);
  const [recent, setRecent] = useState(false);
  const action = useAction();
  const tooBig = utf8Bytes(draft.text) > MAX_PERSONA_BYTES;
  const today = localDayFromMs(useNow(MINUTE_TICK_MS));
  const audit = path === PM_MEMORY_INDEX_FILE && !tooBig ? memoryAuditViewOf(owner.kind, draft.text, tree.items, today,
    { sharedFiles: tree.sharedFiles?.map(item => item.path) ?? null }) : null;
  const lines = [...new Set(audit?.groups.flatMap(g => g.items.flatMap(i => i.line === null ? [] : [i.line])))].sort((a, b) => a - b);
  const show = () => {
    const field = input.current;
    const line = lines[cursor.current++ % lines.length];
    if (!field || !line) return;
    const { start, end } = lineRangeInText(field.value, line);
    field.focus();
    field.setSelectionRange(start, end);
    field.scrollTop = (line - 1) * Number.parseFloat(getComputedStyle(field).lineHeight) - field.clientHeight / 2;
  };
  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => setRecent(false), PROFILE_SAVED_MS);
    return () => clearTimeout(timer);
  }, [receipt]);
  if (receipt && receipt.text !== saved && !action.busy) setReceipt(null);
  const back = () => draft.dirty ? guard(onBack) : onBack();
  const disabled = readOnly || action.busy;
  const canSave = draft.dirty && !disabled && !tooBig;
  const save = () => {
    if (!canSave) return;
    void action.run("Not saved", async () => {
      const undo = await onSave(draft.text);
      setReceipt({ text: draft.text, undo });
      setRecent(true);
      setAsk(null);
    });
  };
  const request = () => {
    if (!canSave) return;
    action.reset();
    if (draft.conflict || audit?.groups.length) setAsk("save");
    else save();
  };
  const close = () => { action.reset(); setAsk(null); };
  const undo = receipt?.undo;
  const strip = retry ? <Strip id="refresh" action={{ label: "Try again", onClick: retry }}>Couldn’t refresh file</Strip>
    : action.error && !ask ? <Strip id="save" onDismiss={action.reset}>{action.error}</Strip>
    : draft.conflict ? <Strip id="conflict" action={{ label: "Load it", onClick: draft.clear }}>{path} changed while you were editing</Strip>
    : tooBig ? <Strip>File exceeds 32 KB</Strip>
    : lines.length ? <Strip id="audit" action={{ label: "Show", onClick: show }}>{lines.length === 1 ? "1 line needs" : lines.length + " lines need"} a look</Strip>
    : audit?.groups[0] ? <Strip>{audit.groups[0].label}</Strip> : null;
  return (
    <TargetPanel title={path} mode="fill" bodyRef={bodyRef} onBack={back} onClose={onClose} strip={strip}
      actions={<>
        {receipt && !draft.dirty && recent && <Strip news>Saved</Strip>}
        {undo && !draft.dirty && <TargetButton size="small" off={disabled} onClick={() => void action.run("Couldn’t undo", async () => { await undo(); setReceipt(null); })}>Undo</TargetButton>}
        {deletion && <TargetIconButton aria-label="Delete" disabled={disabled} onClick={() => { action.reset(); setAsk("delete"); }}><Trash2 /></TargetIconButton>}
      </>}
      foot={<div className="flex justify-end gap-2 px-1">
        <TargetButton off={action.busy} onClick={back}>Cancel</TargetButton>
        <TargetButton kind="main" busy={action.busy} off={!canSave} onClick={request}>Save</TargetButton>
      </div>}>
      <TargetTextarea aria-label={path} fullHeight ref={input} value={draft.text} readOnly={disabled}
        onChange={e => { action.reset(); draft.edit(e.target.value); cursor.current = 0; }}
        onKeyDown={e => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") { e.preventDefault(); request(); }
        }} />
      <Confirm id={path} open={ask !== null && !readOnly} verb={ask === "delete" ? "Delete" : "Save anyway"} busy={action.busy} error={action.error}
        onClose={close} onConfirm={() => ask === "delete" && deletion ? void action.run("Couldn’t delete file", deletion.remove) : save()}>
        {ask === "delete" ? "Delete " + path + "?" + deletion?.warning : draft.conflict ? "Save over the newer version?" : "Save with these issues?"}
      </Confirm>
    </TargetPanel>
  );
}
