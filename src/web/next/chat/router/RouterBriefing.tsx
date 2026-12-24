import { memo, useMemo } from "react";
import { sentFilesOfDeliverables } from "../../../../shared/index.ts";
import { DeviceScopeOf, useClient } from "../../../device-scope.tsx";
import { parseBriefingLink } from "../../../router-stream.ts";
import type { RouterBriefingEntry } from "../../../router-stream.ts";
import { GroupTitle, QuietLine } from "../../../ui/row.tsx";
import { MessageFiles } from "../messages/Files.tsx";
import { ReplyText } from "../messages/Reply.tsx";
import { EntryActs } from "./EntryActs.tsx";
import type { RouterActs } from "./router-acts.ts";
import { handedFilesOf } from "./router-files.ts";

/** The words and the files of one briefing. */
export function BriefingText({ entry: { report, key } }: { entry: RouterBriefingEntry }) {
  const client = useClient();
  const files = useMemo(() => handedFilesOf(sentFilesOfDeliverables(report.deliverables ?? []), client.url), [report.deliverables, client]);
  return (
    <>
      <ReplyText text={report.summary} />
      <MessageFiles source={key} files={files} />
    </>
  );
}

/** What a project manager reported by itself. Several in a row name their project once. */
export const RouterBriefing = memo(function RouterBriefing({ entry, isFirst, isNew, acts }: {
  entry: RouterBriefingEntry;
  isFirst: boolean;
  /** Nobody had seen it, or what follows, when this page was opened. */
  isNew: boolean;
  acts: RouterActs;
}) {
  const { deviceKey, deviceName, self, pmId, report, pmName } = entry;
  const computer = (acts.isFleet || !self) && deviceName !== "" ? deviceName : undefined;
  return (
    <div className="nc-parts">
      {isNew && <QuietLine>New</QuietLine>}
      <section>
        {(isFirst || isNew) && (
          <div className="nc-title">
            <GroupTitle flush name={pmName} {...(computer ? { end: computer } : {})} onOpen={() => acts.onOpenConversation(deviceKey, report.conversationId)} />
          </div>
        )}
        <div className="flex flex-col gap-2">
          <DeviceScopeOf deviceKey={deviceKey}>
            <EntryActs device={deviceKey} pmId={pmId} conversationId={report.conversationId}>
              <BriefingText entry={entry} />
            </EntryActs>
          </DeviceScopeOf>
          {report.links.map(({ label, target }, i) => {
            const link = parseBriefingLink(target);
            const open = link.kind === "plain" ? undefined
              : link.kind === "external" ? () => void window.open(link.url, "_blank", "noopener")
              : () => (link.kind === "worker" ? acts.onOpenWorker : acts.onOpenConversation)(link.deviceKey ?? deviceKey, link.id);
            return <QuietLine key={i} {...(open ? { onOpen: open } : {})}>{label || target}</QuietLine>;
          })}
        </div>
      </section>
    </div>
  );
});
