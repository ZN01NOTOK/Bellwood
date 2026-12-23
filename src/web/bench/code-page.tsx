import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { TargetCodeBlock } from "../components/CodeBlock.tsx";
import { useCopyFeedback } from "../copy-feedback.tsx";
import { TargetIconButton } from "../ui/button.tsx";
import { TargetPanel } from "../ui/panel.tsx";
import { TargetProse } from "../ui/prose.tsx";
import { Strip } from "../ui/strip.tsx";
import { Check, Code, Copy } from "../ui/target-icons.ts";
import "../styles.css";

const asked = new URLSearchParams(location.search);
const { dataset } = document.documentElement;
dataset.uiTheme = asked.get("theme") ?? "light";
dataset.uiScale = asked.get("scale") ?? "md";

const CODE = [
  "import { settle } from \"./settle.ts\";", "", "/** Settles one refund once, however often the gateway asks. */",
  "export async function onCallback(refund: Refund): Promise<void> {",
  "\tif (await settled.has(refund.id)) return;", "\tawait settle(refund);", "}", "",
  `export const RETRY_CODES = [${Array.from({ length: 60 }, (_, i) => `"E${1000 + i}"`).join(", ")}];`, "",
].join("\n");
const TEXT = ["Refund rules", "", "A failed answer is kept for 60 seconds. After that the next payment asks the gateway again, so a short network problem no longer blocks every retry for ten minutes.", "", "Ask in #payments before you change the limit.", ""].join("\n");
const MARKDOWN = ["# Refund rules", "", "A failed answer is kept for **60 seconds**.", "", "## Why", "", "- A short network problem blocked every retry", "- The gateway sends a late callback again", "", "```ts", "const KEEP_MS = 60_000;", "```", ""].join("\n");
const logOf = (lines: number) => Array.from({ length: lines }, (_, i) => `${String(i + 1).padStart(5, "0")} 14:32:07 callback refund=${900_000 + i} settled in ${i % 97} ms`).join("\n");

/** One file as the file view shows it. The header has the name, Source for Markdown, and Copy. */
function FilePanel({ name, text, markdown = false }: { name: string; text: string; markdown?: boolean }) {
  const [source, setSource] = useState(!markdown);
  const { copied, failed, copy } = useCopyFeedback(undefined, "fallback-restore-focus");
  return (
    <TargetPanel
      title={name}
      mode={source ? "fill" : "scroll"}
      actions={(
        <>
          {markdown && <TargetIconButton aria-label="Source" aria-pressed={source} onClick={() => setSource(!source)}><Code /></TargetIconButton>}
          <TargetIconButton aria-label={copied ? "Copied" : "Copy"} onClick={() => copy(text)}>{copied ? <Check /> : <Copy />}</TargetIconButton>
        </>
      )}
      strip={failed && <Strip id="copy" action={{ label: "Try again", onClick: () => copy(text) }}>Couldn’t copy</Strip>}
    >
      {source ? <TargetCodeBlock place="page" code={text} name={name} /> : <div className="px-3"><TargetProse text={text} /></div>}
    </TargetPanel>
  );
}

const ONE = {
  code: <FilePanel name="on-callback.ts" text={CODE} />,
  text: <FilePanel name="rules.txt" text={TEXT} />,
  markdown: <FilePanel name="rules.md" text={MARKDOWN} markdown />,
};
type Sample = keyof typeof ONE;

/** The narrowest, the usual and the widest right column. */
const WIDTHS = { narrow: "w-72", default: "w-92", wide: "w-200" };

function LongFile() {
  const [text, setText] = useState("");
  window.__codePage = {
    async fill(lines) {
      const next = logOf(lines);
      const start = performance.now();
      flushSync(() => setText(next));
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return performance.now() - start;
    },
  };
  return <FilePanel name="callbacks.log" text={text} />;
}

function Samples() {
  return (
    <main className="flex h-screen flex-wrap content-start gap-8 overflow-auto p-8" style={{ background: "var(--t-base)" }}>
      {(Object.keys(ONE) as Sample[]).map((sample) => <div key={sample} className="flex h-120 w-92">{ONE[sample]}</div>)}
      <div className="w-92"><TargetCodeBlock code={CODE} name="on-callback.ts" /></div>
    </main>
  );
}

declare global {
  interface Window {
    /** Shows that many lines and answers with the milliseconds until they are on screen. */
    __codePage?: { fill(lines: number): Promise<number> };
  }
}

const sample = asked.get("sample");
const width = WIDTHS[(asked.get("width") ?? "default") as keyof typeof WIDTHS];
const panel = sample === "long" ? <LongFile /> : sample === null ? null : ONE[sample as Sample];
createRoot(document.getElementById("root")!).render(panel === null ? <Samples /> : <div className={`flex h-screen ${width}`} style={{ background: "var(--t-base)" }}>{panel}</div>);
