# Full-pipeline smooth streaming text rendering

> Snapshot: 2026-11-30 (commit `20c3f373`)

### Plan review and decisions

- **Files to review.**
  - [docs/streaming-rendering-design.md](streaming-rendering-design.md): End-to-end streaming bottleneck measurements, candidate comparison, performance bounds, and acceptance plan.
  - [src/shared/api.ts](../src/shared/api.ts): Adds the `session.stream` ephemeral delta frame variant to `WsServerMessage`.
  - [src/shared/limits.ts](../src/shared/limits.ts): Defines cross-layer streaming coalescing, frame-size, and active-buffer caps.
  - [src/daemon/ledger/stream-channel.ts](../src/daemon/ledger/stream-channel.ts): Typed skeleton for the daemon ephemeral delta publisher outside `ChangeLog`.
  - [src/web/limits.ts](../src/web/limits.ts): Defines web-only pacing, syntax-highlight throttling, fade duration, and stream-store bounds.
  - [src/web/stream-store.ts](../src/web/stream-store.ts): Typed skeleton for the per-conversation live stream store isolated from `HubState`.
  - [src/web/stream-pacer.ts](../src/web/stream-pacer.ts): Typed skeleton for the frame-synchronized grapheme reveal pacer with `prefers-reduced-motion` bypass.
  - [src/web/streaming-markdown.ts](../src/web/streaming-markdown.ts): Typed skeleton for incremental top-level Markdown block splitting, active-tail syntax stabilization, and starvation-proof code highlight scheduling.
  - [src/web/stick-scroll.ts](../src/web/stick-scroll.ts): Typed skeleton for non-fighting upward scroll disengagement and frame-coalesced bottom pinning.
  - [src/daemon/ledger/stream-channel.acceptance.test.ts](../src/daemon/ledger/stream-channel.acceptance.test.ts): Runnable daemon acceptance and unchanged-rule regression tests using a real SQLite ledger.
  - [src/web/streaming-rendering.acceptance.test.tsx](../src/web/streaming-rendering.acceptance.test.tsx): Runnable frontend acceptance and unchanged-rule regression tests using `FakeApi`, `FakeWebSocket`, and real `App` rendering.
- **Decisions needed.**
  1. **User-visible streaming cadence, fade-in transition, and motion-budget update (`docs/ui-standard.md` Section 14).** The recommended architecture replaces 70ms raw block jumps (~14 FPS) with a 60 FPS `requestAnimationFrame` grapheme pacer (adaptive ~130ms burst smoothing, 65ms finish drain) paired with a one-shot 110ms compositor-only opacity fade (`0.15 -> 1`) on the active tail, snapping immediately with zero animation under `prefers-reduced-motion: reduce`. Because `docs/ui-standard.md` Section 14 currently states that motion runs once in CSS with no per-frame JavaScript, implementing this design requires adding a bounded exception in Section 14 strictly for visible active text streams.
     - **Option A (Recommended):** Enable adaptive rAF grapheme pacing plus the 110ms compositor opacity fade on active streams, with immediate snap under `prefers-reduced-motion: reduce`, and update `docs/ui-standard.md` Section 14 to document this bounded rule.
     - **Option B:** Enable adaptive rAF grapheme pacing at 60 FPS without any opacity fade (still requires the bounded rAF exception in `docs/ui-standard.md` Section 14).
     - **Option C:** Deliver 16ms delta frames and block-memoized Markdown without client-side rAF pacing or fade (eliminates 70ms server stalls and O(N^2) re-parsing, but retains upstream LLM network burst jumps).
     - **Attached prototype evidence:** Side-by-side real-Chromium H.264 MP4 recording and mid-stream screenshots (`01-mid-prose.png`, `02-mid-codeblock.png`, `03-settled.png`) delivered in the Worker report `文件` field.

---

### For Workers and reviewers

### 1. User goal

Verbatim user request:

> 「流式吐字不流畅，和claude desktop比起来差很多，要顶级丝滑感」
>
> 「这两个需求还是走完整流程」

Intended outcome: Make live agent text streaming in Bellwood feel as smooth and responsive as top-tier desktop chat clients, with 60 FPS frame-paced character reveal, stable Markdown and live code highlighting, zero scroll fighting on long replies, and low main-thread and network overhead across all eight vendors and all three desktop platforms.

### 2. Current state and history

#### Original structure and history

Live text streaming was added in commit `4fb6c8b2` (2026-11-11) and hardened for stop/delete cleanup in `acd2840d` (2026-11-11). Commit `f52e5e95` (2026-11-23) later added selector `WeakMap` memoization and `DeviceHub` frame burst coalescing (`WS_BURST_FRAME_LIMIT = 8`, `WS_FRAME_BUDGET_MS = 16`) to stop WebSocket traffic from starving typing in the composer.

The original implementation attached live preview text to `SessionState.streamingText` on the existing `session.status` event (`src/daemon/ledger/sessions.ts:264, 419-495`). Three premises held at that time:

1. Reusing `session.status` avoided adding a new WebSocket frame type.
2. Throttling `session.status` to `STREAMING_TEXT_THROTTLE_MS = 70` (`src/shared/limits.ts:34`) kept SQLite idle and limited browser re-renders.
3. Passing the growing `liveText` string straight to `<Markdown text={liveText} />` (`src/web/components/Messages.tsx:294`) was fast enough for short replies.

All three premises fail when users expect 60 Hz or 120 Hz smooth streaming on long Markdown and code replies. The structure itself causes the staircase jumps, wire amplification, main-thread spikes, and code-block flicker, even though the individual functions are clean and well-tested.

#### Core concepts

Every piece of state in the current streaming path, its writer, and its lifecycle:

- **Vendor delta emission (all 8 vendors, immediate, unthrottled):**
  - Claude (`src/vendors/claude/protocol.ts:144-209, 281`) passes `--include-partial-messages` and emits `agent.text_delta` per `content_block_delta`.
  - Codex (`src/vendors/codex/notifications.ts:71-73, 175-188`) emits `agent.text_delta` per `item/agentMessage/delta`.
  - Pi (`src/vendors/pi/events.ts:131-144`) emits `agent.text_delta` per `message_update` `text_delta`.
  - Five ACP vendors (`agy`, `cursor`, `deepseek`, `kimi`, `opencode`) share `src/vendors/_common/acp/turn-stream.ts:79-117, 307-312` and emit `agent.text_delta` per `agent_message_chunk`.
