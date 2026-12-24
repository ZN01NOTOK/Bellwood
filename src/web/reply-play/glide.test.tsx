import { render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useGlide, useWorkMark } from "./glide.ts";
import type { Stage } from "./glide.ts";

interface Look { readonly isDone: boolean; readonly rowY: number; readonly saidY: number; readonly lineY: number }

const moved = vi.fn<(name: string, frames: Record<string, unknown>) => void>();
const hold = vi.fn();
const RUNNING: Stage = { line: "a", message: 2, isPlaying: true, news: 0, rev: 1, wasAway: false };
const OVER: Stage = { ...RUNNING, line: null, message: null, isPlaying: false };
const START: Look = { isDone: false, rowY: 10, saidY: 200, lineY: 300 };
const END: Look = { isDone: true, rowY: -40, saidY: 190, lineY: 150 };

function Log({ look, stage }: { look: Look; stage: Stage }) {
  const logRef = useRef<HTMLDivElement>(null);
  const place = useRef(() => null);
  const [now, done, late, oldDone] = [useWorkMark("now"), useWorkMark("done"), useWorkMark("late"), useWorkMark("done")];
  useGlide({ logRef, place, hold }, stage, { time: "--time", ease: "--ease" });
  return (
    <div ref={logRef} data-y={0} data-name="log">
      <div>
        <div data-index={0} data-name="old row" data-y={look.rowY}>
          <div ref={oldDone} data-name="old line" data-y={look.rowY} />
          <div data-message-id={1} data-name="old text" data-y={look.rowY + 30} />
        </div>
        <div data-index={1} data-name="row" data-y={150}>
          {look.isDone && <div ref={done} data-name="done" data-y={look.lineY} />}
          <div data-message-id={2} data-name="text" data-y={look.saidY}>{look.isDone && <div ref={late} data-name="Copy" data-y={260} />}</div>
          {!look.isDone && <div ref={now} data-name="now" data-y={look.lineY} />}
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
    value(this: HTMLElement, frames: Record<string, unknown>) {
      moved(this.dataset.name!, frames);
      return { cancel: () => {} } as Animation;
    },
  });
});
afterEach(() => {
  Reflect.deleteProperty(Element.prototype, "animate");
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it("moves the one line up from where it was, an older row as a whole, and fades in what is new", () => {
  const container = finish();
  const waysOf = (name: string) => moved.mock.calls.filter(([n]) => n === name).map(([, frames]) => frames);
  expect(hold).toHaveBeenCalledOnce();
  expect(waysOf("done")).toContainEqual({ translate: ["0 150px", "0 0"] });
  expect(waysOf("now")).toContainEqual({ translate: ["0 0", "0 -150px"] });
  expect(waysOf("old row")).toEqual([{ translate: ["0 50px", "0 0"] }]);
  expect(waysOf("text")).toEqual([{ translate: ["0 10px", "0 0"] }]);
  expect(waysOf("Copy")).toEqual([{ opacity: [0, 1] }]);
  expect([...waysOf("old line"), ...waysOf("old text")]).toEqual([]);
  // The copy that fades is no second line for anyone who does not see it.
  expect(container.querySelectorAll('[data-work="now"]')).toHaveLength(0);
});

it("only puts everything in its place after an absence, and with reduced motion", () => {
  finish({ wasAway: true });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  finish();
  vi.unstubAllGlobals();
  expect(hold).toHaveBeenCalledTimes(2);
  expect(moved).not.toHaveBeenCalled();
});

it("leaves a page alone that was read again as a whole", () => {
  finish({ rev: 2 });
  expect(hold).not.toHaveBeenCalled();
  expect(moved).not.toHaveBeenCalled();
});
