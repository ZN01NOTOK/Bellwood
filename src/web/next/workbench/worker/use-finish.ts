import { useRef } from "react";
import type { ConversationId, PmId } from "../../../../shared/index.ts";
import { useReadMutation } from "../../../data-view.ts";
import { useClient } from "../../../device-scope.tsx";
import { webErrorText } from "../../../format.ts";
import { personaQueryKey } from "../../../pm-persona.ts";
import { useHubQueryClient } from "../../../query-client.ts";
import type { WorkerSubject } from "./subject.ts";

interface Finish {
  readonly key: string;
  readonly id: ConversationId;
  readonly pmId: PmId;
  readonly attempt: number;
}

export function useFinish({ key, kind, conversationId, pmId, isEnded }: WorkerSubject, isCurrent: () => boolean, onLeave: () => void) {
  const client = useClient();
  const attempt = useRef(0);
  const { mutate, reset, isPending, error, variables } = useReadMutation(
    {
      reads: (finish: Finish) => personaQueryKey(client.device, finish.pmId),
      send: ({ id }: Finish) => client.postEndWorker(id),
    },
    useHubQueryClient(),
  );
  const isHere = variables?.key === key && !isEnded;
  return {
    isBusy: isHere && isPending,
    problem: isHere && error ? {
      id: `finish:${key}:${variables.attempt}`,
      text: kind === "side-chat" ? "Couldn’t close it" : "Couldn’t end it",
      title: webErrorText(error).text,
      onDismiss: reset,
    } : null,
    run: () => {
      if (conversationId === null || pmId === null || isEnded || (isHere && isPending)) return;
      mutate({ key, id: conversationId, pmId, attempt: ++attempt.current }, {
        onSuccess: () => {
          if (kind === "side-chat" && isCurrent()) onLeave();
        },
      });
    },
  };
}