- **Daemon in-memory live state (`LiveSession` in `src/daemon/ledger/sessions.ts:34-51`):** Single writer is `createLedgerSessions`. Stores `streamingText` (capped at `MAX_STREAMING_TEXT_CHARS = 16_000`) and `streamThrottles` (`Map<SessionId, { lastFlushedAt, timer }>`). Cleared atomically when `agent.text` commits (`src/daemon/ledger/messages.ts:442`), a tool starts (`messages.ts:458`), a turn ends (`messages.ts:530`), the session exits (`messages.ts:493`), or the ledger closes (`sessions.ts:219`).
- **Daemon change ring buffer (`ChangeLog` in `src/daemon/ledger/change-log.ts:13-34`):** Fixed ring buffer of `CHANGE_BUFFER_SIZE = 1000` (`src/shared/limits.ts:48`) for durable replay on WebSocket reconnect. Currently every 70ms `session.status` streaming flush appends a full copy of `SessionState` (including up to 16,000 chars of `streamingText`) into `ChangeLog` (`src/daemon/ledger/sessions.ts:322` -> `context.ts:178`).
- **WebSocket server (`src/daemon/ui-server/routes-ws.ts:41-48`) and Mesh proxy (`src/daemon/peers/proxy.ts:232-234`):** `routes-ws.ts` serializes every `Change` with `JSON.stringify(message)` per connected client; `proxy.ts` forwards frames byte-for-byte over mTLS or the E2EE relay.
- **Feishu outbound projection (`src/daemon/feishu/outbound.ts:47-55`, `stream.ts:192-200`):** Reads `streamingText` from `session.status` and throttles its own CardKit updates to `FEISHU_STREAM_FLUSH_MS = 300`.
- **Frontend state (`DeviceHub` in `src/web/device-hub.ts:151-222`, `HubState` in `src/web/state.ts:86-111, 358-368, 416-417`):** Every `session.status` creates a new `sessions` array, a new `HubState`, and a new `DevicesSnapshot`, waking `App` (`src/web/App.tsx:318`), `useShellModel` (`src/web/shell-model.ts:131-568`), `WorkbenchSurfaces`, `Conversation`, `MessageList`, and `TurnView`.
- **Markdown and code rendering (`src/web/components/Markdown.tsx:174-194`, `CodeBlock.tsx:27-50, 106-136`):** Re-parses the full string through `react-markdown` plus 6 remark plugins on every update. `CodeBlock` runs a `120ms` trailing debounce (`HIGHLIGHT_DEBOUNCE_MS = 120`) and splices new tail text into `done.html` for `dangerouslySetInnerHTML`, tearing down and replacing the full `<pre><code>` DOM subtree on every tick.
- **Scroll anchoring (`src/web/useStickToBottom.ts:38-75`):** `ResizeObserver` synchronously writes `el.scrollTop = el.scrollHeight` on every height change. Upward user intent is detected only from `el.scrollTop < lastTop.current - 1` inside `onScroll`, which races with downward content growth in the same frame.

**Missing concepts:**
1. An ephemeral **incremental delta stream channel** (`session.stream`) distinct from durable replayable `Change` records.
2. A **per-conversation frontend live stream store** outside `HubState` so streaming frames do not re-run shell hooks and selectors.
3. A **frame-synchronized adaptive grapheme pacer** to smooth irregular network and vendor bursts onto the display refresh clock.
4. **Top-level incremental Markdown block memoization** plus a **starvation-proof split-tail code block** so per-frame render cost stays O(1) in document length.

#### Verified evidence

All measurements below were captured on commit `20c3f373` on macOS arm64 using Node 24.21.0, real SQLite `createLedger`, production `vite build`, and headless Chromium (`chromium-1255`) via Playwright:

1. **70ms hard daemon throttle caps visual cadence to 14 Hz (`[Measured]`):**
   - Source: `src/shared/limits.ts:34` (`STREAMING_TEXT_THROTTLE_MS = 70`), `src/daemon/ledger/sessions.ts:468-494`.
   - Daemon measurement on a 5,422-char mixed Chinese/English document (226 input chunks at 15ms intervals): flushed 52 `session.status` frames with median interval `70.7ms`, p95 `71.9ms`, dumping `96` chars (p50) to `120` chars (p95/max) per frame.
   - Real-Chromium measurement on `src/web/bench/message-list.tsx` with 200 history messages: effective visual rate `14.0 FPS`, visual interval p50 `66.9ms`, p95 `84.3ms`, max `88.8ms`, median single-frame jump `55` chars (p95 `110` chars, max `112` chars).
2. **O(N^2) wire amplification, SQLite reads, and ChangeLog eviction (`[Measured]`):**
   - Source: `src/daemon/ledger/sessions.ts:315-323, 461` (`flushNow` calls `safeGetSession(sessionId)` on SQLite every tick, `JSON.stringify` for dedupe, then `emitChange`), `src/daemon/ledger/change-log.ts:20-25`, `src/daemon/ui-server/routes-ws.ts:43`.
   - Measured on the 5,422-char doc (`10,498` raw UTF-8 bytes): `269,941` WebSocket wire bytes transmitted (**25.7x amplification**), consuming `52` of `1,000` `ChangeLog` entries for one short reply. At `MAX_STREAMING_TEXT_CHARS = 16,000` over 200 ticks, cumulative wire bytes scale quadratically to `> 1.6 MB` (**> 100x amplification**).
3. **O(N) per-frame Markdown re-parse breaks 60/120 Hz budgets on long replies (`[Measured]`):**
   - Source: `src/web/components/Markdown.tsx:181-188`, `src/web/components/Messages.tsx:294`.
   - Measured in production Chromium using `flushSync` across 30 incremental appends at increasing lengths (headings, GFM tables, CJK bold/code, TypeScript code blocks):

