import { render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { TerminalInputBuffer } from "../terminal-input.ts";
import { TargetTerminal } from "./terminal.tsx";

it("reports a screen that could not be loaded, and loads it again for the next request", async () => {
  vi.doMock("../components/TerminalSurface.tsx", () => { throw new Error("offline"); });
  const dispatch = vi.fn();
  const buffer = new TerminalInputBuffer(vi.fn());
  const terminal = (requestSeq: number) => <TargetTerminal id={null} buffer={buffer} requestSeq={requestSeq} opening onInputReady={vi.fn()} dispatch={dispatch} />;
  const { rerender } = render(terminal(1));
  await waitFor(() => expect(dispatch).toHaveBeenCalledWith({ type: "open_failed", requestSeq: 1, message: "Could not load terminal" }));

  vi.doMock("../components/TerminalSurface.tsx", () => ({ default: () => <p>Screen</p> }));
  rerender(terminal(2));
  expect(await screen.findByText("Screen")).toBeInTheDocument();
  expect(dispatch).toHaveBeenCalledTimes(1);
});
