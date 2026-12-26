import { memo, useMemo, type Ref } from "react";
import { ChevronRight } from "../ui/icons.ts";
import { cn } from "../lib/utils.ts";
import type { ConversationId, PendingDecision } from "../../shared/index.ts";
import { cleanOptionLabel, recommendedIndexOf } from "../decision-actions.ts";
import { getDecisionDraft, routerDecisionDraftKey, useDecisionDraft } from "../decision-drafts.ts";
import { formatTime, type ErrorLike } from "../format.ts";
import { routerDecisionText } from "../router-decision-text.ts";
import type { FleetDecisionEntry } from "../selectors.ts";
import { ContentOwner, DeviceScopeOf } from "../device-scope.tsx";
import { useClippedTitle } from "../use-clipped-title.ts";
import { CardBody, CardNoteForm } from "./Deliverables.tsx";
import { OPTION_LIST, OptionRow } from "./OptionRow.tsx";
import { RowError } from "./SettingsList.tsx";

export interface RouterDecisionCardProps {
  entry: FleetDecisionEntry;
  desktop: boolean;
  questionRef?: Ref<HTMLHeadingElement>;
  multiDevice: boolean;
  busy: boolean;
  error: ErrorLike | null;
  onNoteFocus: (decisionKey: string) => void;
  onNoteChange: (decision: PendingDecision, draftKey: string, value: string) => void;
  onSubmit: (entry: FleetDecisionEntry, optionIndex: number | null, note: string) => void;
  onOpenConversation: (deviceKey: string, conversationId: ConversationId) => void;
}

function DecisionName({ name, desktop, className }: { name: string; desktop: boolean; className?: string }) {
  const hint = useClippedTitle(name, !desktop);
  return <span className={cn("truncate", className)} {...hint}>{name}</span>;
}

const SOURCE_NAME = "min-w-0 type-meta text-muted-foreground";

export const RouterDecisionCard = memo(function RouterDecisionCard({
  entry,
  desktop,
  questionRef,
  multiDevice,
  busy,
  error,
  onNoteFocus,
  onNoteChange,
  onSubmit,
  onOpenConversation,
}: RouterDecisionCardProps) {
  const { decision, online } = entry;
  const draftKey = routerDecisionDraftKey(entry.deviceId, decision);
  const note = useDecisionDraft(draftKey);
  const recommendedIdx = recommendedIndexOf(decision);
  const disabled = !online || busy || !entry.card.ready;
  const showDevice = multiDevice || !entry.self;
  const { title, detail, emphasized } = useMemo(() => desktop ? routerDecisionText(decision.question, decision.context)
    : { title: decision.question, detail: "", emphasized: true }, [desktop, decision.question, decision.context]);
  const blockedCount = decision.source.kind === "gate" ? decision.source.blockedNodeCount : 0;

  return (
    <article
      aria-label={decision.question}
      data-router-decision
      data-offline={!online ? "true" : undefined}
      className="overflow-hidden rounded-shell bg-chat-wait px-5 pt-4 pb-2"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <button
          type="button"
          className="touch-target inline-flex min-w-0 max-w-full cursor-pointer items-center type-meta-action text-left text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-border-focus"
          onClick={() => onOpenConversation(entry.deviceKey, decision.conversationId)}
        >
          <DecisionName name={decision.pmName} desktop={desktop} />
        </button>
        {showDevice && <DecisionName name={entry.deviceName} desktop={desktop} className={SOURCE_NAME} />}
        {!online && (
          <OfflineBadge />
        )}
        <span className="ml-auto shrink-0 type-meta text-muted-foreground">{formatTime(decision.createdAt)}</span>
      </div>

      <h3 ref={questionRef} tabIndex={-1} className={cn("mt-2 text-foreground [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-border-focus",
        !emphasized ? "type-prose whitespace-pre-wrap" : "type-panel-title")}>
        {title}
      </h3>
      {detail && <p className="mt-2 whitespace-pre-wrap type-prose text-foreground [overflow-wrap:anywhere]">{detail}</p>}
      <DeviceScopeOf deviceKey={entry.deviceKey}><ContentOwner pmId={decision.pmId} conversationId={decision.conversationId}>
        <CardBody
          key={decision.key}
          text={decision.context}
          titleText={decision.question}
          deliverables={decision.deliverables}
          extra={
            blockedCount > 0 && (
              <p className="text-xs text-muted-foreground">
                {blockedCount === 1 ? "1 downstream step waiting" : `${blockedCount} downstream steps waiting`}
              </p>
            )
          }
          className="mt-2"
          textClassName={desktop ? "type-prose text-foreground" : "leading-relaxed text-foreground"}
        />
      </ContentOwner></DeviceScopeOf>

      {decision.options.length > 0 && (
        <div className={OPTION_LIST} role="group" aria-label="Options">
          {decision.options.map((rawOption, idx) => {
            const label = cleanOptionLabel(rawOption);
            const isRecommended = idx === recommendedIdx;
            return (
              <OptionRow
                key={`${decision.key}-opt-${idx}`}
                index={idx}
                disabled={disabled}
                recommended={isRecommended}
                onClick={() => onSubmit(entry, idx, getDecisionDraft(draftKey))}
              >
                {label}
              </OptionRow>
            );
          })}
        </div>
      )}

      {error && (
        <div className="my-2">
          <RowError error={error} />
        </div>
      )}

      <CardNoteForm
        key={draftKey}
        variant="row"
        value={note}
        onFocus={() => onNoteFocus(decision.key)}
        onChange={(next) => onNoteChange(decision, draftKey, next)}
        disabled={disabled}
        pending={busy}
        onSubmitNote={(raw) => onSubmit(entry, null, raw)}
        className={error || decision.options.length > 0 ? undefined : "mt-3"}
      />
    </article>
  );
});