| Document size | Current full `ReactMarkdown` (p50 / p95 / max) | Proposed block-memoized `Markdown` (p50 / p95 / max) | Speedup (p50) |
| --- | --- | --- | --- |
| 672 chars (~1 KB) | 0.90 ms / 2.10 ms / 2.90 ms | 0.20 ms / 0.40 ms / 0.50 ms | 4.5x |
| 2,658 chars (~4 KB) | 2.70 ms / 3.00 ms / 3.10 ms | 0.10 ms / 0.20 ms / 0.60 ms | 27x |
| 5,313 chars (~8 KB) | 4.60 ms / 5.60 ms / 6.10 ms | 0.10 ms / 0.30 ms / 0.40 ms | 46x |
| 10,625 chars (~16 KB UTF-8) | 9.00 ms / 10.10 ms / 11.80 ms | 0.20 ms / 0.40 ms / 0.70 ms | 45x |

   - At 10.6K chars, current full-document parsing consumes `9.0-11.8 ms` of JS alone before browser layout and paint (`paintP95 = 19.4 ms`, `paintMax = 23.7 ms` in the 200-message baseline benchmark), exceeding the `16.67 ms` 60 Hz frame budget and the `8.33 ms` 120 Hz budget.
4. **CodeBlock debounce starvation at 60 FPS and innerHTML thrashing (`[Measured]`):**
   - Source: `src/web/components/CodeBlock.tsx:27-50` (`HIGHLIGHT_DEBOUNCE_MS = 120`, `done.html.replace(...)`).
   - Observed directly in our first real-Chromium prototype screenshot (`02-mid-codeblock.png`): when text updates every `16.7ms`, the `120ms` trailing `setTimeout` cancels on every frame and **never highlights once until streaming finishes**. Furthermore, when highlighted HTML exists, line 49 builds a new HTML string on every tick, causing `dangerouslySetInnerHTML` to destroy and recreate all syntax spans on every frame.
   - Replacing trailing debounce with a leading plus `160ms` throttled refresh and a split sibling tail `<pre>` restored live syntax highlighting at 60 FPS and eliminated per-frame DOM replacement of highlighted lines (verified in the second `02-mid-codeblock.png` capture).
5. **Shell re-render fan-out and scroll-fighting risk (`[Inferred]` from source, `[Measured]` blast-radius structure):**
   - Source: `src/web/device-hub.ts:154-222`, `src/web/shell-model.ts:131-568`, `src/web/components/MessageList.tsx:108-226`, `src/web/useMessageEnter.ts:53, 84` (no dependency array, runs every render), `src/web/useStickToBottom.ts:42-44, 69-72`.
   - Every streaming frame mutates `HubState.sessions`, re-executing `useShellModel`, `MessageList`, `useMessageEnter`, and `ResizeObserver` synchronous `scrollTop = scrollHeight`.

### 3. Reference designs and approach comparison

#### Reference products and open-source projects

1. **Claude Desktop (Anthropic):** Streams small incremental deltas over IPC without resending accumulated text, smooths bursty token arrivals onto display frames with subtle opacity fade-in on fresh text, renders completed Markdown blocks stably without disturbing earlier code blocks, and disengages bottom scroll immediately on upward wheel or touch gestures.
2. **Vercel Streamdown (`https://github.com/vercel/streamdown`):** Splits streaming Markdown into top-level blocks via a lexer pass so completed blocks stay memoized (`O(1)` per frame) while only the active tail block re-parses, and applies incomplete-token completion on the tail so unclosed `**bold`, `` `code ``, and links do not flash raw Markdown markers mid-stream.
3. **Cherry Studio (`https://github.com/CherryHQ/cherry-studio`) and Open WebUI (`https://github.com/open-webui/open-webui`):** Decouple incoming SSE/WebSocket chunks from React render commits using a frame-aligned reveal buffer, isolate live streaming state from the conversation list store so sidebars and composers never re-render, and fall back to immediate rendering when reduced motion is preferred.

#### Candidate designs

| Dimension | Candidate A: Lower throttle in place (Patch) | Candidate B: Decoupled delta stream + rAF pacer + block Markdown (Recommended) | Candidate C: Web Worker / custom incremental Markdown AST engine (Foundation rebuild) |
| --- | --- | --- | --- |
| Wire protocol & daemon | Keep `streamingText` in `session.status`; drop `STREAMING_TEXT_THROTTLE_MS` from 70ms to 16ms | New ephemeral `session.stream` delta frame (`WsServerMessage`); 16ms coalesce; zero `ChangeLog` writes; Feishu subscribes directly | Same delta protocol as B, plus Worker message serialization |
| Wire bandwidth (10KB reply) | ~1.1 MB (110x amplification) | Linear in text bytes and frame count | Linear in text bytes and frame count |
| ChangeLog eviction risk | High (4.3x worse: 250+ entries per reply) | Zero (`session.stream` bypasses `ChangeLog`) | Zero |
| Burst smoothing ("staircase") | None; raw network bursts dump 40-390 chars at once (`jumpCharsMax = 1066` in naive 16ms stress test) | Adaptive rAF grapheme pacer (`p50 = 4 chars`, `stddev = 0.1ms` on 60Hz stress, `48-60 FPS`) | Same as B |
| Long-reply parse cost (10.6KB) | 9.0ms p50 / 11.8ms max per frame (exceeds 16.6ms with layout+paint) | 0.20ms p50 / 0.40ms p95 (`O(1)` tail-only re-parse) | ~0.5ms main thread + Worker IPC latency |
| CodeBlock highlighting at 60 FPS | Starves 120ms debounce completely; innerHTML replaced every frame | Leading + 160ms throttled refresh + memoized HTML + sibling tail `<pre>` | Custom syntax DOM patcher |
| React shell re-renders per frame | Full `App` -> `useShellModel` -> `MessageList` every 16ms | Zero outside the single leaf `<StreamingMarkdown>` | Zero outside leaf |
| Compatibility with Bellwood `Markdown.tsx` | Keeps plugins, fails perf | Reuses exact `react-markdown`, `remark-cjk-friendly`, `remarkChartBlocks`, `SentFileView`, `ChartBlock` | Rewrites custom React component bridge (`SentFileView`, `ChartBlock`, `FilePreview`) |
| New npm dependencies | 0 | 0 | 1+ or multi-thousand-line parser |

**Recommendation: Candidate B.** Candidate A makes network amplification and `ChangeLog` eviction 4.3x worse while starving `CodeBlock` highlighting and dropping frames on long replies. Candidate C adds major complexity and breaks Bellwood's custom React Markdown plugins (`SentFileView`, `ChartBlock`, `remark-cjk-friendly`) for zero measurable gain, because Candidate B already reduces 10.6 KB Markdown render time to `0.20 ms` p50 (`0.40 ms` p95).

#### Production implementation measurements

