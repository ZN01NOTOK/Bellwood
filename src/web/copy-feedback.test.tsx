import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { CopyCodeButton } from "./components/CodeBlock.tsx";
import { CopyButton } from "./components/Messages.tsx";

it.each(["Copy", "Copy code"])("%s replaces stale success with one failure and recovers on retry", async (name) => {
  const user = userEvent.setup();
  const write = vi.spyOn(navigator.clipboard, "writeText");
  const fallback = vi.fn(() => false);
  Object.defineProperty(document, "execCommand", { configurable: true, value: fallback });
  try {
    render(name === "Copy" ? <CopyButton text="hello" /> : <CopyCodeButton code="hello" />);
    const button = screen.getByRole("button", { name });
    await user.click(button);
    expect(button).toHaveAccessibleName("Copied");
    write.mockRejectedValueOnce(new Error("denied"));
    await user.click(button);
    expect(screen.getByRole("alert")).toHaveTextContent("Copy failed");
    expect(button).toHaveAccessibleName(name);
    expect(fallback).toHaveBeenCalledTimes(name === "Copy" ? 0 : 1);
    expect(document.querySelector("textarea")).toBeNull();
    if (name === "Copy code") {
      write.mockRejectedValueOnce(new Error("denied"));
      fallback.mockImplementationOnce(() => { throw new Error("unsupported"); });
      await user.click(button);
      expect(screen.getByRole("alert")).toHaveTextContent("Copy failed");
      expect(document.querySelector("textarea")).toBeNull();
      write.mockRejectedValueOnce(new Error("denied"));
      fallback.mockReturnValueOnce(true);
    }
    await user.click(button);
    expect(button).toHaveAccessibleName("Copied");
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    write.mockRestore();
    Reflect.deleteProperty(document, "execCommand");
  }
});
