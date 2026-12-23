import { useCallback, useMemo, useRef, useState } from "react";
import type { SentFile } from "../../../../shared/index.ts";
import { isChartLanguage } from "../../../charts/registry.ts";
import { useChart } from "../../../charts/useChart.ts";
import { TargetCodeBlock } from "../../../components/CodeBlock.tsx";
import { useClient } from "../../../device-scope.tsx";
import { TargetChart } from "../../../ui/chart.tsx";
import { TargetProse } from "../../../ui/prose.tsx";
import type { ProseFence, ProseTarget } from "../../../ui/prose.tsx";
import { useLiveStream, useStreamedBlocks } from "../../../useStreamedBlocks.ts";
import type { StreamSource } from "../../../useStreamedBlocks.ts";
import { chartTitleOf } from "./chart-title.ts";
import { CopyText } from "./CopyText.tsx";
import { replyPlugins } from "./files.ts";

const NO_FILES: SentFile[] = [];

/** One chart of a reply. Its source opens under it. */
export function ReplyChart({ language, source }: { language: string; source: string }) {
  const [isSourceShown, setSourceShown] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const { theme, key, entry, loadFailed } = useChart(language, source, host, host);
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

/** Text that the agent wrote, with its charts. `copy` is what its Copy takes, where it has one. */
export function ReplyText({ text, files = NO_FILES, copy, opens }: {
  text: string;
  files?: SentFile[] | undefined;
  copy?: string | undefined;
  opens?: ((target: ProseTarget) => (() => void) | undefined) | undefined;
}) {
  const client = useClient();
  const plugins = useMemo(() => replyPlugins(files, client.url), [files, client]);
  const fence = useCallback(
    ({ language, code, closed }: ProseFence) => (closed && isChartLanguage(language) ? <ReplyChart language={language} source={code} /> : null),
    [],
  );
  return <TargetProse text={text} remarkPlugins={plugins} opens={opens} fence={fence} actions={copy === undefined ? undefined : <CopyText text={copy} />} />;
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

/** The reply that is being written. An older computer sends its text whole with the state of the session. */
export function GrowingReply({ source, legacy }: { source: StreamSource; legacy: string | null }) {
  const entry = useLiveStream(source);
  if (entry.streamSeq === 0) return legacy === null ? null : <GrowingText text={legacy} />;
  return entry.active ? <GrowingText key={entry.sessionId} text={entry.text} /> : null;
}
