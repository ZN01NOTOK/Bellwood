import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { createStore } from "zustand";
import { MAX_PREVIEW_TEXT_BYTES, sentFileMime, serverInfoFor } from "../../../../shared/index.ts";
import { createClient } from "../../../client.ts";
import type { DeviceRead } from "../../../devices.ts";
import type { WorkPanelPreview } from "../../../file-preview-host.tsx";
import { readDevice, revokeReadScope } from "../../../read-scope.ts";
import { DeviceReadsProvider } from "../../../read-view.ts";
import { ReaderPage } from "./ReaderPage.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function sample(name: string, content: string) {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(content));
  vi.stubGlobal("fetch", fetcher);
  const client = createClient(null);
  const device = readDevice(client.device);
  const reads = createStore(() => new Map<string, DeviceRead>([[device, { status: "online", writable: false, lastOnlineAt: 1 }]]));
  const url = `/api/pms/1/files/content?folderId=7&path=${name}`;
  const preview: WorkPanelPreview = {
    origin: "conversation", held: () => true, returnLabel: null, scope: { client, server: serverInfoFor("darwin") },
    reading: { position: { top: 0, left: 0 } },
    file: { name, url, size: null, mime: sentFileMime(name), target: { kind: "sent", messageId: 3, index: 0 } },
  };
  const open = () => render(
    <QueryClientProvider client={new QueryClient()}>
      <DeviceReadsProvider value={reads}>
        <ReaderPage preview={preview} onClose={() => {}} />
      </DeviceReadsProvider>
    </QueryClientProvider>,
  );
  return { open, fetcher, device, url };
}

it.each(["report.html", "book.pdf", "clip.webm", "song.wav"])("only mounts %s after a successful read and drops it on revocation", async name => {
  const { open, fetcher, device, url } = sample(name, "\0");
  fetcher.mockResolvedValueOnce(Response.json({ error: "Denied" }, { status: 403 }));
  const view = open();
  const find = () => view.container.querySelector("iframe, video, audio");
  expect(await screen.findByRole("alert")).toHaveTextContent(`Can’t open ${name}`);
  expect(find()).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(find()).toHaveAttribute("src", `${url}&inline=1`));
  const node = find();
  if (name.endsWith(".html")) expect(node).toHaveAttribute("sandbox", "allow-scripts");
  expect(fetcher).toHaveBeenCalledTimes(2);
  for (const [input, init] of fetcher.mock.calls) {
    expect(input).toBe(url);
    expect(new Headers(init?.headers).get("range")).toBe("bytes=0-0");
  }
  const remove = (pmId: number) => revokeReadScope({ kind: "project", device, pmId, projectIds: [], conversationIds: [] });
  act(() => remove(2));
  expect(find()).toBe(node);
  act(() => remove(1));
  expect(find()).toBeNull();
});

it("leaves only Download for a read-only web page", async () => {
  const { open } = sample("report.html", "<p>Report</p>");
  const view = open();
  await waitFor(() => expect(view.container.querySelector("iframe")).toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: "More" }));
  const menu = await screen.findByRole("menu");
  expect(within(menu).getAllByRole("menuitem").map(item => item.textContent)).toEqual(["Download"]);
});

it("hides all file actions and the retry when a PDF is gone", async () => {
  const { open, fetcher } = sample("book.pdf", "");
  fetcher.mockResolvedValueOnce(Response.json({ error: "Gone" }, { status: 404 }));
  const view = open();
  expect(await screen.findByRole("alert")).toHaveTextContent("This file was moved or deleted");
  expect(view.container.querySelector("iframe")).toBeNull();
  expect(screen.queryByRole("button", { name: /More|Try again/ })).toBeNull();
});

it("bounds table reads and restores both scroll axes", async () => {
  const { open, fetcher } = sample("records.csv", "A,B\n1,2");
  const first = open();
  const region = () => screen.findByRole("group", { name: "records.csv" });
  const box = await region();
  expect(new Headers(fetcher.mock.calls[0]![1]?.headers).get("range")).toBe(`bytes=0-${MAX_PREVIEW_TEXT_BYTES - 1}`);
  Object.defineProperty(box, "scrollHeight", { configurable: true, value: 1000 });
  fireEvent.wheel(box);
  box.scrollTop = 120;
  box.scrollLeft = 45;
  fireEvent.scroll(box);
  first.unmount();
  open();
  expect(await region()).toMatchObject({ scrollTop: 120, scrollLeft: 45 });
});

it("does not render binary data in a table", async () => {
  const { open } = sample("records.csv", "A,B\n1,\0");
  open();
  await screen.findByText("Can’t preview this file");
  expect(screen.queryByRole("table")).toBeNull();
});
