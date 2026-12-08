import { useMutation } from "@tanstack/react-query";
import { Loader2 } from "../ui/icons.ts";
import { useRef, useState } from "react";
import type { UserBlockerId } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { errorLine, errorText, errorTitle, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { useHubQueryClient } from "../query-client.ts";
import { Button } from "../ui/button.tsx";
import { Markdown } from "./Markdown.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

export function UserBlockerCard({
  blockerId,
  text,
  answered = false,
  showStatus = true,
  className,
}: {
  blockerId: UserBlockerId;
  text: string;
  answered?: boolean;
  showStatus?: boolean;
  className?: string;
}) {
  const client = useClient();
  const qc = useHubQueryClient();
  const [err, setErr] = useState<ErrorLike | null>(null);
  const inFlightRef = useRef(false);
  const recheck = useMutation(
    {
      mutationFn: () => client.postRecheckUserBlocker(blockerId),
      onMutate: () => setErr(null),
      onError: (error) => setErr(errorText(error)),
      onSettled: () => {
        inFlightRef.current = false;
      },
    },
    qc,
  );

  return (
    <div
      data-testid="user-blocker-card"
      className={cn(
        "rounded-panel border p-4",
        answered ? "border-border bg-background" : "border-chat-wait-line bg-chat-wait",
        className,
      )}
    >
      {showStatus && (
        <div className="mb-2 flex items-center gap-2">
          <WorkStatusIcon status={answered ? "done" : "waiting"} tone="accent" />
          <span className={cn("type-meta font-medium", answered ? "text-muted-foreground" : "text-foreground")}>
            {answered ? "Done" : "Waiting on you"}
          </span>
        </div>
      )}
      <div className="type-prose text-foreground">
        <Markdown text={text} />
      </div>
      {!answered && (
        <div className="mt-3 flex justify-end">
          <Button
            type="button"
            size="sm"
            disabled={recheck.isPending}
            onClick={() => {
              if (inFlightRef.current) return;
              inFlightRef.current = true;
              recheck.mutate();
            }}
          >
            {recheck.isPending && <Loader2 className="size-4" aria-hidden="true" />}
            {recheck.isPending ? "Checking…" : "Done"}
          </Button>
        </div>
      )}
      {err !== null && (
        <p role="alert" title={errorTitle(err)} className="type-meta mt-2 text-danger">
          {errorLine(err)}
        </p>
      )}
    </div>
  );
}
