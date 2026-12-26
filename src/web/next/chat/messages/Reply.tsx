import { useReferenceText } from "../../../reference-text.ts";
import type { WorkReferenceContext } from "../../../../shared/work-references.ts";
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { SentFile } from "../../../../shared/index.ts";
import { isChartLanguage } from "../../../charts/registry.ts";
import { chartTheme } from "../../../charts/theme.ts";
import { useChart } from "../../../charts/useChart.ts";
import { TargetCodeBlock } from "../../../components/CodeBlock.tsx";
import { useSourceMark } from "../../../reply-play/lines.ts";
import { useClient } from "../../../device-scope.tsx";
import { TargetChart } from "../../../ui/chart.tsx";
import { TargetProse } from "../../../ui/prose.tsx";
import type { ProseFence, ProseTarget } from "../../../ui/prose.tsx";
import { chartTitleOf } from "./chart-title.ts";
import { useChatActs } from "./chat-acts.ts";
import { replyPlugins } from "./files.ts";
import { Revealed } from "./Revealed.tsx";

const NO_FILES: SentFile[] = [];
const cardTheme = () => chartTheme({ surface: "--t-raised", line: "--t-hairline" });

/** One chart of a reply. Its source opens under it. */
export function ReplyChart({ language, source, sourceRange }: { language: string; source: string; sourceRange?: string | undefined }) {
  const [isSourceShown, setSourceShown] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const mark = useSourceMark("source", sourceRange);
  const { theme, key, entry, loadFailed } = useChart(language, source, cardTheme, host, host);
  const isFailed = loadFailed || entry?.ok === false;
  return (
    <div className="flex flex-col gap-2" ref={mark}>
      <TargetChart
        id={key}
        title={chartTitleOf(language, source)}
        state={isFailed ? "failed" : entry?.ok ? "ready" : "loading"}
        svg={entry?.ok ? entry.svg : null}
        fontSize={theme.fontSize}
        hostRef={host}
        onSource={() => setSourceShown((shown) => !shown)}
      />
      {isSourceShown && <TargetCodeBlock code={source} language={language} />}
    </div>
  );
}

/** Text that the agent wrote, with its charts. */
export function ReplyText({ text, files = NO_FILES, opens, context }: {
  text: string;
  context?: WorkReferenceContext;
  files?: SentFile[] | undefined;
  opens?: ((target: ProseTarget) => (() => void) | undefined) | undefined;
}) {
  const client = useClient();
  const references = useReferenceText(context);
  const plugins = useMemo(() => replyPlugins(files, client.url), [files, client]);
  const fence = useCallback(
    ({ language, code, closed, sourceRange }: ProseFence) => (closed && isChartLanguage(language) ? <ReplyChart language={language} source={code} sourceRange={sourceRange} /> : null),
    [],
  );
  return <TargetProse references={references} text={text} remarkPlugins={plugins} opens={opens} fence={fence} />;
}

/** The reply that is being written. It shows until a message on the page takes it over. */
export function GrowingReply() {
  const { player } = useChatActs();
  const { live } = useSyncExternalStore(player.subscribe, player.snapshot);
  const settled = useSyncExternalStore(live?.subscribe ?? player.subscribe, () => live?.settled ?? 0);
  const draw = useCallback((text: string) => <ReplyText text={text} />, []);
  return live && settled > 0 ? <Revealed key={live.firstAt} run={live} isMessage={false} draw={draw} /> : null;
}
