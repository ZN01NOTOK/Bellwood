import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MenuItem, Menu } from "./menu.tsx";
import { TargetButton } from "./button.tsx";
import { Row } from "./row.tsx";
import { TruncatedText } from "./truncated-text.tsx";

afterEach(() => vi.restoreAllMocks());

const widths = (room: number, text: number) => {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(room);
  vi.spyOn(Element.prototype, "scrollWidth", "get").mockReturnValue(text);
};

it("shows the whole text under the pointer only while it is cut", () => {
  widths(80, 120);
  const { rerender } = render(<TruncatedText>A long name</TruncatedText>);
  const text = screen.getByText("A long name");
  expect(text).not.toHaveAttribute("title");
  fireEvent.pointerEnter(text);
  expect(text).toHaveAttribute("title", "A long name");
  widths(80, 80);
  rerender(<TruncatedText>Short</TruncatedText>);
  fireEvent.pointerEnter(text);
  expect(text).not.toHaveAttribute("title");
});

it("repeats no name that fits, in a row and in a menu", () => {
  render(<><Row name="Billing" onClick={() => {}} /><Menu open trigger={<TargetButton>More</TargetButton>}><MenuItem name="Rename" onSelect={() => {}} /></Menu></>);
  for (const name of ["Billing", "Rename"]) {
    fireEvent.pointerEnter(screen.getByText(name));
    expect(screen.getByText(name).closest("[title]")).toBeNull();
  }
});
