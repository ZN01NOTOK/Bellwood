import { cleanup, fireEvent, render } from "@testing-library/react";
import { createRef, type Ref } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UI_TARGET } from "../../shared/ui-target.ts";
import { useScrollArea } from "./scroll-area.ts";

let measure = () => {};
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    constructor(run: () => void) {
      measure = run;
    }
    observe() {}
    disconnect() {}
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Area({ on = true, areaRef }: { on?: boolean; areaRef: Ref<HTMLDivElement> }) {
  const scroll = useScrollArea(areaRef, "list");
  return <div ref={on ? scroll : areaRef}>rows</div>;
}

it("fades only the edges that the content goes on past, and gives the ref on", () => {
  const ref = createRef<HTMLDivElement>();
  const view = render(<Area areaRef={ref} />);
  const area = ref.current!;
  const more = () => ["top", "bottom", "left", "right"].map((edge) => area.style.getPropertyValue(`--more-${edge}`));
  const sizes = { scrollHeight: 300, clientHeight: 100, scrollWidth: 90, clientWidth: 90, offsetWidth: 100 };
  for (const [name, value] of Object.entries(sizes)) Object.defineProperty(area, name, { value, configurable: true });
  measure();
  expect(area.dataset.scrolls).toBe("list");
  expect(more()).toEqual(["0", "1", "0", "0"]);
  expect(area.style.getPropertyValue("--bar")).toBe("10px");
  area.scrollTop = UI_TARGET.rhythmRem.scroll.fade * 16 / 2;
  fireEvent.scroll(area);
  expect(more()).toEqual(["0.5", "1", "0", "0"]);
  area.scrollTop = 200;
  fireEvent.scroll(area);
  expect(more()).toEqual(["1", "0", "0", "0"]);

  view.rerender(<Area on={false} areaRef={ref} />);
  expect(ref.current).toBe(area);
  expect(area).not.toHaveAttribute("data-scrolls");
  expect(more()).toEqual(["", "", "", ""]);
  view.unmount();
  expect(ref.current).toBeNull();
});
