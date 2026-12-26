import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_PREVIEW_CSV_ROWS } from "../../shared/limits.ts";
import { TargetCsv, TargetInlineFile } from "./file-content.tsx";

afterEach(cleanup);

describe("table files", () => {
  it("keeps a header and at most the first thousand data rows in the scroll region", () => {
    const ref = createRef<HTMLDivElement>();
    const text = ["ID", ...Array.from({ length: MAX_PREVIEW_CSV_ROWS + 2 }, (_, i) => String(i + 1))].join("\n");
    render(<TargetCsv name="ids.csv" text={text} truncated={false} bodyRef={ref} />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("1002 rows, showing the first 1000");
    expect(ref.current).not.toContainElement(status);
    expect(ref.current).toContainElement(screen.getByRole("table", { name: "ids.csv" }));
    expect(ref.current!.querySelectorAll("tbody tr")).toHaveLength(1000);
    expect(ref.current!.querySelector("tbody tr:last-child")).toHaveTextContent("1000");
    expect(ref.current!.querySelector("th")).toHaveAttribute("scope", "col");
  });

  it("keeps tabs, quoted commas and markup as data and skips totals for a partial read", () => {
    const view = render(<TargetCsv name="ids.TSV" text={"Name\tStatus\nA,B\t<iframe>"} truncated={false} />);
    expect(screen.getByRole("status")).toHaveTextContent(/^1 row$/);
    expect(screen.getByRole("cell", { name: "A,B" })).toBeVisible();
    expect(screen.getByRole("cell", { name: "<iframe>" })).toBeVisible();
    expect(view.container.querySelector("iframe")).toBeNull();
    view.rerender(<TargetCsv name="ids.csv" text={'Name,Status\n"A,B",ok'} truncated />);
    expect(screen.getByRole("cell", { name: "A,B" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(/^Only the first 1 MB is shown$/);
    view.rerender(<TargetCsv name="ids.csv" text="" truncated={false} />);
    expect(screen.getByRole("status")).toHaveTextContent(/^0 rows$/);
    expect(screen.queryByRole("table")).toBeNull();
  });
});

const file = (name: string, mime: string) => ({ name, mime, url: "/file?path=report#page=2", size: null, target: null });

describe("inline files", () => {
  it("isolates HTML even with a PDF name and an attempted permission override", () => {
    const extra = { sandbox: "allow-same-origin", allow: "camera", srcDoc: "injected", src: "/other", kind: "pdf" };
    const view = render(<TargetInlineFile file={file("report.pdf", "application/pdf")} onRetry={vi.fn()} />);
    const pdf = screen.getByTitle("report.pdf");
    expect(pdf).toHaveAttribute("src", "/file?path=report&inline=1#page=2");
    expect(pdf).not.toHaveAttribute("sandbox");
    view.rerender(<TargetInlineFile file={file("report.pdf", "text/html")} onRetry={vi.fn()} {...extra} />);
    const html = screen.getByTitle("report.pdf");
    expect(html).not.toBe(pdf);
    expect(html).toHaveAttribute("src", "/file?path=report&inline=1#page=2");
    expect(html).toHaveAttribute("sandbox", "allow-scripts");
    expect(html).not.toHaveAttribute("allow");
    expect(html).not.toHaveAttribute("srcdoc");
  });

  it("keeps sandboxing when the MIME type falls back to the file extension", () => {
    render(<TargetInlineFile file={{ ...file("report.htm", "application/octet-stream"), url: "blob:example" }} onRetry={vi.fn()} />);
    const html = screen.getByTitle("report.htm");
    expect(html).toHaveAttribute("src", "blob:example");
    expect(html).toHaveAttribute("sandbox", "allow-scripts");
  });

  it.each(["video", "audio"])("leaves %s paused with native controls and asks the owner to retry on failure", async kind => {
    const media = file("demo", kind === "video" ? "video/webm" : "audio/wav");
    const retry = vi.fn();
    const sample = (attempt: number) => <TargetInlineFile key={attempt} file={media} onRetry={retry} />;
    const view = render(sample(0));
    const player = screen.getByLabelText("demo");
    expect(player.localName).toBe(kind);
    expect(player).toHaveAttribute("controls");
    expect(player).not.toHaveAttribute("autoplay");
    expect(player).toHaveAttribute("src", "/file?path=report&inline=1#page=2");
    if (kind === "video") {
      expect(player).toHaveAttribute("playsinline");
      expect(player).toHaveAttribute("preload", "metadata");
    }
    fireEvent.error(player);
    expect(screen.getByRole("alert")).toHaveTextContent("Can’t open demo");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
    view.rerender(sample(1));
    expect(screen.getByLabelText("demo")).not.toBe(player);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
