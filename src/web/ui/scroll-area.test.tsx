import { cleanup, fireEvent, render } from "@testing-library/react";
import { createRef, type Ref } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UI_TARGET } from "../../shared/ui-target.ts";
import { useScrollArea, type ScrollPlace } from "./scroll-area.ts";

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

function Area({ on = true, areaRef, place }: { on?: boolean; areaRef: Ref<HTMLDivElement>; place: ScrollPlace }) {
  const scroll = useScrollArea(areaRef, place);
  return <div ref={on ? scroll : areaRef}>rows</div>;
}

it.each<[ScrollPlace, string[][]]>([
  ["projects", [["0", "1"], ["0.5", "1"], ["1", "0"]]],
  ["chat", [["0", ""], ["0.5", ""], ["1", ""]]],
  ["list", [["", ""], ["", ""], ["", ""]]],
  ["", [["", ""], ["", ""], ["", ""]]],
])("measures only the edges that fade in %j, and gives the ref on", (place, [atTop, justBelow, atEnd]) => {
  const ref = createRef<HTMLDivElement>();
  const view = render(<Area areaRef={ref} place={place} />);
  const area = ref.current!;
  const more = () => ["top", "bottom"].map((edge) => area.style.getPropertyValue(`--more-${edge}`));
  const sizes = { scrollHeight: 300, clientHeight: 100, scrollWidth: 90, clientWidth: 90, offsetWidth: 100 };
  for (const [name, value] of Object.entries(sizes)) Object.defineProperty(area, name, { value, configurable: true });
  measure();
  expect(area.dataset.scrolls).toBe(place);
  expect(more()).toEqual(atTop);
  expect(area.style.getPropertyValue("--bar")).toBe("10px");
  area.scrollTop = UI_TARGET.rhythmRem.scroll.fade * 16 / 2;
  fireEvent.scroll(area);
  expect(more()).toEqual(justBelow);
  area.scrollTop = 200;
  fireEvent.scroll(area);
  expect(more()).toEqual(atEnd);

  view.rerender(<Area on={false} areaRef={ref} place={place} />);
  expect(ref.current).toBe(area);
  expect(area).not.toHaveAttribute("data-scrolls");
  expect(more()).toEqual(["", ""]);
  expect(area.style.getPropertyValue("--bar")).toBe("");
  view.unmount();
  expect(ref.current).toBeNull();
});
