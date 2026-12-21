import { render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useClippedTitle } from "./use-clipped-title.ts";

function Label({ text }: { text: string }) {
  const hint = useClippedTitle(text);
  return <span className="truncate" {...hint}>{text}</span>;
}

afterEach(() => vi.restoreAllMocks());

it("uses integer overflow without a Range measurement API", () => {
  const range = document.createRange();
  Object.defineProperty(range, "getBoundingClientRect", { value: undefined });
  vi.spyOn(document, "createRange").mockReturnValue(range);
  vi.spyOn(HTMLSpanElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 80, 20));
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(80);
  const width = vi.spyOn(Element.prototype, "scrollWidth", "get").mockReturnValue(120);
  const view = render(<Label text="A clipped name" />);
  expect(screen.getByText("A clipped name")).toHaveAttribute("title", "A clipped name");
  width.mockReturnValue(80);
  view.rerender(<Label text="Fits" />);
  expect(screen.getByText("Fits")).not.toHaveAttribute("title");
});
