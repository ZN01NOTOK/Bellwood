import type { ReactElement } from "react";
import type { ConversationId, MessageId, SandboxApprovalDecision, SandboxApprovalId } from "../../shared/index.ts";
import { SANDBOX_SETTLED_LABELS, sandboxRequest } from "../decision-actions.ts";
import { useClient, useContentOwner } from "../device-scope.tsx";
import { errorLine, errorText, type ErrorLike } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { useMessageAnswer } from "../use-card-answer.ts";

export interface SandboxApprovalCardProps {
  approvalId: SandboxApprovalId;
  askMessageId?: MessageId | null;
  conversationId: ConversationId | null;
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
  approvalId, askMessageId = null, conversationId, text, answered = false, chosenOption, closed = false, disabled = false, loadError = null, deviceName, className,
}: SandboxApprovalCardProps): ReactElement {
  const client = useClient();
  const { state, isLocked, submit: send } = useMessageAnswer({ id: `sandbox:${approvalId}`, pmId: useContentOwner().pmId, conversationId, askMessageId }, client);
  const submit = (value: SandboxApprovalDecision) => {
    if (!answered && !closed && !disabled) send(sandboxRequest(client, approvalId, value));
  };
  const error = state?.phase === "failed" ? errorText(state.error) : loadError;
  const sent = state?.phase === "answered" ? state.reply.choice : null;
  const settled = closed || answered || sent !== null;
  const status = closed ? "Closed" : chosenOption ?? (sent === null ? null : SANDBOX_SETTLED_LABELS[sent as SandboxApprovalDecision]);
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
          <Button size="sm" variant="outline" disabled={disabled || isLocked} onClick={() => submit("reject")}>Reject</Button>
          <Button size="sm" disabled={disabled || isLocked} onClick={() => submit("approve")}>Approve this run</Button>
        </div>
      )}
      {error !== null && !settled && <p role="alert" className="type-meta mt-2 text-danger">{errorLine(error)}</p>}
    </article>
  );
}