Both ledgers received the same 5,422-character Markdown fixture (10,494 original UTF-8 bytes) in 226 chunks of 24 characters every 15 ms. The SQLite test fixture advanced its timer in 1 ms increments. The table includes the transition to the text step, up to the last preview flush, before message commit. JSON overhead includes string escaping. Frame headers are unmasked, uncompressed server-to-browser WebSocket headers. Counts exclude TCP, TLS and mesh encryption.

| Bytes or events per reply | Previous | Implemented |
| --- | ---: | ---: |
| Original UTF-8 body | 10,494 | 10,494 |
| Text transmitted across frames | 266,482 | 10,494 |
| JSON overhead | 25,439 | 21,872 |
| WebSocket frame headers | 200 | 738 |
| Total WebSocket bytes | 292,121 | 33,104 |
| Frames | 50 | 213 |
| Durable status entries | 50 | 1 |
| Ephemeral deltas recorded in the durable log | N/A | 0 |

The same input used 8.82 times fewer wire bytes. Total wire bytes were 27.84 and 3.15 times the original body. The earlier 2.1 estimate assumed two input chunks in almost every frame. On this trace the 15 ms arrival clock and the 16 ms flush clock usually put one chunk in a frame. The single durable status transition carries the writing step. The text travels exclusively on the ephemeral channel.

Production Vite builds replayed the ledger traces over local WebSockets into the real conversation list in headless Chromium at 1280 by 800 with 200 historical messages. Five alternating runs per side sampled the live article's text once per display frame and checked for the final sentence. Recording and React profiling ran separately.

| Median per run | Previous | Implemented |
| --- | ---: | ---: |
| Visible updates per second | 14.14 | 58.57 |
| p95 interval between visible updates | 83.4 ms | 16.8 ms |
| Interval standard deviation | 9.24 ms | 5.81 ms |
| p95 change in visible text length | 120 | 30 |
| Main-thread task time for the reply | 263.91 ms | 388.20 ms |
| p95 React render duration (two profiling runs) | 3.05 ms | 0.65 ms |
| Largest gap below the pinned viewport | 211 px | 0 px |

Effective cadence ranged from 14.07 to 14.14 before and 58.57 to 58.86 after. Neither side recorded a display callback interval above 25 ms. Rendering more frequently increased total main-thread work while shortening individual updates. At 1280, 960 and 390 px widths, scrolling up held the viewport within 0 px as more text arrived. Clicking the bottom button restored a 0 px gap. The reduced-motion run had zero live reply animations.

#### Side-by-side Chromium prototype measurements (Candidate A vs B vs Current)

Measured on the same bursty SSE/ACP arrival traces in headless Chromium (`1280x720` / `1280x800`, production `vite build`):

| Scenario & metric | Current (70ms + full MD) | Naive 16ms patch (Candidate A) | Proposed (Candidate B) | Proposed (`prefers-reduced-motion: reduce`) |
| --- | --- | --- | --- | --- |
| Demo bursty prose+table+code (1,118 chars): Effective FPS | 9.4 FPS | N/A | 43.0-49.1 FPS | 14.6 FPS (snaps on arrival) |
| Demo: Visual interval p50 / p95 / stddev | 67.9 / 199.9 / 76.2 ms | N/A | 16.7 / 66.7 / 15.2 ms | 33.3 / 200.0 / 68.9 ms |
| Demo: Single-frame char jump p50 / p95 | 16 / 44 chars | N/A | 4 / 6-7 chars | 7 / 44 chars |
| Stress multi-section (12,474 chars): Effective FPS | 18.6 FPS | 56.5-63.5 FPS | 59.4-60.0 FPS | Immediate snap |
| Stress: Visual interval p50 / p95 / stddev | 67.0 / 83.3 / 54.7 ms | 16.6 / 17.6 / 4.1 ms (max 395.8ms burst) | 16.7 / 16.7 / 0.1 ms | Arrival-bound |
| Stress: Single-frame char jump p50 / p95 / max | 194 / 210 / 1,020 chars | 47 / 60 / 1,066 chars | 46 / 48 / 91 chars | Arrival-bound |
| Markdown parse+commit at 10,625 chars (p50 / p95 / max) | 9.00 / 10.10 / 11.80 ms | 9.00 / 10.10 / 11.80 ms | 0.20 / 0.40 / 0.70 ms | 0.20 / 0.40 / 0.70 ms |
| Live Shiki highlight during 60 FPS code stream | Works at 14 FPS (innerHTML thrash) | Starved (0 highlights until done) | Live every 160ms, zero innerHTML thrash | Live every 160ms |

#### Extend existing concepts

Before proposing new structures, we evaluated extending the existing containers:

1. **Why we cannot keep streaming deltas inside `ChangeLog` and `session.status`:**
   - `src/daemon/ledger/change-log.ts:20-25` bounds `ChangeLog` to `CHANGE_BUFFER_SIZE = 1000` entries and forces a full HTTP `resync` (`change-log.ts:30`) whenever a reconnecting client's cursor falls behind `oldest.seq - 1`. At 60 Hz (`16ms` coalescing), two concurrent streaming sessions produce 125 `Change` entries per second and evict the entire replay ring buffer in 8 seconds, breaking incremental reconnect recovery (`docs/change-stream-recovery-design.md`).
   - `src/daemon/ledger/sessions.ts:264, 319-322` embeds the entire `streamingText` in `SessionState` and runs `JSON.stringify` twice per flush, causing O(N^2) wire amplification over both local WebSockets and the E2EE mesh relay (`RELAY_ACCOUNT_DAILY_BYTES` in `src/shared/limits.ts:698`).
   - Therefore, we extend `WsServerMessage` (`src/shared/api.ts:439`), which already carries non-`ChangeLog` control variants (`ResyncMessage | AccountUpdatedMessage`), with a named ephemeral variant `SessionStreamDeltaMessage` (`type: "session.stream"`). `StateSnapshot.sessions[].streamingText` remains intact for initial load and `resync` hydration.
2. **Why we isolate live streaming text from `HubState.sessions`:**
   - `src/web/device-hub.ts:154-222` notifies `DevicesStore` on every `HubState` replacement, which re-runs `App` and `useShellModel` (`src/web/shell-model.ts:131-568`). Keeping high-frequency 60 Hz text deltas inside `HubState.sessions` forces full-shell React reconciliation on every animation frame, violating the blast-radius isolation guarantee in `src/web/streaming.test.tsx`.
   - Therefore, `DeviceHub` owns one bounded `LiveStreamStore` alongside `store: StoreApi<HubState>` (single owner per device, same lifecycle `start()` / `dispose()` / `installSnapshot()`).
