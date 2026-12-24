import { useState } from "react";
import type { ConversationId, PmId } from "../../../../shared/index.ts";
import { MAX_WORKER_TITLE_CHARS } from "../../../../shared/limits.ts";
import { useReadMutation } from "../../../data-view.ts";
import { useClient } from "../../../device-scope.tsx";
import { personaQueryKey } from "../../../pm-persona.ts";
import { useHubQueryClient } from "../../../query-client.ts";
import { FormDialog, FormLine } from "../../../ui/form-dialog.tsx";
import { useRegisterUnsaved, useUnsavedGuard } from "../../../unsaved-guard.tsx";
import { failureOf } from "./subject.ts";

export function RenameSideChat({ conversationId, pmId, title, computer, locked, onClose }: {
  conversationId: ConversationId;
  pmId: PmId;
  title: string;
  computer: string;
  locked: boolean;
  onClose: () => void;
}) {
  const client = useClient();
  const { guard } = useUnsavedGuard();
  const [before] = useState(title);
  const [name, setName] = useState(title);
  useRegisterUnsaved(name !== before);
  const { mutate, isPending, error } = useReadMutation(
    {
      reads: () => personaQueryKey(client.device, pmId),
      send: (next: string) => client.renameSideChat(conversationId, next),
    },
    useHubQueryClient(),
  );
  const next = name.trim();
  return (
    <FormDialog
      open
      title="Rename side chat"
      verb="Save"
      ready={!locked && next !== ""}
      busy={isPending}
      error={locked ? "Can’t save right now" : error === null ? null : failureOf("Not saved", error, computer)}
      onSubmit={() => mutate(next, { onSuccess: onClose })}
      onClose={() => guard(onClose)}
    >
      <FormLine label="Name" value={name} maxLength={MAX_WORKER_TITLE_CHARS} onChange={(event) => setName(event.target.value)} />
    </FormDialog>
  );
}
