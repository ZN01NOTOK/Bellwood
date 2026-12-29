import { render } from "@testing-library/react";
import { useRef } from "react";
import type { CSSProperties } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useGlide, useWorkMark } from "./glide.ts";
import type { Stage } from "./glide.ts";
import type { LogPlace } from "../useMessageLog.ts";

interface Look { readonly isDone: boolean; readonly rowY: number; readonly saidY: number; readonly lineY: number }

const moved = vi.fn<(name: string, frames: Record<string, unknown>, options: KeyframeAnimationOptions) => void>();
const cancelled = vi.fn<(name: string) => void>();
const hold = vi.fn();
const disengage = vi.fn();
const RUNNING: Stage = { line: "a", message: 2, isPlaying: true, news: 0, rev: 1, wasAway: false };
const OVER: Stage = { ...RUNNING, line: null, message: null, isPlaying: false };
const START: Look = { isDone: false, rowY: 10, saidY: 200, lineY: 300 };
const END: Look = { isDone: true, rowY: -40, saidY: 190, lineY: 150 };

function Log({ look, stage, reader = null, owner, activityY }: { look: Look; stage: Stage; reader?: LogPlace | null; owner?: string; activityY?: number }) {
  const logRef = useRef<HTMLDivElement>(null);
  const place = useRef(() => reader);
  const [now, done, late, oldDone] = [useWorkMark("now"), useWorkMark("done"), useWorkMark("late"), useWorkMark("done")];
  useGlide({ activity: { current: owner }, logRef, place, hold, disengage }, stage, { time: "--time", ease: "--ease" });
  return (
    <div ref={logRef} style={{ "--time": "440ms" } as CSSProperties} data-y={0} data-name="log">
      <div>
        <div data-index={0} data-name="old row" data-y={look.rowY}>
          <div ref={oldDone} data-name="old line" data-y={look.rowY} />
          {activityY !== undefined && <div id="earlier" role="region" aria-label="Activity" data-y={activityY} />}
          <div data-message-id={1} data-name="old text" data-y={look.rowY + 30} />
        </div>
        <div data-index={1} data-name="row" data-y={150}>
          {look.isDone && <div ref={done} data-name="done" data-y={look.lineY} />}
          <div data-message-id={2} data-name="text" data-y={look.saidY}>{look.isDone && <div ref={late} data-name="Copy" data-y={260} />}</div>
          {!look.isDone && <div ref={now} data-name="now" data-y={look.lineY}><button type="button">Thinking</button></div>}
        </div>
      </div>
    </div>
  );
}

const finish = (stage: Partial<Stage> = {}) => {
  const view = render(<Log look={START} stage={RUNNING} />);
  view.rerender(<Log look={END} stage={{ ...OVER, ...stage }} />);
  return view.container;
};

