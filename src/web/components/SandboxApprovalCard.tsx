import { useMutation } from "@tanstack/react-query";
import { useRef, useState, type ReactElement } from "react";
import type { SandboxApprovalDecision, SandboxApprovalId } from "../../shared/index.ts";
import { useClient } from "../device-scope.tsx";
import { errorLine, errorText, newClientId, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { useHubQueryClient } from "../query-client.ts";
import { Button } from "../ui/button.tsx";

export interface SandboxApprovalCardProps {
  approvalId: SandboxApprovalId;
  text: string;
  answered?: boolean;
  chosenOption?: string;
  closed?: boolean;
  disabled?: boolean;
  /** Why the whole request could not be read. */
  loadError?: ErrorLike | null;
  deviceName?: string;
  className?: string;
}

export function SandboxApprovalCard({
  approvalId, text, answered = false, chosenOption, closed = false, disabled = false, loadError = null, deviceName, className,
}: SandboxApprovalCardProps): ReactElement {
  const client = useClient();
  const qc = useHubQueryClient();
  const inFlight = useRef(false);
  const [sent, setSent] = useState<SandboxApprovalDecision | null>(null);
  const [id] = useState(newClientId);
  const decision = useMutation({
    mutationFn: (value: SandboxApprovalDecision) => client.postDecideSandboxApproval(approvalId, { decision: value, clientId: id }),
    onSuccess: (_result, value) => setSent(value),
    onSettled: () => { inFlight.current = false; },
  }, qc);
  const submit = (value: SandboxApprovalDecision) => {
    if (inFlight.current || sent !== null || answered || closed || disabled) return;
    inFlight.current = true;
    decision.mutate(value);
  };
  const error = decision.isError ? errorText(decision.error) : loadError;
  const settled = closed || answered || sent !== null;
  const status = closed ? "Closed" : chosenOption ?? (sent === "approve" ? "Approved" : sent === "reject" ? "Rejected" : null);
  return (
    <article aria-label="Worker sandbox approval" className={cn("rounded-panel border p-4", settled ? "border-border bg-background" : "border-chat-wait-line bg-chat-wait", className)}>
      <h3 className="type-panel-title flex flex-wrap items-baseline gap-x-2 gap-y-0.5 wrap-anywhere">
        <span>Run without Bellwood’s outer sandbox</span>
        {deviceName && <span className="font-normal text-muted-foreground">{deviceName}</span>}
      </h3>
      <div className="type-prose mt-2 space-y-2 whitespace-pre-wrap wrap-anywhere">
        {text.split("\n\n").map((paragraph, index) => <p key={index}>{paragraph}</p>)}
      </div>
      {settled ? (
        <p className="type-control mt-2" role="status">{status}</p>
      ) : (
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          <Button size="sm" variant="outline" disabled={disabled || decision.isPending} onClick={() => submit("reject")}>Reject</Button>
          <Button size="sm" disabled={disabled || decision.isPending} onClick={() => submit("approve")}>Approve this run</Button>
        </div>
      )}
      {error !== null && !settled && <p role="alert" className="type-meta mt-2 text-danger">{errorLine(error)}</p>}
    </article>
  );
}
