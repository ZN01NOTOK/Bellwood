import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_PATHS, sentFileMime, type StateSnapshot, type WorkerPick } from "../shared/index.ts";
import { App } from "./App.tsx";
import { Composer } from "./components/Composer.tsx";
import { FilePreview, inlineUrl } from "./components/FilePreview.tsx";
import {
  FakeApi,
  FakeWebSocket,
  installFakeWebSocket,
  makeAttachment,
  makeConvSnapshot,
  makePm,
  makeSnapshot,
  makeUserMessage,
  messageChange,
  openFirstConversation,
} from "./test-utils.ts";
import { useStagingStore } from "./upload.ts";
import type { StopControl } from "./useStop.ts";

const PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makePng(name: string, extra = "png"): File {
  return new File([PNG_HEADER, extra], name, { type: "image/png" });
}

function stubObjectUrls() {
  let seq = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    const url = `blob:http://localhost:4317/preview-${++seq}`;
    created.push(url);
    return url;
  });
  const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
    revoked.push(url);
  });
  return { created, revoked, createSpy, revokeSpy };
}

function ComposerHarness({
  initialFiles = [],
  workerPick = null,
  stop,
  onRewind,
  onSend = vi.fn(),
  busy = false,
}: {
  initialFiles?: File[];
  workerPick?: WorkerPick | null;
  stop?: StopControl;
  onRewind?: (stopping: boolean) => boolean;
  onSend?: (text: string, files: File[]) => void | Promise<void>;
  busy?: boolean;
}) {
  const store = useStagingStore<string>();
  const [value, setValue] = useState("");
  const [seeded, setSeeded] = useState(false);
  const slot = store.of("conv-1");
  if (!seeded && initialFiles.length > 0) {
    setSeeded(true);
    slot.add(initialFiles);
  }
  const effectiveStaging = busy ? { ...slot, busy: true } : slot;
  return (
    <Composer
      value={value}
      placeholder="Message…"
      staging={effectiveStaging}
      workerPick={workerPick}
      onWorkerPick={() => {}}
      stop={stop}
      onRewind={onRewind}
      onChange={setValue}
      onSend={onSend}
    />
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

describe("Composer staged image thumbnails and pre-send preview (acceptance)", () => {
  it("renders a staged image as a clickable 56px thumbnail tile with an always-visible non-overlapping Remove button", async () => {
    const { created } = stubObjectUrls();
    const user = userEvent.setup();
    render(<ComposerHarness />);

    const picker = screen.getByLabelText("Choose files") as HTMLInputElement;
    await user.upload(picker, makePng("screenshot.png"));

    const list = screen.getByRole("list", { name: "Files to send" });
    const previewBtn = within(list).getByRole("button", { name: "Preview screenshot.png" });
    const removeBtn = within(list).getByRole("button", { name: "Remove screenshot.png" });
    const thumb = within(previewBtn).getByRole("img", { name: "screenshot.png" });

    expect(previewBtn.closest("li")).toHaveClass("bg-bubble-me");
    expect(thumb).toHaveAttribute("src", created[0]);
    expect(previewBtn).toHaveClass("size-14");
    expect(previewBtn.contains(removeBtn)).toBe(false);
    expect(removeBtn).toHaveClass("touch-target");
    expect(removeBtn.className).not.toMatch(/opacity-0|group-hover:opacity/);
    expect(within(list).getByText("screenshot.png")).toBeInTheDocument();
  });

  it("opens shared FilePreview on thumbnail click with an untouched blob URL, Download, file size, and no server actions", async () => {
    const { created } = stubObjectUrls();
    const user = userEvent.setup();
    const shot = makePng("wireframe.png", "abcdef");
    render(<ComposerHarness />);

    await user.upload(screen.getByLabelText("Choose files") as HTMLInputElement, shot);
    await user.click(screen.getByRole("button", { name: "Preview wireframe.png" }));

    const dialog = screen.getByRole("dialog", { name: "wireframe.png" });
    const fullImg = within(dialog).getByRole("img", { name: "wireframe.png" });
    expect(fullImg.parentElement).toHaveClass("bg-bubble-me");
    expect(fullImg).toHaveAttribute("src", created[0]);
    expect(fullImg.getAttribute("src")).not.toContain("?inline=1");
    expect(fullImg.className).toContain("object-contain");

    const download = within(dialog).getByRole("link", { name: /Download/ });
    expect(download).toHaveAttribute("href", created[0]);
    expect(download).toHaveAttribute("download", "wireframe.png");
    expect(within(dialog).getByRole("status")).toHaveTextContent(`${shot.size} B`);
    expect(within(dialog).queryByRole("button", { name: /Show in Finder/ })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /^Open$/ })).toBeNull();
  });

  it("preserves blob and data URLs in inlineUrl and renders an explicit error message when a FilePreview image fails to decode", () => {
    expect(inlineUrl("blob:http://localhost:4317/item-1")).toBe("blob:http://localhost:4317/item-1");
    expect(inlineUrl("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");

    render(
      <FilePreview
        file={{
          name: "broken.png",
          mime: "image/png",
          size: 16,
          url: "blob:http://localhost:4317/broken-1",
          target: null,
        }}
        open
        onOpenChange={() => {}}
      />,
    );
    const img = screen.getByRole("img", { name: "broken.png" });
    fireEvent.error(img);
    expect(screen.getByText("Can't preview this image")).toBeInTheDocument();
  });

  it("closes only FilePreview on Escape without triggering Composer stop or rewind", async () => {
    stubObjectUrls();
    const user = userEvent.setup();
    const onStop = vi.fn();
    const onRewind = vi.fn(() => true);
    const stop: StopControl = { busy: true, stopping: false, failed: false, onStop, canStop: true };
    render(<ComposerHarness stop={stop} onRewind={onRewind} />);

    await user.upload(screen.getByLabelText("Choose files") as HTMLInputElement, makePng("shot.png"));
    await user.click(screen.getByRole("button", { name: "Preview shot.png" }));
    expect(screen.getByRole("dialog", { name: "shot.png" })).toBeInTheDocument();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "shot.png" })).toBeNull());
    expect(onStop).not.toHaveBeenCalled();
    expect(onRewind).not.toHaveBeenCalled();
  });

  it("handles mixed images, duplicate filenames, uppercase extensionless-type images, non-image chips with title, and workerPick together", async () => {
    const { created, revoked } = stubObjectUrls();
    const user = userEvent.setup();
    const pick: WorkerPick = { vendor: "codex", model: "gpt-5", effort: "high" };
    render(<ComposerHarness workerPick={pick} />);

    await user.upload(screen.getByLabelText("Choose files") as HTMLInputElement, [
      makePng("image.png", "first"),
      makePng("image.png", "second"),
      new File([PNG_HEADER], "PHOTO.JPG", { type: "" }),
      new File(["%PDF"], "spec.pdf", { type: "application/pdf" }),
      new File(["mp4"], "clip.mp4", { type: "video/mp4" }),
    ]);

    const list = screen.getByRole("list", { name: "Files to send" });
    const previewBtns = within(list).getAllByRole("button", { name: /^Preview / });
    expect(previewBtns).toHaveLength(3);
    expect(created).toHaveLength(3);
    expect(within(list).getByText("spec.pdf")).toHaveAttribute("title", "spec.pdf");
    expect(within(list).getByText("clip.mp4")).toHaveAttribute("title", "clip.mp4");

    const removeSameName = within(list).getAllByRole("button", { name: "Remove image.png" });
    expect(removeSameName).toHaveLength(2);
    await user.click(removeSameName[0]!);
    expect(revoked).toEqual([created[0]]);
    expect(within(list).getAllByRole("button", { name: /^Preview / })).toHaveLength(2);
  });

  it("degrades an unreadable or corrupt staged image to a readable error chip and still allows preview inspection and removal", async () => {
    stubObjectUrls();
    const user = userEvent.setup();
    render(<ComposerHarness />);

    await user.upload(
      screen.getByLabelText("Choose files") as HTMLInputElement,
      new File(["corrupt-bytes"], "broken.png", { type: "image/png" }),
    );

    const thumb = screen.getByRole("img", { name: "broken.png" });
    fireEvent.error(thumb);

    const list = screen.getByRole("list", { name: "Files to send" });
    expect(within(list).getByText("Can't preview")).toBeInTheDocument();
    expect(within(list).getByText("broken.png")).toHaveAttribute("title", "broken.png");

    await user.click(within(list).getByRole("button", { name: "Preview broken.png" }));
    const dialog = screen.getByRole("dialog", { name: "broken.png" });
    fireEvent.error(within(dialog).getByRole("img", { name: "broken.png" }));
    expect(within(dialog).getByText("Can't preview this image")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await user.click(within(list).getByRole("button", { name: "Remove broken.png" }));
    expect(screen.queryByRole("list", { name: "Files to send" })).toBeNull();
  });

  it("locks Remove while uploading and closes an open preview when the file is cleared on send", async () => {
    stubObjectUrls();
    const user = userEvent.setup();
    let releaseSend!: () => void;
    const onSend = vi.fn(
      (_text: string, _files: File[]) =>
        new Promise<void>((resolve) => {
          releaseSend = resolve;
        }),
    );

    function SendLifecycleHarness() {
      const store = useStagingStore<string>();
      const [value, setValue] = useState("");
      const slot = store.of("conv-1");
      return (
        <Composer
          value={value}
          placeholder="Message…"
          staging={slot}
          onChange={setValue}
          onSend={(text, files) =>
            onSend(text, files).then(() => {
              slot.removeSent(files);
            })
          }
        />
      );
    }

    render(<SendLifecycleHarness />);
    await user.upload(screen.getByLabelText("Choose files") as HTMLInputElement, makePng("upload.png"));
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(screen.getByRole("button", { name: "Remove upload.png" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Preview upload.png" }));
    expect(screen.getByRole("dialog", { name: "upload.png" })).toBeInTheDocument();

    await act(async () => {
      releaseSend();
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "upload.png" })).toBeNull());
  });

  it("supports two consecutive image turns and preserves staged thumbnails across conversation switches in full App", async () => {
    const { created, revoked } = stubObjectUrls();
    const user = userEvent.setup();
    const snapshot: StateSnapshot = makeSnapshot({
      pms: [makePm({ id: 1, name: "Alpha" }), makePm({ id: 2, name: "Beta" })],
      conversations: [
        makeConvSnapshot([], { conversation: { id: 1, pmId: 1, title: "Alpha" } }),
        makeConvSnapshot([], { conversation: { id: 2, pmId: 2, title: "Beta" } }),
      ],
    });
    openFirstConversation(snapshot);
    const api = new FakeApi(snapshot);
    api.install();
    installFakeWebSocket();

    render(<App />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());

    const picker = () => screen.getByLabelText("Choose files") as HTMLInputElement;
    const sendBtn = () => screen.getByRole("button", { name: "Send" });

    // Turn 1: attach, preview, close, send -> revokes Turn 1 blob URL.
    await user.upload(picker(), makePng("turn-1.png", "1"));
    const firstUrl = created[0]!;
    expect(screen.getByRole("img", { name: "turn-1.png" })).toHaveAttribute("src", firstUrl);
    await user.click(screen.getByRole("button", { name: "Preview turn-1.png" }));
    expect(screen.getByRole("dialog", { name: "turn-1.png" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(sendBtn());
    await waitFor(() => expect(revoked).toContain(firstUrl));

    const firstPost = api.callsTo("POST", /\/messages$/)[0]!.body as { clientId: string };
    act(() =>
      FakeWebSocket.last.push(
        messageChange(
          10,
          "message.created",
          makeUserMessage({
            id: 10,
            conversationId: 1,
            text: "",
            dedupeKey: `client:1:${firstPost.clientId}`,
            meta: { attachments: [makeAttachment({ id: "0000000000000001", name: "turn-1.png", mime: "image/png" })] },
          }),
        ),
      ),
    );

    // Turn 2: paste second image, switch to Beta and back to Alpha without recreating URL, then send.
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.paste(box, { clipboardData: { files: [makePng("turn-2.png", "2")], types: ["Files"], getData: () => "" } });
    const secondUrl = created[1]!;
    expect(screen.getByRole("img", { name: "turn-2.png" })).toHaveAttribute("src", secondUrl);

    const nav = screen.getByRole("navigation", { name: "Projects" });
    const pmBtn = (name: RegExp) => within(nav).getAllByRole("button", { name }).find((b) => !b.closest(".row-shortcuts"))!;
    await user.click(pmBtn(/Beta/));
    expect(screen.queryByRole("img", { name: "turn-2.png" })).toBeNull();
    await user.click(pmBtn(/Alpha/));
    expect(screen.getByRole("img", { name: "turn-2.png" })).toHaveAttribute("src", secondUrl);
    expect(created).toHaveLength(2);

    await user.click(sendBtn());
    await waitFor(() => expect(revoked).toContain(secondUrl));
  });
});

describe("regression (unchanged existing rules)", () => {
  it("keeps non-image staged files as flat text/video chips with no img element", async () => {
    const user = userEvent.setup();
    render(<ComposerHarness />);
    await user.upload(screen.getByLabelText("Choose files") as HTMLInputElement, [
      new File(["notes"], "notes.txt", { type: "text/plain" }),
      new File(["video"], "demo.mp4", { type: "video/mp4" }),
    ]);
    const list = screen.getByRole("list", { name: "Files to send" });
    expect(within(list).queryByRole("img")).toBeNull();
    expect(within(list).getByText("notes.txt")).toBeInTheDocument();
    expect(within(list).getByText("demo.mp4")).toBeInTheDocument();
  });

  it("keeps appending ?inline=1 for server HTTP sent-file URLs in FilePreview", () => {
    const url = API_PATHS.sentFile("0123456789abcdef", "chart.png");
    expect(inlineUrl(url)).toBe(`${url}?inline=1`);
    render(
      <FilePreview
        file={{ name: "chart.png", mime: sentFileMime("chart.png"), size: 120, url, target: null }}
        open
        onOpenChange={() => {}}
      />,
    );
    expect(screen.getByRole("img", { name: "chart.png" })).toHaveAttribute("src", `${url}?inline=1`);
  });

  it("keeps resting Composer single-row layout unchanged when no files are staged", () => {
    const { container } = render(<ComposerHarness />);
    expect(container.firstElementChild).toHaveAttribute("data-multiline", "false");
    expect(screen.queryByRole("list", { name: "Files to send" })).toBeNull();
  });
});
