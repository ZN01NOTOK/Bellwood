import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ATTACHMENTS_TOO_MANY_MESSAGE, MAX_ATTACHMENTS_PER_MESSAGE, MAX_UPLOAD_BYTES, UPLOAD_CLIENT_CONCURRENCY } from "../shared/index.ts";
import { localClient } from "./client.ts";
import { fakeDropData, fakeFileEntry, fakeFolderEntry } from "./test-utils.ts";
import { formatBytes, readDropped, stageFiles, uploadThenSend, useDraftStore, type DroppedData, type IncomingFiles } from "./upload.ts";

afterEach(() => vi.unstubAllGlobals());

const upload = (files: File[]) => uploadThenSend(files, { client: localClient, held: () => true }, (attachments) => attachments);

const file = (name: string, content = "x") => new File([content], name);
const sized = (name: string, size: number) => Object.defineProperty(file(name), "size", { value: size }) as File;

describe("加文件时检查", () => {
  it("正常的文件都加进去，按顺序，各有各的 key（同名也一样）", () => {
    const { files, notice } = stageFiles([], [file("a.txt"), file("a.txt")]);
    expect(notice).toBeNull();
    expect(files.map((f) => f.file.name)).toEqual(["a.txt", "a.txt"]);
    expect(new Set(files.map((f) => f.key)).size).toBe(2);
  });

  it("接在已有的后面，不改传进来的数组", () => {
    const current = stageFiles([], [file("a.txt")]).files;
    const next = stageFiles(current, [file("b.txt")]).files;
    expect(current).toHaveLength(1);
    expect(next.map((f) => f.file.name)).toEqual(["a.txt", "b.txt"]);
  });

  it("空文件、超过 100 MB 的不加，提示带文件名；刚好 100 MB 加", () => {
    const { files, notice } = stageFiles([], [new File([], "空.txt"), sized("大.mov", MAX_UPLOAD_BYTES + 1), sized("刚好.bin", MAX_UPLOAD_BYTES), file("好.txt")]);
    expect(files.map((f) => f.file.name)).toEqual(["刚好.bin", "好.txt"]);
    expect(notice).toBe("\"空.txt\" is empty, skipped; \"大.mov\" is over 100 MB, skipped");
  });

  it("Mac 录屏、手机视频（几十 MB 的 .mov、.mp4、.m4v、.webm，MIME 可能是空的）照常加进去", () => {
    const video = (name: string, type: string, mb: number) => Object.defineProperty(new File(["x"], name, { type }), "size", { value: mb * 1024 * 1024 }) as File;
    const incoming = [
      video("录屏 2026-11-19 14.42.03.mov", "video/quicktime", 38),
      video("微信视频.mp4", "", 26),
      video("clip.m4v", "video/x-m4v", 21),
      video("demo.webm", "video/webm", 45),
    ];
    const { files, notice } = stageFiles([], incoming);
    expect(notice).toBeNull();
    expect(files.map((f) => f.file)).toEqual(incoming);
  });

  it("超出一条消息的个数上限：多的不加", () => {
    const { files, notice } = stageFiles([], Array.from({ length: MAX_ATTACHMENTS_PER_MESSAGE + 3 }, (_, i) => file(`${i}.txt`)));
    expect(files).toHaveLength(MAX_ATTACHMENTS_PER_MESSAGE);
    expect(notice).toBe(`${ATTACHMENTS_TOO_MANY_MESSAGE}; extra files skipped`);
  });
  it("readDropped 给的原因排在被拒文件的前面", () => {
    const { notice } = stageFiles([], [new File([], "空.txt")], ["Folder \"素材\" is empty, skipped"]);
    expect(notice).toBe("Folder \"素材\" is empty, skipped; \"空.txt\" is empty, skipped");
  });
});

