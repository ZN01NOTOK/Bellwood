import { useState } from "react";
import { formatDateShort, formatDateTimeLong } from "../../../format.ts";
import type { QuotaVendorStatusView } from "../../../quota.ts";
import type { QuotaVendor, QuotaWindowUsage } from "../../../selectors.ts";
import { Empty, LoadFailed } from "../../../ui/empty.tsx";
import { Loader } from "../../../ui/loader.tsx";
import { MeterGroup, MeterList, MeterRow } from "../../../ui/progress.tsx";
import { Strip } from "../../../ui/strip.tsx";
import { Hourglass } from "../../../ui/target-icons.ts";

const names = new Intl.ListFormat("en");

interface Group {
  id: string;
  name: string;
  windows: readonly QuotaWindowUsage[];
  busy: boolean;
}

/** In the order of the statuses, so a group keeps its place when its first reading arrives. */
function groupsOf(blocks: readonly QuotaVendor[], statuses: readonly QuotaVendorStatusView[]): Group[] {
  const known = new Set(statuses.map((status) => status.name));
  const group = (block: QuotaVendor, busy: boolean): Group => ({
    id: block.id, name: block.group ? `${block.name} ${block.group}` : block.name, windows: block.windows, busy,
  });
  return [
    ...blocks.filter((block) => !known.has(block.name)).map((block) => group(block, false)),
    ...statuses.flatMap(({ name, phase }) => {
      const busy = phase === "loading";
      const own = blocks.filter((block) => block.name === name);
      return own.length || !busy ? own.map((block) => group(block, busy)) : [{ id: name, name, windows: [], busy }];
    }),
  ];
}

const WINDOW_NAMES: Readonly<Record<string, string>> = { five_hour: "5 hours", seven_day: "7 days", thirty_day: "30 days" };

function wordsOf({ key, short, resetsAt }: QuotaWindowUsage): { name: string; label: string; note?: string; title?: string } {
  const name = WINDOW_NAMES[key] ?? short;
  if (resetsAt === null) return { name, label: `Used in ${name}` };
  const at = formatDateTimeLong(resetsAt * 1000);
  return { name, note: `Resets ${formatDateShort(resetsAt * 1000)}`, label: `Used in ${name}, resets ${at}`, title: `${name}, resets ${at}` };
}

/** What the Usage window shows. It is mounted when the window opens. */
export function Usage({ blocks, statuses, loading, readFailed, onRetry }: {
  blocks: readonly QuotaVendor[];
  statuses: readonly QuotaVendorStatusView[];
  loading: boolean;
  readFailed: boolean;
  onRetry: () => void;
}) {
  const [retried, setRetried] = useState<string | null>(null);
  const failed = statuses.filter((status) => status.phase === "failed").map((status) => status.name);
  const problem = failed.length ? `Couldn’t update ${names.format(failed)}` : readFailed && !loading ? "Couldn’t update usage" : null;
  const busy = loading && retried !== null;
  const shown = problem ?? (busy ? retried : null);
  const retry = () => {
    setRetried(shown);
    onRetry();
  };
  const groups = groupsOf(blocks, statuses);
  if (shown !== null && !blocks.length && (busy || !groups.length)) {
    return <div className="nw-usage nw-usage-note"><LoadFailed onRetry={retry} busy={busy}>{shown}</LoadFailed></div>;
  }
  if (!groups.length) {
    return loading
      ? <div className="nw-usage nw-usage-wait"><Loader size="page" /></div>
      : <div className="nw-usage nw-usage-note"><Empty icon={Hourglass}>No usage available</Empty></div>;
  }
  return (
    <div className="nw-usage">
      {shown !== null && <Strip id="usage" place="float" action={{ label: "Try again", onClick: retry, busy }}>{shown}</Strip>}
      <MeterList>
        {groups.map((group) => (
          <MeterGroup key={group.id} name={group.name} busy={group.busy}>
            {group.windows.length > 0 && group.windows.map((usage) => {
              const { name, note, label, title } = wordsOf(usage);
              return <MeterRow key={usage.key} name={name} note={note} value={usage.percent} label={label} title={title} />;
            })}
          </MeterGroup>
        ))}
      </MeterList>
    </div>
  );
}
