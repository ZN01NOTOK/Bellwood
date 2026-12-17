import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChartZoomDialog } from "./ChartZoomDialog.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stage(width: number, height: number) {
  const size = { width, height };
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => size.width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => size.height);
  let measure: () => void = () => { throw Error("The stage is not observed"); };
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { measure = callback; }
    observe() {}
    disconnect() {}
  });
  return (w: number, h: number) => act(() => { size.width = w; size.height = h; measure(); });
}

function openChart(width: number, height: number) {
  const svg = `<svg viewBox="-10 4 ${width} ${height}" style="max-width:42px"><text>Final node</text></svg>`;
  render(<ChartZoomDialog svg={svg} opener={{ current: null }} onOpenChange={() => {}} />);
  const dialog = screen.getByRole("dialog", { name: "Chart" });
  const chart = within(dialog);
  const sheet = dialog.querySelector<HTMLElement>("[data-chart-zoomed]")!;
  return { chart, sheet, level: () => chart.getByRole("status", { name: "Zoom level" }).textContent };
}

describe("desktop chart lightbox", () => {
  it("fits the full width of the original viewBox and keeps the diagram intact across zoom steps", () => {
    stage(800, 400);
    const { chart, sheet, level } = openChart(1600, 400);
    const svg = sheet.querySelector("svg")!;
    const fit = chart.getByRole("button", { name: "Fit" });
    expect(svg).toHaveAttribute("viewBox", "-10 4 1600 400");
    expect(svg).toHaveStyle({ maxWidth: "none", width: "100%", height: "100%" });
    expect(svg).toHaveTextContent("Final node");
    expect(fit).toHaveAttribute("aria-pressed", "true");
    expect(sheet).toHaveStyle({ width: "800px", height: "200px" });
    expect(level()).toBe("50%");
    fireEvent.click(chart.getByRole("button", { name: "Zoom in" }));
    expect(fit).toHaveAttribute("aria-pressed", "false");
    expect(sheet).toHaveStyle({ width: "1000px", height: "250px" });
    fireEvent.click(chart.getByRole("button", { name: "Zoom out" }));
    expect(level()).toBe("50%");
    fireEvent.click(chart.getByRole("button", { name: "Actual size" }));
    expect(level()).toBe("100%");
    fireEvent.keyDown(fit, { key: "0" });
    expect(fit).toHaveAttribute("aria-pressed", "true");
    expect(sheet.querySelector("svg")).toBe(svg);
  });

  it("fits tall charts below the manual zoom floor and refits on resize without overriding explicit zoom", () => {
    const resize = stage(800, 160);
    const { chart, sheet, level } = openChart(600, 8000);
    expect(level()).toBe("2%");
    expect(sheet).toHaveStyle({ width: "12px", height: "160px" });
    fireEvent.click(chart.getByRole("button", { name: "Zoom out" }));
    expect(level()).toBe("2%");
    resize(800, 320);
    expect(level()).toBe("4%");
    fireEvent.click(chart.getByRole("button", { name: "Actual size" }));
    resize(320, 240);
    expect(level()).toBe("100%");
    fireEvent.click(chart.getByRole("button", { name: "Fit" }));
    expect(sheet).toHaveStyle({ width: "18px", height: "240px" });
    resize(320, 40);
    expect(level()).toBe("<1%");
  });

  it("leaves coarse pointers on the original scrollable chart dialog", () => {
    vi.stubGlobal("matchMedia", (media: string) => ({ matches: media === "(pointer: coarse)" }));
    const { chart, sheet } = openChart(800, 400);
    expect(chart.queryByRole("group", { name: "Zoom" })).not.toBeInTheDocument();
    expect(sheet.querySelector("svg")).toHaveStyle({ width: "2000px", maxWidth: "100%", height: "auto" });
  });
});