beforeEach(() => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return DOMRect.fromRect({ y: Number(this.dataset.y ?? 0), width: 600, height: this.dataset.name === "log" ? 500 : 20 });
  });
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value(this: HTMLElement, frames: Record<string, unknown>, options: KeyframeAnimationOptions) {
      const name = this.dataset.name!;
      moved(name, frames, options);
      return { cancel: () => cancelled(name) } as unknown as Animation;
    },
  });
});
afterEach(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const waysOf = (name: string) => moved.mock.calls.filter(([n]) => n === name).map(([, frames]) => frames);

it("takes the line under the work away at once, moves the text, and then fades in the line over it in its place", () => {
  const container = finish();
  expect(hold).toHaveBeenCalledOnce();
  expect(waysOf("done")).toEqual([{ opacity: [0, 1] }]);
  const { duration, delay, fill } = moved.mock.calls.find(([name]) => name === "done")![2];
  expect({ duration, fill }).toEqual({ duration: 440, fill: "backwards" });
  expect(delay).toBeGreaterThan(300);
  expect(waysOf("now")).toEqual([]);
  expect(waysOf("old row")).toEqual([{ translate: ["0 50px", "0 0"] }]);
  expect(waysOf("text")).toEqual([{ translate: ["0 10px", "0 0"] }]);
  expect(waysOf("Copy")).toEqual([{ opacity: [0, 1] }]);
  expect([...waysOf("old line"), ...waysOf("old text")]).toEqual([]);
  expect(container.querySelectorAll('[data-name="now"]')).toHaveLength(0);
});

it("does not wait with the line when nothing has to make way for it", () => {
  const view = render(<Log look={START} stage={RUNNING} />);
  view.rerender(<Log look={{ ...START, isDone: true }} stage={OVER} />);
  expect(moved.mock.calls.filter(([name]) => name === "done").map(([, frames, { delay }]) => [frames, delay])).toEqual([[{ opacity: [0, 1] }, 0]]);
});

it.each([300, 480, 800])("only prioritizes a focused activity still in view at y=%i", (lineY) => {
  const reader = { id: 1, top: 5 };
  const view = render(<Log look={{ ...START, lineY }} stage={RUNNING} reader={reader} />);
  view.getByRole("button").closest<HTMLElement>('[data-name="log"]')!.style.paddingBottom = "26px";
  view.getByRole("button").focus();
  view.rerender(<Log look={{ ...END, lineY: -800 }} stage={OVER} reader={reader} />);
  expect(hold).toHaveBeenCalledWith(lineY === 300 ? null : reader);
  expect(disengage).toHaveBeenCalledTimes(lineY === 300 ? 1 : 0);
});

it("ends the moves but not the fading when something else changes meanwhile", () => {
  const view = render(<Log look={START} stage={RUNNING} />);
  view.rerender(<Log look={END} stage={OVER} />);
  view.rerender(<Log look={END} stage={{ ...OVER, line: "b" }} />);
  view.rerender(<Log look={END} stage={{ ...OVER, line: "b", news: 1 }} />);
  expect(cancelled.mock.calls.flat().sort()).toEqual(["old row", "text"]);
});

it("keeps the message in the middle of the view for a reader who scrolled up", () => {
  const show = (reader: LogPlace) => {
    const view = render(<Log look={{ ...START, saidY: 240 }} stage={RUNNING} reader={reader} />);
    view.rerender(<Log look={END} stage={OVER} reader={reader} />);
    return hold.mock.lastCall![0] as LogPlace;
  };
  expect(show({ id: 1, top: 40 })).toEqual({ id: 2, top: 240 });
  // The log has not come yet to the place that it was asked for.
  expect(show({ id: 1, top: 5 })).toEqual({ id: 1, top: 5 });
});

it.each([
  ["visible", 80, "earlier", true],
  ["partially visible", -10, "earlier", true],
  ["released", 80, undefined, false],
  ["above the log", -20, "earlier", false],
  ["behind the composer", 480, "earlier", false],
  ["unmounted", undefined, "earlier", false],
] as const)("respects an earlier activity over a later reply crossing the midpoint (%s)", (_, activityY, owner, held) => {
  const props = { reader: { id: 1, top: 40 }, activityY, owner };
  const view = render(<Log {...props} look={{ ...START, saidY: 240 }} stage={RUNNING} />);
  view.container.querySelector<HTMLElement>('[data-name="log"]')!.style.paddingBottom = "26px";
  view.rerender(<Log {...props} look={END} stage={OVER} />);
  expect(hold).toHaveBeenCalledWith(held ? null : { id: 2, top: 240 });
});

it("falls back to the reply if the earlier activity disappears during completion", () => {
  const props = { reader: { id: 1, top: 40 }, owner: "earlier" };
  const view = render(<Log {...props} activityY={80} look={{ ...START, saidY: 240 }} stage={RUNNING} />);
  view.rerender(<Log {...props} look={END} stage={OVER} />);
  expect(hold).toHaveBeenCalledWith({ id: 2, top: 240 });
});

it("only puts everything in its place after an absence, and with reduced motion", () => {
  finish({ wasAway: true });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  finish();
  vi.unstubAllGlobals();
  expect(hold).toHaveBeenCalledTimes(2);
  expect(moved).not.toHaveBeenCalled();
});

it("stops an ongoing move on recovery and holds the reading position even when the stage stays the same", () => {
  const reader = { id: 1, top: 5 };
  const view = render(<Log look={START} stage={RUNNING} reader={reader} />);
  view.rerender(<Log look={END} stage={OVER} reader={reader} />);
  expect(moved).toHaveBeenCalled();
  moved.mockClear();
  hold.mockClear();
  view.rerender(<Log look={END} stage={{ ...OVER, wasAway: true }} reader={reader} />);
  expect(hold).toHaveBeenCalledWith(reader);
  expect(cancelled).toHaveBeenCalledWith("text");
  expect(moved).not.toHaveBeenCalled();
});

it("leaves a page alone that was read again as a whole", () => {
  finish({ rev: 2 });
  expect(hold).not.toHaveBeenCalled();
  expect(moved).not.toHaveBeenCalled();
});
