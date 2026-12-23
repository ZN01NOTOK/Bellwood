import { useCallback, useEffect, useRef, useState } from "react";
import type { TerminalClientFrame, TerminalServerFrame, TerminalSessionSummary } from "../../shared/index.ts";
import type { TerminalInput } from "../terminal-screen.ts";
import { TerminalInputBuffer } from "../terminal-input.ts";
import type { TerminalUiEvent } from "../terminal-model.ts";
import { TargetButton, TargetIconButton } from "../ui/button.tsx";
import { TargetPanel } from "../ui/panel.tsx";
import { Eraser } from "../ui/target-icons.ts";
import { TargetTerminal } from "../ui/terminal.tsx";

const PROMPT = "\x1b[90m~/code/pay-gateway\x1b[0m ";
const NAMES = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
const colors = (from: number) => NAMES.map((name, i) => `\x1b[${from + i}m${name}\x1b[0m`).join(" ");
const REPLAY = [
  `${PROMPT}pnpm test:related`,
  "",
  "  retry.test.ts   3 passed",
  "  settle.test.ts  8 passed",
  "",
  colors(30),
  colors(90),
  "\x1b[7minverse\x1b[0m \x1b[1mbold\x1b[0m \x1b[4munderline\x1b[0m 中文宽度 ok",
  "┌──────┬──────┐",
  "│ box  │ line │",
  "└──────┴──────┘",
  PROMPT,
].join("\r\n");

/** Long enough to type before the shell answers. */
const ANSWER_MS = 600;
const shells = new Map<string, SampleShell>();

/** Answers in place of a shell and repeats what is typed. Nothing leaves the page. */
class SampleShell {
  readyState: number = WebSocket.OPEN;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(id: string) {
    shells.set(id, this);
    const terminal: TerminalSessionSummary = {
      id, pmId: 1, folderId: 1, folderName: "pay-gateway", cwd: "~/code/pay-gateway", status: "running", cols: 80, rows: 24,
      exitCode: null, signal: null, closeReason: null, createdAt: 0, updatedAt: 0, exitedAt: null,
    };
    setTimeout(() => this.tell({ type: "ready", terminal, replay: REPLAY }), ANSWER_MS);
  }

  tell(frame: TerminalServerFrame): void {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }

  send(raw: string): void {
    const frame = JSON.parse(raw) as TerminalClientFrame;
    if (frame.type === "input") this.tell({ type: "output", data: frame.data.replaceAll("\r", `\r\n${PROMPT}`).replaceAll("\x7f", "\b \b") });
  }

  close(): void {
    this.readyState = WebSocket.CLOSED;
  }
}

/** Call once before the part is drawn. Other connections of the page stay as they are. */
export function serveSampleShells(): void {
  window.WebSocket = new Proxy(window.WebSocket, {
    construct(Native, args: [string | URL, (string | string[])?]) {
      const id = /\/api\/terminals\/([^/]+)\/ws$/.exec(new URL(args[0], location.href).pathname)?.[1];
      return id === undefined ? new Native(...args) : new SampleShell(id);
    },
  });
}

type Phase = "opening" | "running" | "closed";

function Sample({ name, title, width, start }: { name: string; title: string; width: string; start: "shell" | "opening" | "gone" }) {
  const input = useRef<TerminalInput | null>(null);
  const [phase, setPhase] = useState<Phase>(start === "gone" ? "closed" : "opening");
  const [request, setRequest] = useState(() => ({ seq: 1, buffer: new TerminalInputBuffer(() => setPhase("closed")) }));
  const ready = useCallback((next: TerminalInput | null) => { input.current = next; }, []);
  const dispatch = useCallback((event: TerminalUiEvent) => setPhase(event.type === "opened" ? "running" : "closed"), []);
  const shut = start === "gone" && request.seq === 1;
  useEffect(() => { if (shut) request.buffer.close(); }, [request, shut]);
  const again = () => {
    setRequest({ seq: request.seq + 1, buffer: new TerminalInputBuffer(() => setPhase("closed")) });
    setPhase("opening");
  };
  return (
    <section>
      <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.5rem" }}>
        <h2 style={{ flex: 1, font: "var(--t-type-text)", color: "var(--t-ink)" }}>{title}</h2>
        {phase === "running" && <TargetButton size="small" onClick={() => shells.get(name)?.tell({ type: "error", code: "sample", message: "Terminal disconnected" })}>Cut off</TargetButton>}
        {phase === "closed" && <TargetButton size="small" onClick={again}>Connect again</TargetButton>}
      </div>
      <div style={{ display: "flex", width, maxWidth: "100%", height: "24rem", overflow: "hidden", resize: "both", boxShadow: "inset 0 0 0 1px var(--t-hairline)" }}>
        <TargetPanel title="pay-gateway" mode="fill" actions={<TargetIconButton aria-label="Clear" onClick={() => input.current?.clear()}><Eraser /></TargetIconButton>}>
          <TargetTerminal id={start === "opening" || shut ? null : name} buffer={request.buffer} requestSeq={request.seq} opening={phase === "opening"} onInputReady={ready} dispatch={dispatch} />
        </TargetPanel>
      </div>
    </section>
  );
}

/** Every case of the terminal part, with sample shells. */
export function TerminalPart() {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: "2rem" }}>
      <Sample name="narrow" title="In the right column" width="23rem" start="shell" />
      <Sample name="wide" title="In a wide column" width="50rem" start="shell" />
      <Sample name="opening" title="On its way" width="23rem" start="opening" />
      <Sample name="gone" title="Gone, with nothing left to show" width="23rem" start="gone" />
    </div>
  );
}
