import { useCallback, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { SentFile } from "../../../../shared/index.ts";
import { isChartLanguage } from "../../../charts/registry.ts";
import { chartTheme } from "../../../charts/theme.ts";
import { useChart } from "../../../charts/useChart.ts";
import { TargetCodeBlock } from "../../../components/CodeBlock.tsx";
import { useClient } from "../../../device-scope.tsx";
import { displayText } from "../../../markdown-files.ts";
import { TargetChart } from "../../../ui/chart.tsx";
import { TargetProse } from "../../../ui/prose.tsx";
import type { ProseFence, ProseTarget } from "../../../ui/prose.tsx";
import { useLiveStream, useStreamedBlocks } from "../../../useStreamedBlocks.ts";
import type { StreamSource } from "../../../useStreamedBlocks.ts";
import { chartTitleOf } from "./chart-title.ts";
import { replyPlugins } from "./files.ts";

const NO_FILES: SentFile[] = [];
const cardTheme = () => chartTheme("--t-base");

/** One chart of a reply. Its source opens under it. */
export function ReplyChart({ language, source }: { language: string; source: string }) {
  const [isSourceShown, setSourceShown] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const { theme, key, entry, loadFailed } = useChart(language, source, cardTheme, host, host);
  const isFailed = loadFailed || entry?.ok === false;
  return (
    <div className="flex flex-col gap-2">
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
export function ReplyText({ text, files = NO_FILES, opens }: {
  text: string;
  files?: SentFile[] | undefined;
  opens?: ((target: ProseTarget) => (() => void) | undefined) | undefined;
}) {
  const client = useClient();
  const plugins = useMemo(() => replyPlugins(files, client.url), [files, client]);
  const fence = useCallback(
    ({ language, code, closed }: ProseFence) => (closed && isChartLanguage(language) ? <ReplyChart language={language} source={code} /> : null),
    [],
  );
  return <TargetProse text={text} remarkPlugins={plugins} opens={opens} fence={fence} />;
}

/** The text of a running reply as it arrives. Paragraphs that are done never draw again. */
export function GrowingText({ text }: { text: string }) {
  const { source, blocks } = useStreamedBlocks(text);
  if (source.trim() === "") return null;
  return (
    <div>
      {blocks.map((block, i) => (
        <div key={i} className={i === 0 ? "" : /^#{1,6}\s/u.test(blocks[i - 1]!) ? "pt-1" : "pt-5"}><ReplyText text={block} /></div>
      ))}
    </div>
  );
}

/** The reply that is being written, then what its work shows. An older computer sends the text whole with the state of the session. */
export function GrowingReply({ source, legacy, work, isClose, isAfterText }: {
  source: StreamSource;
  legacy: string | null;
  work: ReactNode;
  /** Whether `work` comes close under text. A checklist in between keeps the full gap. */
  isClose: boolean;
  /** Whether text that is already kept stands right above. */
  isAfterText: boolean;
}) {
  const entry = useLiveStream(source);
  const text = entry.streamSeq === 0 ? legacy : entry.active ? entry.text : null;
  const isUnderText = isAfterText || (text !== null && displayText(text).trim() !== "");
  return (
    <>
      {text !== null && <GrowingText key={entry.sessionId} text={text} />}
      {work !== null && <div className={isClose && isUnderText ? "nc-near" : "contents"}>{work}</div>}
    </>
  );
}