describe("读拖进来、粘进来的文件和文件夹", () => {
  const read = async (data: DroppedData) => {
    const deliver = vi.fn<(incoming: IncomingFiles) => void>();
    readDropped(data, deliver);
    // A folder is handed over at once too, so its reading counts for whoever took it.
    expect(deliver).toHaveBeenCalledTimes(1);
    const incoming = await deliver.mock.calls[0]![0];
    const { files, skipped } = Array.isArray(incoming) ? { files: incoming, skipped: [] } : incoming;
    return { names: files.map((f) => f.name), skipped };
  };

  it("只有文件：同步交出去，不等", () => {
    const deliver = vi.fn();
    readDropped(fakeDropData([file("a.txt"), file("b.png")]), deliver);
    expect(deliver).toHaveBeenCalledWith([expect.objectContaining({ name: "a.txt" }), expect.objectContaining({ name: "b.png" })]);
  });

  it("没有 items（老浏览器）：照 files 交出去", () => {
    const deliver = vi.fn();
    readDropped({ files: [file("a.txt")] as unknown as FileList }, deliver);
    expect(deliver).toHaveBeenCalledWith([expect.objectContaining({ name: "a.txt" })]);
  });

  it("文件夹：往里读（含子文件夹，先上层），跳过 .DS_Store 这类隐藏文件，不当成空文件", async () => {
    const assets = fakeFolderEntry("citrus_xiaohongshu_assets", [
      fakeFileEntry(file(".DS_Store")),
      fakeFolderEntry("封面", [fakeFileEntry(file("cover.png"))]),
      fakeFileEntry(file("1.jpg")),
      fakeFileEntry(file("2.jpg")),
    ]);
    expect(await read(fakeDropData([file("说明.txt"), assets]))).toEqual({ names: ["说明.txt", "1.jpg", "2.jpg", "cover.png"], skipped: [] });
  });

  it("readEntries 分批给：每一批都读到", async () => {
    const many = Array.from({ length: 5 }, (_, i) => fakeFileEntry(file(`${i}.txt`)));
    const { names } = await read(fakeDropData([fakeFolderEntry("素材", many, { batch: 2 })]));
    expect(names).toEqual(["0.txt", "1.txt", "2.txt", "3.txt", "4.txt"]);
  });

  it("空文件夹（只有隐藏文件也算）：说是空文件夹，不说是空文件", async () => {
    const { names, skipped } = await read(fakeDropData([fakeFolderEntry("素材", [fakeFileEntry(file(".DS_Store"))])]));
    expect(names).toEqual([]);
    expect(skipped).toEqual(["Folder \"素材\" is empty, skipped"]);
  });

  it("读不出来的文件夹：说读不出来，别的照常加", async () => {
    const { names, skipped } = await read(fakeDropData([fakeFolderEntry("锁着的", [], { broken: true }), file("a.txt")]));
    expect(names).toEqual(["a.txt"]);
    expect(skipped).toEqual(["Couldn't read folder \"锁着的\", skipped"]);
  });

  it(`文件很多的文件夹：读到比上限（${MAX_ATTACHMENTS_PER_MESSAGE} 个）多一个就停，好让 stageFiles 报“最多带几个”`, async () => {
    const many = Array.from({ length: 50 }, (_, i) => fakeFileEntry(file(`${i}.txt`)));
    const { names } = await read(fakeDropData([fakeFolderEntry("大文件夹", many)]));
    expect(names).toHaveLength(MAX_ATTACHMENTS_PER_MESSAGE + 1);
    expect(stageFiles([], names.map((n) => file(n))).notice).toBe(`${ATTACHMENTS_TOO_MANY_MESSAGE}; extra files skipped`);
  });
});

describe("文件大小的写法", () => {
  it("B、KB、MB", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(300 * 1024)).toBe("300 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
    expect(formatBytes(20 * 1024 * 1024)).toBe("20 MB");
  });
});

describe("发送时上传", () => {
  it("按原来的顺序返回上传结果；一个失败整个抛错，错误里带文件名和原因（中文）", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const name = new URL(url, "http://x").searchParams.get("name");
        if (name === "坏.txt") return new Response(JSON.stringify({ error: "internal_error" }), { status: 500 });
        return new Response(JSON.stringify({ id: `id${++n}`, name, path: `/p/${name}`, size: 1, mime: "x" }), { status: 200 });
      }),
    );
    const ok = await upload([file("甲.txt"), file("乙.txt")]);
    expect(ok.map((a) => a.name)).toEqual(["甲.txt", "乙.txt"]);
    await expect(upload([file("甲.txt"), file("坏.txt")])).rejects.toThrow("\"坏.txt\" failed to upload: 守护进程出了意外的错，已记进日志，重试一次；还不行看日志");
  });
});

