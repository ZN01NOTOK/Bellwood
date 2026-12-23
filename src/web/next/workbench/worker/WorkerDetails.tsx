import type { ReactNode, Ref } from "react";
import { TargetSettingsRow } from "../../../components/SettingsList.tsx";
import { MINUTE_TICK_MS } from "../../../limits.ts";
import { Empty } from "../../../ui/empty.tsx";
import { TargetPanel } from "../../../ui/panel.tsx";
import { useNow } from "../../../useNow.ts";
import { factRowsOf, headingOf } from "./subject.ts";
import type { WorkerSubject } from "./subject.ts";

export type DetailsPage = "details" | "isolation";

export function WorkerDetails({ subject, page, strip, bodyRef, onPage, onClose }: {
  subject: WorkerSubject;
  page: DetailsPage;
  strip: ReactNode;
  bodyRef: Ref<HTMLDivElement>;
  onPage: (page: DetailsPage | null) => void;
  onClose: () => void;
}) {
  const now = useNow(MINUTE_TICK_MS);
  const { isolation } = subject.facts;
  if (page === "isolation" && isolation) {
    return (
      <TargetPanel key="isolation" title="Isolation" bodyRef={bodyRef} onBack={() => onPage("details")} onClose={onClose}>
        <p className="px-3 wrap-anywhere">{isolation.title}</p>
      </TargetPanel>
    );
  }
  const rows = factRowsOf(subject, now);
  const isEmpty = rows.length === 0 && !isolation;
  return (
    <TargetPanel key="details" title={headingOf(subject)} mode={isEmpty ? "fill" : "scroll"} strip={strip} bodyRef={bodyRef} onBack={() => onPage(null)} onClose={onClose}>
      {isEmpty && <Empty>No details yet</Empty>}
      {rows.map(({ label, value }) => <TargetSettingsRow key={label} label={label} value={value} />)}
      {isolation && <TargetSettingsRow label="Isolation" value={isolation.isolation} onOpen={() => onPage("isolation")} />}
    </TargetPanel>
  );
}
