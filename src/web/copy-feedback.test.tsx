import { act, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { CopyCodeButton } from "./components/CodeBlock.tsx";
import { CopyButton } from "./components/Messages.tsx";
import { COPIED_RESET_MS } from "./limits.ts";
import { Surface, SurfaceOutlet, SurfaceScope } from "./shell-surfaces.tsx";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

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
    Reflect.deleteProperty(document, "execCommand");
  }
});

function conversation(shown: boolean) {
  return (
    <SurfaceScope>
      {shown && <SurfaceOutlet id="conversation" />}
      <Surface id="conversation">
        <CopyButton text="message" />
        <CopyCodeButton code="code" />
      </Surface>
    </SurfaceScope>
  );
}

it.each(["always visible", "quick return", "late return"])("keeps the original copy deadline on the same conversation (%s)", async (scenario) => {
  vi.useFakeTimers();
  userEvent.setup();
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("denied"));
  const { rerender } = render(conversation(true));
  const message = screen.getByRole("button", { name: "Copy" });
  const code = screen.getByRole("button", { name: "Copy code" });
  await act(async () => {
    message.click();
    code.click();
  });
  const expectFeedback = () => {
    expect(screen.getByRole("alert")).toHaveTextContent("Copy failed");
    expect(code).toHaveAccessibleName("Copied");
  };
  expectFeedback();
  if (scenario !== "always visible") {
    rerender(conversation(false));
    expect(message).not.toBeInTheDocument();
  }
  act(() => { vi.advanceTimersByTime(COPIED_RESET_MS - 1); });
  if (scenario === "quick return") rerender(conversation(true));
  if (scenario !== "late return") expectFeedback();
  act(() => { vi.advanceTimersByTime(1); });
  if (scenario === "late return") rerender(conversation(true));
  expect(message).toBeInTheDocument();
  expect(code).toBeInTheDocument();
  expect.soft(code).toHaveAccessibleName("Copy code");
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["hidden", "superseded"])("ignores a pending copy once it has been %s", async (scenario) => {
  const user = userEvent.setup();
  let finish!: () => void;
  vi.spyOn(navigator.clipboard, "writeText")
    .mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }))
    .mockRejectedValueOnce(new Error("denied"));
  const { rerender } = render(conversation(true));
  const message = screen.getByRole("button", { name: "Copy" });
  await user.click(message);
  if (scenario === "hidden") {
    rerender(conversation(false));
    rerender(conversation(true));
  } else {
    await user.click(message);
    expect(screen.getByRole("alert")).toHaveTextContent("Copy failed");
  }
  await act(async () => finish());
  expect(message).toHaveAccessibleName("Copy");
  if (scenario === "superseded") expect(screen.getByRole("alert")).toHaveTextContent("Copy failed");
});
