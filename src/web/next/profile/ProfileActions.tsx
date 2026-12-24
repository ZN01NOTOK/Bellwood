import { useState } from "react";
import type { Pm } from "../../../shared/index.ts";
import { PM_ARCHIVE_RETENTION_DAYS } from "../../../shared/limits.ts";
import { useClient } from "../../device-scope.tsx";
import { TargetButton } from "../../ui/button.tsx";
import { Confirm } from "../../ui/confirm.tsx";
import { useConfirmed } from "./home-model.ts";
import type { useArchive } from "./home-model.ts";

export function ProfileActions({ pm, renewing, switching, readOnly, pinned, pinDisabled, archive, onTogglePin, onArchived }: {
  pm: Pm;
  /** A handoff to a new session is on its way. */
  renewing: boolean;
  /** So is one to another provider, which starts a new session by itself, or it is not known whether one is. */
  switching: boolean;
  readOnly: boolean;
  pinned: boolean;
  pinDisabled: boolean;
  /** Held by the pane, since these buttons go away as soon as the project is archived. */
  archive: ReturnType<typeof useArchive>;
  onTogglePin: (pinned: boolean) => void;
  onArchived: () => void;
}) {
  const client = useClient();
  const [asking, setAsking] = useState<"renew" | "archive" | null>(null);
  const renew = useConfirmed(pm.id, "Couldn’t start a new session", () => client.postRenewSession(pm.id));
  const subject = `${client.device ?? ""}:${pm.id}`;
  const close = () => {
    setAsking(null);
    renew.reset();
    archive.reset();
  };
  return (
    <div className="flex flex-wrap gap-2 px-3 pt-5">
      <TargetButton busy={renewing} off={readOnly || switching} onClick={() => setAsking("renew")}>New session</TargetButton>
      <TargetButton off={readOnly || pinDisabled} onClick={() => onTogglePin(!pinned)}>{pinned ? "Unpin" : "Pin"}</TargetButton>
      <TargetButton off={readOnly} onClick={() => setAsking("archive")}>Archive</TargetButton>
      <Confirm id={`renew:${subject}`} open={asking === "renew"} verb="New session" stops={false} busy={renew.busy} error={renew.error} onConfirm={() => renew.run(close)} onClose={close}>
        Start a new session? {pm.name} hands over its notes first, and your chat stays.
      </Confirm>
      <Confirm
        id={`archive:${subject}`}
        open={asking === "archive"}
        verb="Archive"
        busy={archive.busy}
        error={archive.error}
        onConfirm={() => archive.run(() => {
          close();
          onArchived();
        })}
        onClose={close}
      >
        Archive {pm.name}? Everything it’s running stops. You can bring it back for {PM_ARCHIVE_RETENTION_DAYS} days.
      </Confirm>
    </div>
  );
}