function OfflineBadge() {
  return <span className="shrink-0 rounded-xs bg-hover-strong px-2 py-0.5 type-meta-action text-muted-foreground">Offline</span>;
}

export function RouterDecisionPreview({
  entry,
  desktop,
  multiDevice,
  onSelect,
}: {
  entry: FleetDecisionEntry;
  desktop: boolean;
  multiDevice: boolean;
  onSelect: (key: string, fromKeyboard: boolean) => void;
}) {
  const { decision, deviceName, online, self } = entry;
  const firstLine = decision.question.split(/\r?\n/, 1)[0]?.trim() || decision.question;
  const nodeTitle = desktop && decision.source.kind === "gate" ? decision.source.nodeTitle.trim() : "";
  const showSubject = nodeTitle !== "" && !firstLine.startsWith(nodeTitle);
  const hint = useClippedTitle(showSubject ? `${nodeTitle}\n${decision.question}` : decision.question, !desktop || decision.question.trim() !== firstLine);
  return (
    <button
      type="button"
      aria-expanded={false}
      data-offline={!online ? "true" : undefined}
      className={cn(
        "flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-panel px-3 py-2 text-left transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-[-2px]",
        !online && "bg-panel",
      )}
      onClick={(event) => onSelect(decision.key, event.detail === 0)}
    >
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate type-section-label text-foreground" {...hint}>
          {showSubject ? <><span className="mr-1">{nodeTitle}</span>{" "}<span className="font-normal text-muted-foreground">{firstLine}</span></> : firstLine}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2">
          <DecisionName name={decision.pmName} desktop={desktop} className={SOURCE_NAME} />
          {(multiDevice || !self) && (
            <DecisionName name={deviceName} desktop={desktop} className={SOURCE_NAME} />
          )}
        </span>
      </span>
      {!online && <OfflineBadge />}
      <span className="shrink-0 type-meta text-muted-foreground">{formatTime(decision.createdAt)}</span>
      <ChevronRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
  );
}
