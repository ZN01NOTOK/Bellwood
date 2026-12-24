import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_PREVIEW_TEXT_BYTES } from "../shared/index.ts";
import type { PreviewFile } from "./components/FilePreview.tsx";
import { revokeReadScope } from "./read-scope.ts";
import { isBinaryText, textLimitOf, useFileText } from "./use-file-text.ts";

const URL = "/api/pms/1/files/content?folderId=7&path=a.md";
const answer = vi.fn<typeof fetch>();
const show = (url = URL, enabled = true, limit: number | null = MAX_PREVIEW_TEXT_BYTES) => renderHook((props: { url: string }) => useFileText(props.url, enabled, limit), { initialProps: { url } });

beforeEach(() => {
  answer.mockReset();
  vi.stubGlobal("fetch", answer);
});
afterEach(() => {
  vi.unstubAllGlobals();
  act(() => revokeReadScope({ kind: "session" }));
});

describe("reading a file as text", () => {
  it("asks for a part of a project file, which can have grown since it was listed, and of a large one", () => {
    const file = (over: Partial<PreviewFile>): PreviewFile => ({ name: "a.md", mime: "text/markdown", size: 10, url: URL, target: null, ...over });
    expect(textLimitOf(file({ target: { kind: "project", pmId: 1, folderId: 7, relPath: "a.md" } }))).toBe(MAX_PREVIEW_TEXT_BYTES);
    expect(textLimitOf(file({}))).toBeNull();
    expect(textLimitOf(file({ size: null }))).toBe(MAX_PREVIEW_TEXT_BYTES);
    expect(textLimitOf(file({ size: MAX_PREVIEW_TEXT_BYTES + 1 }))).toBe(MAX_PREVIEW_TEXT_BYTES);
  });

  it("says when only the first part came", async () => {
    answer.mockResolvedValue(new Response("abcd", { status: 206, headers: { "content-range": "bytes 0-3/9" } }));
    const view = show(URL, true, 4);
    await waitFor(() => expect(view.result.current).toEqual({ status: "ready", text: "abcd", truncated: true }));
    expect(new Headers(answer.mock.calls[0]![1]!.headers).get("range")).toBe("bytes=0-3");
  });

  it("takes an empty file for an empty text", async () => {
    answer.mockResolvedValue(new Response(null, { status: 416, headers: { "content-range": "bytes */0" } }));
    const view = show();
    await waitFor(() => expect(view.result.current).toEqual({ status: "ready", text: "", truncated: false }));
  });

  it("tells a file that is gone from one that could not be read", async () => {
    const problem = (status: number, code: string) => Response.json({ error: code, code }, { status });
    answer.mockResolvedValueOnce(problem(404, "not_found"));
    const gone = show();
    await waitFor(() => expect(gone.result.current).toEqual({ status: "error", gone: true }));
    answer.mockResolvedValueOnce(problem(500, "internal"));
    const failed = show();
    await waitFor(() => expect(failed.result.current).toEqual({ status: "error", gone: false }));
    answer.mockRejectedValueOnce(new TypeError("offline"));
    const away = show();
    await waitFor(() => expect(away.result.current).toEqual({ status: "error", gone: false }));
  });

  it("asks for nothing while it is off, and stops asking when its view closes", async () => {
    show(URL, false);
    expect(answer).not.toHaveBeenCalled();
    answer.mockImplementation(() => new Promise(() => {}));
    const view = show();
    await waitFor(() => expect(answer).toHaveBeenCalledOnce());
    view.unmount();
    expect(answer.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  });

  it("drops the text when the reader may no longer see it", async () => {
    answer.mockResolvedValue(new Response("secret"));
    const view = show();
    await waitFor(() => expect(view.result.current).toMatchObject({ text: "secret" }));
    act(() => revokeReadScope({ kind: "session" }));
    expect(view.result.current).toEqual({ status: "error", gone: false });
  });

  it("knows a file that is not text", () => {
    expect(isBinaryText("PK\0\u0003")).toBe(true);
    expect(isBinaryText("# Title\n")).toBe(false);
  });
});
