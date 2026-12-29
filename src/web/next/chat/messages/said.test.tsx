import { fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { sentFileUrl, serverInfoFor, type SentFile } from "../../../../shared/index.ts";
import { createClient } from "../../../client.ts";
import { DeviceScope } from "../../../device-scope.tsx";
import { makeAttachment, makeMessage } from "../../../test-utils.ts";
import { ChatActsContext, createOpened, idlePlayer } from "./chat-acts.ts";
import { Said } from "./Said.tsx";

const notes = { ...makeAttachment({ name: "复核 记录.md", mime: "text/markdown" }), status: "saved", mtime: null };
const first = { ...notes, href: "/a/复核 记录.md" };
const second = { ...notes, href: "/b/复核 记录.md" };

it.each([null, "remote"])("preserves distinct card indices for identical URLs (device %s)", device => {
  const client = createClient(device);
  const onOpenFile = vi.fn();
  const acts = { device: device ?? "", player: idlePlayer, opened: createOpened(), onOpenFile };
  const url = client.url(sentFileUrl(notes));
  const text = `Compare [original](<${first.href}>) with [复核 记录.md](<${second.href}>) and [external](https://example.org/spec.md). See [unmarked](${url}).`;
  const message = makeMessage({ id: 42, text, meta: { files: [first, second] } });
  render(
    <DeviceScope client={client} server={serverInfoFor("linux")}>
      <ChatActsContext.Provider value={acts}><Said message={message} /></ChatActsContext.Provider>
    </DeviceScope>,
  );
  expect(screen.getByRole("link", { name: "external" })).toHaveAttribute("target", "_blank");
  expect(screen.queryByRole("button", { name: "unmarked" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "original" }));
  for (const button of screen.getAllByRole("button", { name: notes.name })) fireEvent.click(button);
  expect(onOpenFile.mock.calls.map(([file]) => [file.url, file.sent])).toEqual([0, 1, 0, 1].map(index => [url, { messageId: 42, index }]));
});

it("opens a shared CSV through the file handler", () => {
  const file = { ...notes, href: "/work/data.csv", name: "data.csv", mime: "text/csv" };
  const onOpenFile = vi.fn();
  const acts = { device: "", player: idlePlayer, opened: createOpened(), onOpenFile };
  const message = makeMessage({ id: 5, text: "See [results](/work/data.csv).", meta: { files: [file] } });
  render(<ChatActsContext.Provider value={acts}><Said message={message} /></ChatActsContext.Provider>);
  expect(screen.getByRole("button", { name: "data.csv" }).querySelector("svg")).toHaveAttribute("data-icon", "csv");
  fireEvent.click(screen.getByRole("button", { name: "results" }));
  expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: sentFileUrl(file), sent: { messageId: 5, index: 0 } }));
});

it("opens picture links and embedded pictures in the viewer, leaving missing files inert", () => {
  const picture = { ...makeAttachment({ name: "map.png", mime: "image/png" }), href: "/map.png", status: "saved", mtime: null };
  const missing = { ...first, id: null, status: "missing" };
  const onOpenFile = vi.fn();
  const onPicture = vi.fn();
  const acts = { device: "", player: idlePlayer, opened: createOpened(), onOpenFile, onPicture };
  const text = `See [map](/map.png) and ![preview](/map.png) or [lost](<${missing.href}>).`;
  const message = makeMessage({ id: 9, text, meta: { files: [missing, picture] } });
  render(<ChatActsContext.Provider value={acts}><Said message={message} /></ChatActsContext.Provider>);
  for (const name of ["map", "preview"]) fireEvent.click(screen.getByRole("button", { name }));
  expect(onPicture).toHaveBeenCalledTimes(2);
  expect(onPicture).toHaveBeenCalledWith(9, expect.objectContaining({ sent: { messageId: 9, index: 1 } }));
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByRole("button", { name: "lost" })).toBeNull();
  expect(onOpenFile).not.toHaveBeenCalled();
});

it("retains the archive link without a preview handler", () => {
  const message = makeMessage({ id: 1, text: `See [notes](<${first.href}>).`, meta: { files: [first] } });
  render(<Said message={message} />);
  expect(screen.getByRole("link", { name: "notes" })).toHaveAttribute("href", sentFileUrl(notes));
});

const cover = { ...makeAttachment({ name: "cover.png", mime: "image/png" }), href: "/cover.png", status: "saved", mtime: null };
const report = { ...notes, href: "/report.md", name: "report.md", status: "saved" } as const;

function linked(text: string, file: SentFile, onOpenFile?: () => void) {
  const onPicture = vi.fn();
  const acts = { device: "", player: idlePlayer, opened: createOpened(), onPicture, onOpenFile };
  const message = makeMessage({ id: 8, text, meta: { files: [file, cover] } });
  render(<ChatActsContext.Provider value={acts}><Said message={message} /></ChatActsContext.Provider>);
  return onPicture;
}

it("gives the linked cover one tab stop and opens only its report by pointer and keyboard", async () => {
  const user = userEvent.setup();
  const open = vi.fn();
  const view = linked("See [![cover](/cover.png)](/report.md).", report, open);
  const image = screen.getByAltText("cover");
  fireEvent.load(image);
  await user.click(image);
  expect(view).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sent: { messageId: 8, index: 0 } }));
  const link = screen.getByRole("button", { name: "cover" });
  expect(link.querySelector("button, a")).toBeNull();
  await user.tab();
  expect(screen.getByRole("button", { name: report.name })).toHaveFocus();
  await user.tab({ shift: true });
  expect(link).toHaveFocus();
  await user.keyboard("{Enter} ");
  expect(open).toHaveBeenCalledTimes(3);
  expect(view).not.toHaveBeenCalled();
});

it.each(["https://example.org/docs", "/report.md"])("keeps just the anchor when the link opens %s in the browser", href => {
  linked(`See [**![cover](/cover.png)**](${href}).`, report);
  const anchor = screen.getByRole("link", { name: "cover" });
  expect(anchor).toHaveAttribute("href", href === report.href ? sentFileUrl(report) : href);
  expect(anchor.querySelector("button, a")).toBeNull();
});

it("keeps the picture available when its outer file is missing", () => {
  const view = linked("See [![cover](/cover.png)](/report.md).", { ...report, status: "missing", id: null }, vi.fn());
  fireEvent.click(screen.getByRole("button", { name: "cover" }));
  expect(view).toHaveBeenCalledExactlyOnceWith(8, expect.objectContaining({ name: cover.name }));
});
