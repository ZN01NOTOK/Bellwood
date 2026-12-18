import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { PanelBody, PanelHeader, PanelRow, PanelSection, PanelSectionHeader, PanelState } from "./panel.tsx";

describe("PanelHeader", () => {
  it("renders tabs variant with start keyline padding and close button when no back handler", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <PanelHeader
        variant="tabs"
        leading={<div role="tablist">Active</div>}
        onClose={onClose}
      />,
    );
    const header = document.querySelector<HTMLElement>("[data-panel-header='tabs']")!;
    expect(header).toHaveClass("h-11", "pl-[var(--header-pad-start)]", "pr-[var(--header-pad-icon-edge)]");
    const close = screen.getByRole("button", { name: "Close work panel" });
    expect(close).toHaveClass("size-8");
    await user.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("switches tabs variant to icon-edge start padding and hides close button when onBack is provided", async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    render(
      <PanelHeader
        variant="tabs"
        leading={<div role="tablist">Active</div>}
        onBack={onBack}
        backLabel="Back to chat"
        onClose={() => {}}
      />,
    );
    const header = document.querySelector<HTMLElement>("[data-panel-header='tabs']")!;
    expect(header).toHaveClass("pl-[var(--header-pad-icon-edge)]");
    expect(screen.queryByRole("button", { name: "Close work panel" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("renders detail variant with back, title, actions, and close", async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    const onClose = vi.fn();
    render(
      <PanelHeader
        variant="detail"
        title={<h1 className="type-panel-title">Worker</h1>}
        actions={<button type="button">More</button>}
        onBack={onBack}
        onClose={onClose}
        closeLabel="Close detail"
      />,
    );
    const header = document.querySelector<HTMLElement>("[data-panel-header='detail']")!;
    expect(header).toHaveClass("h-11", "pl-[var(--header-pad-icon-edge)]", "pr-[var(--header-pad-icon-edge)]");
    expect(screen.getByRole("heading", { name: "Worker" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "More" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("button", { name: "Close detail" }));
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("PanelBody", () => {
  it("supports scroll, virtual, and edge modes with ref forwarding and optional top padding", () => {
    const scrollRef = createRef<HTMLDivElement>();
    const virtualRef = createRef<HTMLDivElement>();
    const edgeRef = createRef<HTMLDivElement>();
    render(
      <>
        <PanelBody ref={scrollRef} mode="scroll" paddedTop>
          Scroll
        </PanelBody>
        <PanelBody ref={virtualRef} mode="virtual" paddedTop>
          Virtual
        </PanelBody>
        <PanelBody ref={edgeRef} mode="edge">
          Edge
        </PanelBody>
      </>,
    );
    expect(scrollRef.current).toHaveAttribute("data-panel-body", "scroll");
    expect(scrollRef.current).toHaveClass("right-rail-scroll", "pt-[var(--panel-pad-top)]");
    expect(virtualRef.current).toHaveAttribute("data-panel-body", "virtual");
    expect(virtualRef.current).toHaveClass("right-rail-scroll", "work-panel-scroll-virtual", "pt-[var(--panel-pad-top)]");
    expect(edgeRef.current).toHaveAttribute("data-panel-body", "edge");
    expect(edgeRef.current).toHaveClass("overflow-hidden");
  });
});

describe("PanelSection and PanelSectionHeader", () => {
  it("renders default, lg, and borderless sections with section label, count, or action", () => {
    render(
      <>
        <PanelSection density="default">
          <PanelSectionHeader label="Workers" count={3} />
        </PanelSection>
        <PanelSection density="lg" borderless>
          <PanelSectionHeader label="Memory files" action={<button type="button">New</button>} />
        </PanelSection>
      </>,
    );
    const defaultSection = document.querySelector<HTMLElement>("[data-panel-section='default']")!;
    const lgSection = document.querySelector<HTMLElement>("[data-panel-section='lg']")!;
    expect(defaultSection).not.toHaveClass("border-b-0");
    expect(lgSection).toHaveClass("border-b-0");
    expect(screen.getByText("Workers")).toHaveClass("type-section-label");
    expect(screen.getByText("3")).toHaveClass("type-row", "tabular-nums");
    expect(screen.getByRole("button", { name: "New" })).toBeInTheDocument();
  });
});

describe("PanelRow", () => {
  it("supports standard and comfortable density, flow/virtual/none bleed, and selected state", () => {
    render(
      <>
        <PanelRow density="standard" bleed="flow">
          Flow row
        </PanelRow>
        <PanelRow density="comfortable" bleed="virtual" selected>
          Virtual row
        </PanelRow>
        <PanelRow density="standard" bleed="none" disabled>
          None bleed row
        </PanelRow>
      </>,
    );
    const flow = screen.getByRole("button", { name: "Flow row" });
    const virtual = screen.getByRole("button", { name: "Virtual row" });
    const none = screen.getByRole("button", { name: "None bleed row" });

    expect(flow).toHaveAttribute("data-panel-row", "standard");
    expect(flow).toHaveClass("h-8", "panel-row-bleed", "type-row", "rounded-sm", "pointer-coarse:min-h-11");
    expect(flow).not.toHaveAttribute("data-selected");

    expect(virtual).toHaveAttribute("data-panel-row", "comfortable");
    expect(virtual).toHaveAttribute("data-selected", "true");
    expect(virtual).toHaveClass("min-h-10", "py-2", "w-full", "px-[var(--row-bleed-x)]", "bg-hover-strong");

    expect(none).toHaveClass("w-full", "px-2");
    expect(none).toBeDisabled();
  });
});

describe("PanelState", () => {
  it("renders empty, loading, and error states with retry callback", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    render(
      <>
        <PanelState variant="empty" message="Nothing running" />
        <PanelState variant="loading" />
        <PanelState variant="error" message="Failed to load" title="Full error" onRetry={onRetry} />
      </>,
    );

    const empty = document.querySelector<HTMLElement>("[data-panel-state='empty']")!;
    expect(empty).toHaveTextContent("Nothing running");
    expect(empty).toHaveClass("type-row", "text-muted-foreground");

    const loading = document.querySelector<HTMLElement>("[data-panel-state='loading']")!;
    expect(loading).toHaveTextContent("Loading…");
    expect(loading.querySelector(".status-shimmer")).toHaveTextContent("Loading…");

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Failed to load");
    expect(alert).toHaveAttribute("title", "Full error");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