3. **Why we extend `Markdown.tsx` and `CodeBlock.tsx` in place rather than creating parallel Markdown renderers:**
   - Completed messages and live streaming messages share the exact same remark plugin chain, typography, `SentFileView`, `ChartBlock`, and `CodeBlock` chrome (`src/web/components/Markdown.tsx:170-194`). Adding an optional `streaming?: boolean` mode to `Markdown` (backed by `splitMarkdownBlocks` + `stabilizeStreamingTail`) keeps one Markdown renderer across the whole workbench.

#### Model boundaries

- **Wire protocol (`src/shared/api.ts`):** `SessionStreamDeltaMessage` is a discriminated union member on `WsServerMessage` with explicit `mode: "reset" | "append" | "clear"`, `sessionId`, `conversationId`, `streamSeq` (monotonic integer per session), and optional `delta`. `mode: "clear"` carries no `delta`; `"reset"` replaces the buffer atomically; `"append"` appends only if `streamSeq > currentSeq`.
- **Daemon stream publisher (`src/daemon/ledger/stream-channel.ts`):** Single writer inside the ledger. Owns coalescing timers, `MAX_STREAMING_TEXT_CHARS` truncation, `STREAMING_DELTA_MAX_CHARS_PER_FRAME` chunking, and per-session `streamSeq`. Emits to both `routes-ws.ts` and Feishu outbound projection via one `onStream` subscription.
- **Frontend stream pipeline (`stream-store.ts`, `stream-pacer.ts`, `streaming-markdown.ts`, `stick-scroll.ts`):** Each module has a narrow typed contract with zero `any`, pure testable core functions, and no shared mutable closures across files.

#### Design red flags

Checked against `.agents/skills/architect/references/design-red-flags.md`:

- **Shallow module:** Avoided. `StreamChannel`, `LiveStreamStore`, `StreamPacer`, and `splitMarkdownBlocks` each encapsulate real policy (coalescing, bounds, grapheme boundaries, fence tracking, debounce starvation protection) behind small 3-to-5-method interfaces.
- **Information leakage:** Avoided. `routes-ws.ts` and `DeviceHub` exchange only the typed `SessionStreamDeltaMessage`; remark plugin internals, fence state, and EWMA velocity stay private to their owning modules.
- **Temporal decomposition:** Avoided. `StreamChannel` owns buffering, capping, sequencing, coalescing, and cancellation together rather than scattering stream timer cleanup across `sessions.ts` and `messages.ts`.
- **Pass-through method:** Avoided. Each boundary adds distinct policy (wire framing, conversation isolation, frame pacing, block memoization).
- **Split ownership:** Avoided. Daemon `StreamChannel` is the sole writer of live stream state on the server; `DeviceHub.streams` (`LiveStreamStore`) is the sole writer on the client.
- **Two ways to do one task:** Addressed cleanly. During implementation, `session.status` stops carrying live streaming deltas on the local daemon (keeping `StateSnapshot.sessions[].streamingText` only for snapshot hydration and reading legacy `session.status.streamingText` in `LiveStreamStore` solely for backward compatibility with older remote mesh daemons). Section 6 lists every superseded path for deletion in the implementation PR.
- **Importable internals:** Avoided. Only public contracts and pure functions are exported; internal timer maps and parser states stay module-private.
- **Hand-synced list:** Avoided. All 8 vendors funnel through the single `agent.text_delta` `DriverEvent` type into `StreamChannel`.

### 4. Performance and bounds

All four `AGENTS.md` cache and state bound rules apply:

1. **Invalidation:** `StreamChannel` clears per-session buffers and cancels coalescing timers immediately on `agent.text`, `agent.tool`, `turn.ended`, `session.exited`, `context.compacted`, stop, session deletion, and `ledger.close()`. `LiveStreamStore` clears a conversation's stream entry immediately on `session.stream` (`mode: "clear"`), `message.created` (agent), `messageRewind`, `pendingRewind`, `session.status` returning `idle`/`ended`, `resync` snapshot replacement, and `DeviceHub.dispose()`. No failed lookups are cached.
2. **Upper bounds (one-month sizing: 300 finished Workers, 30,000 messages, 50,000 step logs):**
   - Active streams exist only for currently generating sessions (at most ~20 PMs + ~12 concurrent Workers = ~32 simultaneous streams). Capping both daemon `StreamChannel` and web `LiveStreamStore` at `64` active entries bounds worst-case memory to `64 * 16,000 * 2 bytes ≈ 2 MB` across a full month of continuous uptime, regardless of how many finished Workers (300+) or messages (30,000+) accumulate.
   - `ChangeLog` ring buffer (`1,000` entries) no longer stores streaming text frames at all, preserving 100% of its capacity for durable changes.
   - Block-memoized Markdown renders only the active tail block (`O(1)` per frame, `0.1-0.4 ms` even at `16,000` chars).
3. **Stable front-end references:** `LiveStreamStore.getSnapshot(conversationId)` returns the exact same `LiveStreamEntry` object reference (or shared `EMPTY_STREAM_ENTRY` sentinel) whenever that conversation's stream did not change. `HubState`, `DevicesSnapshot`, `workersOf`, `listConversations`, `quotaUsage`, and `fleetRouterView` are completely untouched by `session.stream` frames, guaranteeing `===` reference stability and zero re-renders of `App`, `ProjectList`, `ActiveTab`, `DraftComposer`, and historical `TurnView`s.
4. **Measured verification:** Before-and-after benchmarks run via `scripts/bench-message-list.ts` plus the real-Chromium streaming harness measuring FPS, p95 frame gap, p50/p95 char jump, React parse+commit ms at 1KB/4KB/8KB/16KB, WS wire bytes, and `ChangeLog` entries consumed.

#### New constants in `src/shared/limits.ts` and `src/web/limits.ts`

