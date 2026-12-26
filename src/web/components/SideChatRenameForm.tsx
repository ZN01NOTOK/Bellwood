import { useState } from "react";
import { MAX_WORKER_TITLE_CHARS } from "../../shared/limits.ts";
import { useClient } from "../device-scope.tsx";
import { errorText } from "../format.ts";
import { useLeaveCheck } from "../leave-checks.ts";
import { Button } from "../ui/button.tsx";
import { Input } from "../ui/input.tsx";

export function SideChatRenameForm({ conversationId, title, onClose }: { conversationId: number; title: string; onClose: () => void }) {
  const client = useClient();
  const [name, setName] = useState(title);
  useLeaveCheck("unsaved", name !== title);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function save() {
    setPending(true);
    try {
      await client.renameSideChat(conversationId, name.trim());
      onClose();
    } catch (cause) {
      setError(errorText(cause).text);
      setPending(false);
    }
  }
  return (
    <form aria-label="Rename side chat" className="flex shrink-0 flex-col gap-2 border-b border-border px-[var(--panel-pad-x)] py-3"
      onSubmit={event => { event.preventDefault(); void save(); }}>
      <Input autoFocus aria-label="Side chat title" value={name} maxLength={MAX_WORKER_TITLE_CHARS}
        disabled={pending} onChange={event => setName(event.target.value)} />
      {error && <div role="alert" className="type-row text-danger">{error}</div>}
      <div className="flex justify-end gap-2">
        <Button size="sm" type="button" variant="ghost" disabled={pending} onClick={onClose}>Cancel</Button>
        <Button size="sm" type="submit" disabled={pending || !name.trim()}>Save</Button>
      </div>
    </form>
  );
}
