import { useState } from "react";
import { MAX_WORKER_TITLE_CHARS } from "../../shared/limits.ts";
import { useClient } from "../device-scope.tsx";
import { errorText } from "../format.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogContent, DialogFooter, DialogForm } from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";

export function SideChatRenameDialog({ conversationId, title, onClose }: { conversationId: number; title: string; onClose: () => void }) {
  const client = useClient();
  const [name, setName] = useState(title);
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
    <Dialog open onOpenChange={open => { if (!open && !pending) onClose(); }}>
      <DialogContent title="Rename side chat" className="max-w-110">
        <DialogForm onSubmit={event => { event.preventDefault(); void save(); }}>
          <Input aria-label="Side chat title" value={name} maxLength={MAX_WORKER_TITLE_CHARS} disabled={pending} onChange={event => setName(event.target.value)} />
          {error && <div role="alert" className="text-minor text-danger">{error}</div>}
          <DialogFooter>
            <Button size="sm" type="button" variant="ghost" disabled={pending} onClick={onClose}>Cancel</Button>
            <Button size="sm" type="submit" disabled={pending || !name.trim()}>Save</Button>
          </DialogFooter>
        </DialogForm>
      </DialogContent>
    </Dialog>
  );
}