| File | Constant | Value | One-month sizing and rationale |
| --- | --- | --- | --- |
| `src/shared/limits.ts` | `STREAMING_DELTA_COALESCE_MS` | `16` | Coalesces bursts within one 60 Hz frame (`16ms`) after an immediate 0ms first chunk; replaces 70ms hard throttle. |
| `src/shared/limits.ts` | `STREAMING_DELTA_MAX_CHARS_PER_FRAME` | `4_096` | Caps any single `session.stream` WebSocket frame below `16 KB` UTF-8 so one burst never stalls the relay or JSON parser. |
| `src/shared/limits.ts` | `MAX_ACTIVE_STREAM_BUFFERS` | `64` | Bounds in-memory per-session buffers and timers (2x peak concurrent PM + Worker streams; worst case `~2 MB` RAM at `16,000` chars each). |
| `src/web/limits.ts` | `STREAM_PACER_DRAIN_MS` | `130` | Target adaptive catch-up window while streaming is active; spreads 100-200ms network bursts smoothly over ~8 display frames without trailing lag. |
| `src/web/limits.ts` | `STREAM_PACER_FLUSH_MS` | `65` | Tighter drain window once the stream finishes or nears commit so text settles cleanly in `<= 4` frames. |
| `src/web/limits.ts` | `STREAM_PACER_MAX_DT_MS` | `50` | Clamps `requestAnimationFrame` `dt` after a tab hitch or sleep so pacing never dumps an unbounded chunk. |
| `src/web/limits.ts` | `STREAM_PACER_MIN_CHARS_PER_MS` | `0.06` | Floor rate (`~1` grapheme per 16.7ms frame) so slow token trickles keep advancing smoothly without stalling. |
| `src/web/limits.ts` | `STREAM_CODE_HIGHLIGHT_THROTTLE_MS` | `160` | Leading + throttled Shiki refresh interval (~6 Hz) that stays live under 60 FPS streaming without starving or burning CPU. |
| `src/web/limits.ts` | `STREAM_REVEAL_FADE_MS` | `110` | One-shot compositor-only opacity fade duration (`<= 700ms` motion budget, `0ms` under `prefers-reduced-motion: reduce`). |
| `src/web/limits.ts` | `STREAM_STORE_MAX_CONVERSATIONS` | `64` | Bounds frontend per-conversation live stream entries in `LiveStreamStore` (matches `MAX_ACTIVE_STREAM_BUFFERS`). |

### 5. Cross-vendor and cross-platform unification

- **Cross-vendor (all 8 vendors in `src/shared/vendors.ts`):**
  - `claude` (`src/vendors/claude/protocol.ts`), `codex` (`src/vendors/codex/notifications.ts`), `pi` (`src/vendors/pi/events.ts`), and all five ACP vendors (`agy`, `cursor`, `deepseek`, `kimi`, `opencode` via `src/vendors/_common/acp/turn-stream.ts`) already normalize live text deltas into one shared `AgentTextDeltaEvent` (`type: "agent.text_delta"`).
  - None of the 8 vendor drivers need protocol changes or prompt changes. Prompt-cache prefix stability is 100% untouched.
  - **Single file for a future vendor:** A future vendor only implements `src/vendors/<vendor>/driver.ts` emitting `agent.text_delta` events on the existing `Driver` interface; it automatically inherits daemon coalescing, `session.stream` WebSocket delivery, Feishu streaming, rAF pacing, and block-memoized Markdown.
- **Cross-platform (macOS, Windows, Linux):**
  - Daemon `StreamChannel` uses pure Node timers (`setTimeout` / `clearTimeout`) with zero OS-specific APIs and does not touch `src/daemon/platform/index.ts`.
  - Web client runs identically in macOS `WKWebView` (`Bellwood.app`), Windows `WebView2` (Tauri), and desktop/mobile Chromium, Safari, and Firefox.
  - Because macOS `WKWebView` and browsers suspend `requestAnimationFrame` when a tab or window is hidden (`document.visibilityState === "hidden"`), `StreamPacer` listens for `visibilitychange` and snaps immediately to `targetText` while hidden or when returning to foreground.
  - `prefers-reduced-motion: reduce` disables both the rAF pacer (snapping immediately on arrival) and the CSS opacity fade on all three OSes.
  - `Intl.Segmenter` is native on macOS Safari/WKWebView 15.4+, Windows Edge/WebView2 87+, and Linux Chromium/Firefox 125+, with a deterministic UTF-16 codepoint fallback for older runtimes or test environments.

### 6. Deletions

During implementation, delete every superseded streaming path in the same PR so old and new paths never coexist:

- Delete `STREAMING_TEXT_THROTTLE_MS` (`70ms`) from `src/shared/limits.ts` and remove all references after migrating `src/daemon/ledger/streaming.test.ts` to `STREAMING_DELTA_COALESCE_MS`.
- Delete `streamThrottles`, `cancelStreamTimer`, and the 70ms full-state `flushSessionStatusNow` streaming throttle path from `src/daemon/ledger/sessions.ts` (delegating entirely to `StreamChannel`).
- Stop emitting `streamingText` on hot `session.status` updates in `src/daemon/ledger/sessions.ts` (keep `streamingText` on `StateSnapshot.sessions` for initial hydration and reconnect recovery only).
- Delete `HIGHLIGHT_DEBOUNCE_MS` trailing debounce and the per-frame `done.html.replace(...)` innerHTML string splice in `src/web/components/CodeBlock.tsx`, replacing them with `planCodeHighlightRefresh` and the memoized HTML plus sibling tail `<pre>` structure.
- Delete `streamingText` prop threading through `Conversation.tsx` -> `MessageList.tsx` -> `TurnView` once the leaf streaming component subscribes directly to `DeviceHub.streams` (retaining `streamingText` override support only where standalone test/bench harnesses like `src/web/bench/message-list.tsx` pass explicit props, or migrating `bench/message-list.tsx` to the same stream store).

### 7. Skeleton files