describe("上传并发", () => {
  it(`最多同时传 ${UPLOAD_CLIENT_CONCURRENCY} 个，结果顺序不变`, async () => {
    let running = 0;
    let peak = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 10));
        running--;
        const name = new URL(url, "http://x").searchParams.get("name");
        return new Response(JSON.stringify({ id: name, name, path: `/p/${name}`, size: 1, mime: "x" }), { status: 200 });
      }),
    );
    const names = Array.from({ length: 10 }, (_, i) => `f${i}.txt`);
    const result = await upload(names.map((n) => file(n)));
    expect(result.map((a) => a.name)).toEqual(names);
    expect(peak).toBe(UPLOAD_CLIENT_CONCURRENCY);
  });

  it("有一个失败后不再开始新的上传，等其余在途请求结束再报错且不发送", async () => {
    const files = Array.from({ length: 10 }, (_, i) => file(`f${i}.txt`));
    const firstBatch = ["f0.txt", "f1.txt", "f2.txt"];
    const started: string[] = [];
    const reply: ((response: Response) => void)[] = [];
    const responses = firstBatch.map(() => new Promise<Response>((resolve) => reply.push(resolve)));
    const success = (name: string) => Response.json({ id: name, name, path: name, size: 1, mime: "x" });
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      const name = new URL(url, "http://x").searchParams.get("name")!;
      started.push(name);
      return responses.shift() ?? Promise.resolve(success(name));
    }));
    const send = vi.fn();
    const result = uploadThenSend(files, { client: localClient, held: () => true }, send);
    const settled = vi.fn();
    void result.then(settled, settled);

    // Let each response's promise chain drain before releasing the next one.
    const checkpoint = async () => {
      await new Promise((resolve) => setTimeout(resolve));
      return { started: [...started], settled: settled.mock.calls.length };
    };
    const initial = [...started];
    reply[0]!(Response.json({ error: "x" }, { status: 500 }));
    const afterFailure = await checkpoint();
    reply[1]!(success("f1.txt"));
    const afterSecond = await checkpoint();
    reply[2]!(success("f2.txt"));
    const final = await checkpoint();

    expect(initial).toEqual(firstBatch);
    expect(afterFailure).toEqual({ started: firstBatch, settled: 0 });
    expect(afterSecond).toEqual({ started: firstBatch, settled: 0 });
    expect(final).toEqual({ started: firstBatch, settled: 1 });
    await expect(result).rejects.toThrow("\"f0.txt\" failed to upload: 出错了（500）");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("whoever the files are for ends while they upload", () => {
  /** Answers one upload at a time, in the order they started. */
  function begin(count: number, options: { ended?: () => Error } = {}) {
    let here = true;
    const started: string[] = [];
    const waiting: ((response: Response) => void)[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => {
      started.push(new URL(url, "http://x").searchParams.get("name")!);
      return new Promise<Response>((resolve) => waiting.push(resolve));
    }));
    const send = vi.fn((attachments: { name: string }[]) => attachments.map(({ name }) => name));
    const result = uploadThenSend(Array.from({ length: count }, (_, i) => file(String(i))), { client: localClient, held: () => here, ...options }, send);
    result.catch(() => {});
    const answer = async (reply = (i: number) => Response.json({ name: String(i) })) => {
      waiting.shift()!(reply(started.length - waiting.length - 1));
      await new Promise((resolve) => setTimeout(resolve));
    };
    return { started, send, result, answer, end: () => (here = false) };
  }

  it("asks again before each upload, and lets those already out finish", async () => {
    const { started, send, result, answer, end } = begin(6);
    await answer();
    expect(started).toEqual(["0", "1", "2", "3"]);
    end();
    for (let left = 3; left > 0; left--) await answer();
    await expect(result).rejects.toMatchObject({ code: "access_revoked" });
    expect(started).toEqual(["0", "1", "2", "3"]);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([["finishes", undefined], ["fails", () => Response.json({ error: "x" }, { status: 503 })]])("sends nothing after the last upload when that one %s, and says that it ended", async (_how, reply) => {
    const { send, result, answer, end } = begin(1, { ended: () => new Error("it ended") });
    end();
    await answer(reply);
    await expect(result).rejects.toThrow("it ended");
    expect(send).not.toHaveBeenCalled();
  });

  it("starts nothing for one that has ended already", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const send = vi.fn();
    await expect(uploadThenSend([file("a")], { client: localClient, held: () => false }, send)).rejects.toMatchObject({ code: "access_revoked" });
    expect(fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("useDraftStore：发出或删除对话后回收空槽", () => {
  it("有订阅时返回同一个 DraftSlot；发出清空且取消订阅后回收，删除对话（retain）也清掉", () => {
    const { result } = renderHook(() => useDraftStore<string>());
    const drafts = result.current;
    const s1 = drafts.of("1");
    const unsub = s1.store.subscribe(() => {});
    expect(drafts.of("1")).toBe(s1);
    s1.set("草稿");
    s1.setPick({ vendor: "claude", model: "opus", effort: "high" });
    unsub();
    // 有内容或有标签时切走（无订阅）仍保留
    expect(drafts.of("1")).toBe(s1);
    expect(drafts.of("1").get()).toBe("草稿");
    expect(drafts.of("1").getPick()).toEqual({ vendor: "claude", model: "opus", effort: "high" });

    // 发出后清空，无订阅时自动从 Map 回收
    s1.set("");
    s1.setPick(null);
    expect(drafts.of("1")).not.toBe(s1);

    // 旧槽回收后才收尾的回答，不能带走接替它的新槽
    const next = drafts.of("1");
    next.set("新写的");
    s1.clearIfMatch("");
    expect(drafts.of("1")).toBe(next);

    // 删除对话（retain）时，即使有未发草稿和标签也一并清掉
    const s2 = drafts.of("2");
    s2.set("未发");
    s2.setPick({ vendor: "claude", model: null, effort: null });
    act(() => drafts.retain((k) => k !== "2"));
    const s2After = drafts.of("2");
    expect(s2After).not.toBe(s2);
    expect(s2After.get()).toBe("");
    expect(s2After.getPick()).toBeNull();
  });
});
