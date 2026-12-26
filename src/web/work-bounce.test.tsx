import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWorkAnchor, useWorkPlace } from "./useWorkAnchor.ts";
import type { WorkResult } from "./useWorkPage.ts";
import { WorkVisit, type WorkAccess } from "./work-visit.ts";

const VIEW_PX = 400;
const ROW_PX = 20;
const ROWS = Array.from({ length: 50 }, (_, i) => `row ${i}`);
/** The first row, above the reader, goes to the end, so what they read moves up by one row and the height stays. */
const MOVED = [...ROWS.slice(1), ROWS[0]!];

interface Shown {
  readonly access: WorkAccess;
  readonly rows: readonly string[];
  readonly list?: WorkResult | undefined;
}

function Outgoing({ access, rows, list }: Shown) {
  const anchor = useWorkAnchor(access, true, list);
  return <div {...anchor} data-testid="view">{rows.map((key, i) => <div key={key} data-work-row={key} data-row={i}><button type="button">{key}</button></div>)}</div>;
}

function Target({ access, rows, list }: Shown) {
  const { bodyRef, rowRef } = useWorkPlace(access, true, list);
  return <div ref={bodyRef} data-testid="view">{rows.map((key, i) => <div key={key} ref={rowRef(key)} data-row={i}><button type="button">{key}</button></div>)}</div>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const pageable = (over: Partial<WorkResult> = {}) => ({ version: "1", loading: false, placed: true, failed: false, canPage: true, more: true, newer: false, next: vi.fn(), previous: vi.fn(), ...over }) as unknown as WorkResult;

describe.each([["outgoing", Outgoing], ["new", Target]] as const)("a Work list of the %s desktop that bounces", (_, View) => {
  function open(list?: WorkResult) {
    const box = { top: 0, rows: ROWS.length, writes: [] as number[] };
    let revision = 1;
    let visit = new WorkVisit({ view: "history" });
    let shown: Shown = { rows: ROWS, list, access: accessOf(true) };
    function accessOf(visible: boolean) {
      return { visit, revision: String(revision), visible, online: true } as WorkAccess;
    }
    const range = () => box.rows * ROW_PX - VIEW_PX;
    const view = render(<View {...shown} />);
    const el = screen.getByTestId("view");
    Object.defineProperties(el, {
      scrollHeight: { get: () => box.rows * ROW_PX },
      clientHeight: { get: () => VIEW_PX },
      scrollTop: {
        get: () => box.top,
        set: (value: number) => {
          box.writes.push(value);
          box.top = Math.max(0, Math.min(value, range()));
        },
      },
    });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return DOMRect.fromRect(this === el ? { height: VIEW_PX } : { y: Number(this.dataset.row) * ROW_PX - box.top, height: ROW_PX });
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(ROW_PX);
    const show = (next: Partial<Shown>) => {
      shown = { ...shown, ...next };
      box.rows = shown.rows.length;
      view.rerender(<View {...shown} />);
    };
    return {
      box, el, view,
      visit: () => visit,
      move: (...tops: number[]) => tops.forEach((top) => {
        box.top = top;
        fireEvent.scroll(el);
      }),
      refresh: (rows: readonly string[], next?: WorkResult) => {
        revision++;
        show({ rows, access: accessOf(shown.access.visible), list: next });
      },
      setVisible: (visible: boolean) => show({ access: accessOf(visible) }),
      visitAnew: () => {
        visit = new WorkVisit({ view: "history" });
        show({ access: accessOf(true) });
      },
    };
  }

  it.each([
    ["one refresh", (page: ReturnType<typeof open>) => page.refresh(MOVED)],
    ["the same rows again", (page: ReturnType<typeof open>) => { page.refresh(MOVED); page.refresh(MOVED); }],
    ["the same rows after a step of the bounce", (page: ReturnType<typeof open>) => { page.refresh(MOVED); page.move(630); page.refresh(MOVED); page.move(615); }],
    ["the same rows before the step is reported", (page: ReturnType<typeof open>) => { page.box.top = 630; page.refresh(MOVED); page.box.top = 620; page.refresh(MOVED); }],
    ["a change on top of a change", (page: ReturnType<typeof open>) => { page.refresh([...ROWS.slice(2), ...ROWS.slice(0, 2)]); page.move(620); page.refresh(MOVED); }],
  ])("moves once with the row being read after %s", (_name, act) => {
    const page = open();
    page.move(600, 640);
    page.box.writes = [];
    act(page);
    expect(page.box.writes).toEqual([]);
    page.move(600);
    expect(page.box).toMatchObject({ top: 580, writes: [580] });
    page.refresh(MOVED);
    page.move(580);
    page.refresh(MOVED);
    expect(page.box).toMatchObject({ top: 580, writes: [580] });
  });

  it.each([[[]], [[625]]])("stays when the change is taken back during the bounce (steps %j)", (steps) => {
    const page = open();
    page.move(600, 640);
    page.box.writes = [];
    page.refresh(MOVED);
    page.move(...steps);
    page.refresh(ROWS);
    page.move(610, 600);
    expect(page.box).toMatchObject({ top: 600, writes: [] });
  });

  it.each(["wheel", "keyDown", "pointerDown"] as const)("leaves the view to the reader after a %s", (input) => {
    const page = open();
    page.move(600, 640);
    page.box.writes = [];
    page.refresh(MOVED);
    fireEvent[input](page.el);
    page.refresh(MOVED);
    page.move(610, 590, 500);
    page.refresh(MOVED);
    expect(page.box).toMatchObject({ top: 500, writes: [] });
    page.refresh(ROWS);
    expect(page.box).toMatchObject({ top: 520, writes: [520] });
  });

  it("waits while the page is hidden and moves once when it shows again", () => {
    const page = open();
    page.move(600, 640);
    page.box.writes = [];
    page.refresh(MOVED);
    page.setVisible(false);
    page.move(620, 600);
    expect(page.box.writes).toEqual([]);
    page.setVisible(true);
    expect(page.box).toMatchObject({ top: 580, writes: [580] });
    page.refresh(MOVED);
    expect(page.box.writes).toEqual([580]);
  });

  it("does not take one visit's place to the next, and leaves it for Back", () => {
    const page = open();
    page.move(600, 640);
    page.refresh(MOVED);
    const before = page.visit();
    page.box.writes = [];
    page.visitAnew();
    page.move(610, 600);
    expect(page.box).toMatchObject({ top: 600, writes: [] });
    expect(before.anchor).toMatchObject({ key: "row 30", offset: 0 });
  });

  it("writes nothing once the page is gone", () => {
    const page = open();
    page.move(600, 640);
    page.box.writes = [];
    page.refresh(MOVED);
    page.view.unmount();
    page.move(600);
    expect(page.box.writes).toEqual([]);
  });

  it("does not jump when the next page moves the end away under the bounce", () => {
    const more = Array.from({ length: 50 }, (_unused, i) => `next ${i}`);
    const page = open(pageable());
    page.move(600, 640);
    page.box.writes = [];
    page.box.top = 632;
    page.refresh([...ROWS, ...more], pageable({ version: "2" }));
    expect(page.box.top).toBe(632);
    page.refresh([...MOVED, ...more], pageable({ version: "3" }));
    expect(page.box.top).toBe(612);
    page.refresh([...MOVED, ...more], pageable({ version: "4" }));
    expect(page.box.top).toBe(612);
  });

  it("moves once when a page asked for during the bounce comes after it", () => {
    const rows = ["new", ...ROWS, "next 1", "next 2"];
    const page = open(pageable());
    page.move(600, 670);
    page.box.writes = [];
    page.refresh(rows, pageable({ version: "2" }));
    page.move(665);
    page.refresh(rows, pageable({ version: "2", loading: true, canPage: false }));
    page.move(660);
    expect(page.box).toMatchObject({ top: 620, writes: [620] });
    page.refresh([...rows, ...ROWS.map((row) => "later " + row)], pageable({ version: "2" }));
    expect(page.box).toMatchObject({ top: 620, writes: [620] });
  });

  it("moves once with a change above while it bounces at the top", () => {
    const page = open(pageable({ newer: true }));
    page.move(0, -30);
    page.box.writes = [];
    const rows = ["new 1", "new 2", ...ROWS];
    page.refresh(rows, pageable({ version: "2", newer: true }));
    page.refresh(rows, pageable({ version: "2", newer: true }));
    page.move(-10);
    page.refresh(rows, pageable({ version: "3", newer: true }));
    expect(page.box.writes).toEqual([]);
    page.move(0);
    expect(page.box).toMatchObject({ top: 40, writes: [40] });
  });

  it("restores at once when nothing bounces", () => {
    const page = open();
    page.move(300);
    page.box.writes = [];
    page.refresh(MOVED);
    page.refresh(MOVED);
    expect(page.box).toMatchObject({ top: 280, writes: [280] });
  });
});