- `docs/streaming-rendering-design.md`: Full-pipeline streaming audit, benchmark evidence, reference comparison, bounds, and acceptance plan.
- `docs/README.md`: Indexes `streaming-rendering-design.md` under Standards.
- `src/shared/limits.ts`: Adds `STREAMING_DELTA_COALESCE_MS`, `STREAMING_DELTA_MAX_CHARS_PER_FRAME`, and `MAX_ACTIVE_STREAM_BUFFERS`.
- `src/shared/api.ts`: Adds `SessionStreamMode` and `SessionStreamDeltaMessage` to `WsServerMessage`.
- `src/web/device-hub.ts`: Handles the new `session.stream` variant cleanly in `receive()` so type checking passes without altering current runtime behavior.
- `src/daemon/ledger/stream-channel.ts`: Public contract and unimplemented skeleton for daemon ephemeral delta coalescing, sequencing, capping, and atomic clear.
- `src/web/limits.ts`: Adds web-only pacer, code-highlight throttle, reveal-fade, and stream-store cap constants.
- `src/web/stream-store.ts`: Public contract and unimplemented skeleton for the isolated per-conversation live stream store.
- `src/web/stream-pacer.ts`: Public contract and unimplemented skeleton for adaptive rAF grapheme pacing and reduced-motion bypass.
- `src/web/streaming-markdown.ts`: Public contract and unimplemented skeleton for block-memoized Markdown splitting, tail stabilization, and starvation-proof code highlight scheduling.
- `src/web/stick-scroll.ts`: Public contract and unimplemented skeleton for user-intent scroll disengagement and rAF-coalesced bottom scrolling.
- `src/daemon/ledger/stream-channel.acceptance.test.ts`: Real-SQLite acceptance tests (fail against skeleton) and unchanged-rule regression tests (pass on baseline).
- `src/web/streaming-rendering.acceptance.test.tsx`: Real-fixture frontend acceptance tests (fail against skeleton) and unchanged-rule regression tests (pass on baseline).

### 8. Verification plan

#### Acceptance scenarios

1. **Smooth 60 FPS visual reveal and burst smoothing (maps to 「流式吐字不流畅，和claude desktop比起来差很多，要顶级丝滑感」):**
   - **First:** Open a PM conversation and trigger a multi-paragraph reply containing headings, Chinese and English text, a GFM table, and a fenced TypeScript code block delivered in bursty chunks (5 to 45 chars with 16ms to 150ms network pauses).
   - **Next:** Observe the daemon WebSocket stream and the browser display frames over the full response.
   - **User sees:** The first token appears immediately (`<= 16ms` daemon flush); characters flow continuously near 60 FPS with 2 to 8 graphemes per frame instead of 70ms staircase jumps; completed paragraphs and tables stay rock-steady without re-parsing; the streaming code block highlights live without flashing or resetting selection; when `message.created` commits the message, there is zero duplicate text flash and zero `.message-enter` replay.
2. **Reduced motion accessibility (`prefers-reduced-motion: reduce`):**
   - **First:** Enable `prefers-reduced-motion: reduce` in the browser or OS.
   - **Next:** Stream a multi-paragraph reply.
   - **User sees:** Every incoming delta snaps immediately to the latest text with zero `requestAnimationFrame` reveal pacing and zero opacity fade animations.
3. **Two consecutive turns in the same conversation (Category 1):**
   - **First:** Send Turn 1 and let the agent stream a reply to completion (`message.created` + `turn.ended`).
   - **Next:** Immediately send Turn 2 in the same conversation and stream a second reply.
   - **User sees:** Turn 1's stream clears atomically on commit with no stale text bleeding into Turn 2; Turn 2 starts fresh with `mode: "reset"` and strictly advancing `streamSeq`.
4. **Daemon restart mid-operation (Category 2):**
   - **First:** Start streaming a reply so `StreamChannel` holds active text and a pending coalescing timer, then close and reopen the daemon ledger on the same SQLite database mid-stream.
   - **Next:** Reconnect the WebSocket client (`resync`) and resume the interrupted turn.
   - **User sees:** Shutdown cancels every stream timer cleanly with zero post-close emissions; after restart, no orphaned partial `streamingText` remains in `StateSnapshot`, and the resumed turn streams cleanly from scratch.
5. **State or configuration change while work is queued or streaming (Category 3):**
   - **First:** While an agent is actively streaming text, interrupt (`Escape` / Stop), rewind (`messageRewind` / `pendingRewind`), or switch away and back to the conversation (or background the browser tab via `visibilitychange`).
   - **Next:** Observe `StreamChannel`, `LiveStreamStore`, and `StreamPacer`.
   - **User sees:** Stopping or rewinding immediately emits `clear` and discards any delayed deltas; backgrounding snaps the pacer immediately without stalling; returning to the tab shows up-to-date text with zero leaked rAF loops.
6. **Matching `REVIEW.md` rules from `origin/main` (Category 4):**
   - `Async work stops touching the ledger after shutdown starts` (`src/daemon/ledger/**`): `StreamChannel.close()` synchronously clears every pending `setTimeout` and sets a closed flag so no timer callback fires after shutdown starts.
   - `Growing data has a cap in limits.ts` (`src/shared/limits.ts`, `src/web/limits.ts`, `src/daemon/ledger/**`, `src/daemon/ui-server/**`): Every buffer, coalescing map, and frame size uses named constants in `src/shared/limits.ts` (`MAX_ACTIVE_STREAM_BUFFERS`, `STREAMING_DELTA_MAX_CHARS_PER_FRAME`, `MAX_STREAMING_TEXT_CHARS`) and `src/web/limits.ts` (`STREAM_STORE_MAX_CONVERSATIONS`).
   - `Front-end selectors return stable references` (`src/web/device-hub.ts`, `src/web/**/use*.ts`): `session.stream` bypasses `HubState` entirely, keeping every existing selector reference `===` stable; `LiveStreamStore.getSnapshot()` returns stable per-conversation object references.
   - `Interface changes come with a real-browser render` (`src/web/components/**`, `src/web/styles.css`): Verified in real headless Chromium with Playwright H.264 MP4 recording, `pnpm verify`, and `pnpm ui:polish` at desktop (`1280x800`) and narrow (`390px`) viewports.
   - `A rewrite keeps what the old code guaranteed` (`src/web/**`): Preserves zero double-flash on `message.created`, zero `.message-enter` replay, zero re-renders of `DraftComposer`/`ProjectList`/`ActiveTab`/historical turns, `ChartBlock` closed-fence rendering, `SentFileView`, and `LongBrief` clamping.
   - `Tests wait for events, not for time` (`**/*.test.ts`, `**/*.test.tsx`): All acceptance tests use Vitest fake timers or event awaits, zero wall-clock sleeps, and zero wall-clock duration assertions (`src/wall-clock-guard.test.ts`).
   - `A result is matched to its request by an id both carry` (`src/web/**`, `src/daemon/**`): Every `session.stream` frame carries `(sessionId, conversationId, streamSeq)` so stale or out-of-order frames are rejected deterministically by `streamSeq`, never by wall-clock timestamps.
   - `Planned acceptance scenarios cover every requirement and pass real tests` (`**`): Every quoted sentence, rule, and category maps to runnable real-fixture tests and real-environment verification below.
