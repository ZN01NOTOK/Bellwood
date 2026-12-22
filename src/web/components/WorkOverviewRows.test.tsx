import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkerEntry } from "../selectors.ts";
import { WorkerRow } from "./WorkOverviewRows.tsx";

describe("worker row with unknown activity", () => {
  it("keeps the Active label without marking the Worker as running", () => {
    const worker = { workerId: 7, conversationId: 70, title: "Export invoices" } as unknown as WorkerEntry;
    const { container } = render(<ul><WorkerRow worker={worker} onOpenWorker={vi.fn()} /></ul>);
    expect(screen.getByText("Active")).toBeInTheDocument();
    expect(container.querySelector("[data-status]")).toBeNull();
    expect(container.querySelector("[data-work-status]")).toBeNull();
  });
});
