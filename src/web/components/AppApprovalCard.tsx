import type { ReactElement } from "react";
import { APP_APPROVAL_DECISIONS, APP_APPROVAL_SETTLED_LABELS, type AppApprovalDecision, type AppApprovalId, type AppApprovalRiskLevel, type AppApprovalStatus, type ConversationId, type MessageId } from "../../shared/index.ts";
import { appRequest } from "../decision-actions.ts";
import { useClient, useContentOwner } from "../device-scope.tsx";
import { errorLine, errorText } from "../format.ts";
import { SECOND_TICK_MS } from "../limits.ts";
import { cn } from "../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { Clock } from "../ui/icons.ts";
import { useMessageAnswer } from "../use-card-answer.ts";
import { useNow } from "../useNow.ts";

export interface AppApprovalCardViewProps {
  workerId: number;
  workerTitle: string;
  appId: string;
  appName: string;
  riskLevel: AppApprovalRiskLevel | null;
  warning: string | null;
  status: AppApprovalStatus;
  remainingMs: number | null;
  busy?: boolean;
  disabled?: boolean;
  error?: string | null;
  deviceName?: string;
  /** What the computer accepts. A grant that would leave no receipt can only be denied. */
  decisions?: readonly AppApprovalDecision[];
  onDecide?: (decision: AppApprovalDecision) => void;
  className?: string;
}

const RISK_LABEL: Record<AppApprovalRiskLevel, string> = { low: "Low risk", medium: "Medium risk", high: "High risk" };

function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function AppApprovalCardView({
  workerId, workerTitle, appId, appName, riskLevel, warning, status, remainingMs, busy = false, disabled = false, error = null, deviceName, decisions = APP_APPROVAL_DECISIONS, onDecide, className,
}: AppApprovalCardViewProps): ReactElement {
  const pending = status === "pending";
  return (
    <article aria-label="Computer Use app approval" className={cn("rounded-sm border px-3.5 py-3", pending ? "border-chat-wait-line bg-chat-wait" : "border-border bg-background", className)}>
      <h3 className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 wrap-anywhere font-semibold">
        <span>Let Computer Use control {appName}</span>
        {deviceName && <span className="font-normal text-muted-foreground">{deviceName}</span>}
      </h3>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-minor">
        <span className="wrap-anywhere">{appId}</span>
        {riskLevel !== null && (
          <span className={cn("rounded-xs bg-panel px-1.5 text-xs font-medium", riskLevel === "high" && "text-danger")}>{RISK_LABEL[riskLevel]}</span>
        )}
      </div>
      <p className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 wrap-anywhere text-minor">
        <span>Worker #{workerId}</span>
        {workerTitle && <span>{workerTitle}</span>}
      </p>
      {warning !== null && <p className="mt-1 wrap-anywhere text-minor">{warning}</p>}
      {pending ? (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          {remainingMs !== null && (
            <span className="mr-auto flex items-center gap-1 text-xs text-muted-foreground tabular-nums" aria-label="Time left">
              <Clock className="size-3.5" aria-hidden />{formatRemaining(remainingMs)}
            </span>
          )}
          <Button size="sm" variant="outline" disabled={busy || disabled} onClick={() => onDecide?.("deny")}>Deny</Button>
          {decisions.includes("allow") && <Button size="sm" disabled={busy || disabled} onClick={() => onDecide?.("allow")}>Allow for this run</Button>}
        </div>
      ) : (
        <p className="mt-2 text-minor font-medium" role="status">{APP_APPROVAL_SETTLED_LABELS[status]}</p>
      )}
      {error !== null && pending && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
    </article>
  );
}

export interface AppApprovalCardProps {
  approvalId: AppApprovalId;
  askMessageId?: MessageId | null;
  conversationId?: ConversationId;
  workerId: number;
  appId: string;
  appName: string;
  riskLevel: AppApprovalRiskLevel | null;
  text: string;
  workerTitle?: string;
  warning?: string | null;
  expiresAt?: number;
  decisions?: readonly AppApprovalDecision[];
  disabled?: boolean;
  deviceName?: string;
  answered?: boolean;
  chosenOption?: string;
  closed?: boolean;
  className?: string;
}

/**
 * Postcondition: renders AppApprovalCardView from the message ref plus the live snapshot row (title, warning, expiry);
 * sends one decision per card, whichever screens show it, and shows the settled label from the message once the ledger
 * settles the card.
 */
export function AppApprovalCard(props: AppApprovalCardProps): ReactElement {
  const { approvalId, workerId, workerTitle = "", appId, appName, riskLevel, warning = null, expiresAt, decisions, disabled, deviceName, className } = props;
  const client = useClient();
  const { state, isLocked, submit } = useMessageAnswer({ id: `app:${approvalId}`, pmId: useContentOwner().pmId, conversationId: props.conversationId, askMessageId: props.askMessageId ?? null }, client);
  const decision: AppApprovalStatus = state?.phase === "answered" ? (state.reply.choice === "allow" ? "allowed" : "denied") : "pending";
  const settled = props.chosenOption === APP_APPROVAL_SETTLED_LABELS.revoked ? "revoked"
    : props.closed ? "expired"
    : props.answered ? props.chosenOption === APP_APPROVAL_SETTLED_LABELS.allowed ? "allowed" : "denied"
    : decision;
  const now = useNow(SECOND_TICK_MS, settled === "pending" ? (expiresAt ?? null) : null);
  const remaining = expiresAt === undefined ? null : Math.max(0, expiresAt - now);
  const status = settled === "pending" && remaining === 0 ? "expired" : settled;

  const error = state?.phase === "failed" ? errorLine(errorText(state.error)) : null;
  const onDecide = (choice: AppApprovalDecision) => {
    if (!disabled && status === "pending") submit(appRequest(client, approvalId, choice));
  };
  return (
    <AppApprovalCardView
      workerId={workerId} workerTitle={workerTitle} appId={appId} appName={appName} riskLevel={riskLevel} warning={warning} status={status} remainingMs={remaining}
      busy={isLocked} disabled={disabled} error={error} deviceName={deviceName} decisions={decisions} onDecide={onDecide} className={className}
    />
  );
}