7. **Reopen a closed view with stale cached data (Category 5):**
   - **First:** Disconnect WebSocket or open a conversation with an older `StateSnapshot` containing stale `streamingText` while a fresh `session.stream` or `message.created` lands.
   - **Next:** Complete the snapshot recovery (`resync`).
   - **User sees:** `LiveStreamStore` hydrates from the fresh snapshot cursor without letting an older stale `streamSeq` overwrite newer text or resurrect cleared text after `message.created`.
8. **One-month data volume stress (Category 6):**
   - **First:** Seed 300 finished Workers, 30,000 messages, and 50,000 step logs (200 live messages in the active conversation window) and stream a 16,000-char Markdown+code reply across 64+ sessions over time.
   - **Next:** Measure `StreamChannel` map size, `LiveStreamStore` map size, `ChangeLog` entries consumed, and per-frame Markdown parse time.
   - **User sees:** Buffer maps stay at or under `64` entries, `ChangeLog` consumes `0` streaming entries, wire measurements report body UTF-8 bytes, JSON overhead, framed bytes, and the ratio to the same input on the old path, and per-frame Markdown commit stays `< 2ms` p95 with zero scroll lag.
9. **Corrupt formats, half-written records, older-version data, and abnormal vendor CLI events (Category 7):**
   - **First:** Feed empty deltas, multi-codepoint emoji ZWJ sequences (`👨‍👩‍👧‍👦`), lone UTF-16 surrogates, a single 25,000-char burst exceeding `MAX_STREAMING_TEXT_CHARS`, unclosed nested fences and inline Markdown (`**bold`, `` `code ``, `[link](http`), and legacy remote daemon `session.status.streamingText` frames without `session.stream`.
   - **Next:** Process through `StreamChannel`, `LiveStreamStore`, `StreamPacer`, `splitMarkdownBlocks`, and `stabilizeStreamingTail`.
   - **User sees:** Zero crashes or broken surrogate pairs, clean truncation at `MAX_STREAMING_TEXT_CHARS` codepoints, frame chunking at `STREAMING_DELTA_MAX_CHARS_PER_FRAME`, graceful fallback rendering for older remote daemons, and zero raw syntax flicker.
10. **Cross-vendor coverage and prompt-cache impact (Category 8):**
    - **First:** Stream replies from all 8 registered vendors (`claude`, `agy`, `codex`, `pi`, `deepseek`, `cursor`, `opencode`, `kimi`) through their shared `agent.text_delta` boundary.
    - **Next:** Verify `StreamChannel` emits identical `session.stream` sequences for every vendor.
    - **Prompt-cache impact:** This feature does not modify system prompts, tool or MCP definitions, or prior messages in any vendor session; prompt-cache behavior is unchanged (still verified by regression tests ensuring `agent.text_delta` never writes to SQLite or mutates session preambles).
11. **Cross-platform coverage (Category 9):**
    - **First:** Run unit and integration suites on macOS, Windows, and Linux CI jobs, and verify browser rendering across Chromium and WebKit (`pnpm verify`).
    - **User sees:** Smooth 60 FPS streaming on macOS, Windows, and Linux with identical grapheme handling and reduced-motion compliance.
12. **Cross-entry-point and layout coverage (Category 10):**
    - **First:** Stream in desktop wide (`1280x800`), desktop narrow (`960x560`), mobile touch (`390x844`), a Worker detail panel (`WorkerConversation`), Feishu outbound cards, and a remote computer over the multi-computer mesh proxy.
    - **Next:** Scroll upward with wheel or touch mid-stream, then click the scroll-to-bottom button.
    - **User sees:** Upward scroll immediately disengages auto-follow with zero fighting; clicking scroll-to-bottom re-pins cleanly; Feishu receives streaming updates via the daemon's `onStream` hook within its 300ms CardKit throttle; mesh forwards the same incremental frames, with savings measured against the same input on the old path.
    - **`hub` CLI omission reason:** The `hub` CLI is a synchronous non-streaming command-line tool called by agents and has no streaming text UI surface.

#### Real-environment acceptance plan

- **Web Workbench (desktop wide, desktop narrow, mobile 390px, Worker detail, reduced-motion, scroll-up disengagement):** Run locally with Playwright against an isolated Bellwood daemon in a temporary `AGENT_HUB_HOME`, recording H.264 MP4 videos and start-to-finish screenshot sequences showing 60 FPS smooth reveal, live code highlighting, zero double-flash on commit, upward scroll disengagement, and `prefers-reduced-motion: reduce` instant snap.
- **Real vendor CLI streaming:** Run at least one locally installed and authenticated real vendor CLI (with verified isolated config) against an isolated Bellwood instance to confirm live `agent.text_delta` -> `session.stream` -> browser rendering end-to-end; record any locally unavailable vendor CLI on the testbed or as `not verified` with reason per `docs/review-and-merge.md`.
- **Feishu and multi-computer mesh:** Run on the resident test bench (`pnpm tester`) during the review phase; if the test bench is unavailable in a local sandbox, record the exact scenario and reason as `not verified`.
- **Prompt-cache hard gate:** Not triggered because zero prompt, tool, MCP, or session-message assembly files are modified.

#### Commands and visual checks

- Acceptance and regression tests:
  - `pnpm exec vitest run src/daemon/ledger/stream-channel.acceptance.test.ts src/web/streaming-rendering.acceptance.test.tsx src/daemon/ledger/streaming.test.ts src/web/streaming.test.tsx src/web/selectors-cache.test.ts src/web/web-guard.test.ts src/docs-guard.test.ts src/code-hygiene.test.ts`
- Fast local gate (at implementation completion):
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm test:related`
  - `pnpm verify`
- Performance before/after benchmark:
  - `node scripts/bench-message-list.ts` plus the real-Chromium streaming frame-metrics comparison (recording FPS, p50/p95 interval, p50/p95 char jump, 1KB-16KB Markdown parse+commit ms, WS wire amplification, and `ChangeLog` usage).
- Planned recordings and screenshots:
  - Side-by-side real-Chromium before-vs-after H.264 MP4 (`streaming-comparison-before-after.mp4`) and keyframe screenshots (`01-mid-prose.png`, `02-mid-codeblock.png`, `03-settled.png`).
  - Post-implementation full-workbench Playwright H.264 MP4 recording on an isolated Bellwood instance (desktop `1280x800`, narrow `390x844`, mid-stream scroll-up disengagement, and `prefers-reduced-motion: reduce`).
