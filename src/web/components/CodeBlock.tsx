import { planCodeHighlightRefresh } from "../streaming-markdown.ts";
import { STREAM_CODE_HIGHLIGHT_THROTTLE_MS } from "../limits.ts";
import { TargetIconButton } from "../ui/button.tsx";
import { Check, Copy } from "../ui/icons.ts";
import { useScrollArea } from "../ui/scroll-area.ts";
import { Check as TargetCheck, Copy as TargetCopy } from "../ui/target-icons.ts";
import { TruncatedText } from "../ui/truncated-text.tsx";
import { memo, Children, isValidElement, useEffect, useRef, useState, type ComponentProps, type ReactElement, type ReactNode, type Ref } from "react";
import { useResolvedTheme } from "../ui-theme.ts";
import { highlightHtml } from "../highlight.ts";
import { cn } from "../lib/utils.ts";
import { CopyFailure, useCopyFeedback } from "../copy-feedback.tsx";

const PLAIN_LANGUAGES = new Set(["text", "txt", "plain", "plaintext"]);

export function languageOf(className: string | undefined): string {
  return /(?:^|\s)language-(\S+)/.exec(className ?? "")?.[1] ?? "";
}

function plainTextOf(node: ReactNode): string {
  let out = "";
  Children.forEach(node, (child) => {
    if (typeof child === "string" || typeof child === "number") out += child;
    else if (isValidElement<{ children?: ReactNode }>(child)) out += plainTextOf(child.props.children);
  });
  return out;
}
export const codeSource = (node: ReactNode) => plainTextOf(node).replace(/\n$/, "");

function useHighlightedHtml(code: string, language: string) {
  const dark = useResolvedTheme() === "dark";
  const [done, setDone] = useState<{ code: string; language: string; dark: boolean; html: string } | null>(null);
  const latest = useRef(code);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const last = useRef(-Infinity);
  const generation = useRef(0);
  useEffect(() => () => {
    generation.current++;
    clearTimeout(timer.current);
    timer.current = undefined;
    last.current = -Infinity;
  }, [language, dark]);
  useEffect(() => {
    latest.current = code;
    if (!language || PLAIN_LANGUAGES.has(language.toLowerCase())) return;
    const plan = planCodeHighlightRefresh({ nowMs: performance.now(), lastRunAtMs: last.current, throttleMs: STREAM_CODE_HIGHLIGHT_THROTTLE_MS, pendingTimer: timer.current !== undefined });
    if (plan.action === "keep_pending") return;
    function run() {
      timer.current = undefined;
      last.current = performance.now();
      const source = latest.current;
      const id = ++generation.current;
      void highlightHtml(source, language, dark).then(html => {
        if (generation.current === id) setDone({ code: source, language, dark, html: /<code[^>]*>([\s\S]*)<\/code>/.exec(html)?.[1] ?? "" });
      }, () => {});
    }
    if (plan.action === "run_now") run();
    else timer.current = setTimeout(run, plan.delayMs);
  }, [code, language, dark]);
  return done && done.dark === dark && done.language === language && code.startsWith(done.code) ? done : null;
}

export function BarButton({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "touch-target inline-flex size-7 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-[-2px]",
        className,
      )}
    />
  );
}

export function CopyCodeButton({ code }: { code: string }) {
  const { copied, failed, copy } = useCopyFeedback();
  const Icon = copied ? Check : Copy;
  return (
    <>
      {failed && <CopyFailure />}
      <BarButton
        aria-label={copied ? "Copied" : "Copy code"}
        onClick={() => copy(code)}
      >
        <Icon className="size-3" />
      </BarButton>
    </>
  );
}

export function codeElementOf(props: ComponentProps<"pre">): ReactElement<{ className?: string; children?: ReactNode }> | undefined {
  return Children.toArray(props.children).find((c) => isValidElement(c)) as ReactElement<{ className?: string; children?: ReactNode }> | undefined;
}

const HighlightedCode = memo(function HighlightedCode({ html }: { html: string }) {
  return <span dangerouslySetInnerHTML={{ __html: html }} />;
});

export function CodeBody({ code, language }: { code: string; language: string }) {
  const done = useHighlightedHtml(code, language);
  // WebKit clamps the chat offset while highlighted nodes and their plain-text suffix are being replaced.
  const lines = code.split("\n").length - Number(code.endsWith("\n"));
  return (
    <pre className="md-code-body"><code className="block" style={{ minHeight: `${lines}lh` }}>
      {done && <HighlightedCode html={done.html} />}{code.slice(done?.code.length ?? 0)}
    </code></pre>
  );
}

export function CodeView({ code, language }: { code: string; language: string }) {
  return (
    <div data-md-code className="md-code">
      <div className="md-code-bar">
        {language !== "" && (
          <span data-md-code-lang className="md-code-lang">
            {language}
          </span>
        )}
        <CopyCodeButton code={code} />
      </div>
      <CodeBody code={code} language={language} />
    </div>
  );
}

export function CodeBlock(props: ComponentProps<"pre">) {
  const child = codeElementOf(props);
  return <CodeView code={codeSource(child?.props.children ?? props.children)} language={languageOf(child?.props.className)} />;
}

/** Target look: code in a card with its name or its language and Copy. Unbreakable text scrolls inside. */
export function TargetCodeBlock({ code, language = "", name, place = "card", bodyRef, sourceRange }: {
  code: string;
  sourceRange?: string | undefined;
  language?: string;
  /** The file it comes from. It stands in for the language. */
  name?: string;
  /** card is in a message. page is a whole file in a TargetPanel with mode="fill", whose header has the name and Copy. */
  place?: "card" | "page";
  /** The element that scrolls both ways, on a page. */
  bodyRef?: Ref<HTMLDivElement>;
}) {
  const { copied, failed, copy } = useCopyFeedback(undefined, "fallback-restore-focus");
  const scroll = useScrollArea<HTMLPreElement>();
  const pageScroll = useScrollArea(bodyRef);
  // One text node and no wrapping keep a file of ten thousand lines quick to lay out.
  if (place === "page") return <div ref={pageScroll} className="t-code-page" role="group" aria-label={name} tabIndex={0}><pre><code>{code}</code></pre></div>;
  return (
    <div className="t-code" data-source={sourceRange}>
      <div className="t-code-head">
        <TruncatedText className="t-code-name">{name ?? language}</TruncatedText>
        {failed && <span role="alert">Couldn’t copy</span>}
        <TargetIconButton quiet aria-label={copied ? "Copied" : "Copy"} onClick={() => copy(code)}>{copied ? <TargetCheck /> : <TargetCopy />}</TargetIconButton>
      </div>
      <pre ref={scroll} className="t-code-body"><code>{code}</code></pre>
    </div>
  );
}

/** Target look: one command in a card of its own, with Copy. */
export function TargetCommandLine({ command }: { command: string }) {
  const { copied, failed, copy } = useCopyFeedback(undefined, "fallback-restore-focus");
  const scroll = useScrollArea<HTMLPreElement>();
  return (
    <div className="t-code" data-line="">
      <pre ref={scroll} className="t-code-body"><code>{command}</code></pre>
      {failed && <span role="alert">Couldn’t copy</span>}
      <TargetIconButton quiet aria-label={copied ? "Copied" : "Copy"} onClick={() => copy(command)}>{copied ? <TargetCheck /> : <TargetCopy />}</TargetIconButton>
    </div>
  );
}
