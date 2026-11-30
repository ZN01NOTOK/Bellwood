import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRepoLock } from "./index.ts";

let root: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-repo-lock-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("createRepoLock", () => {
  it("RL1: serializes same-repo work FIFO (including symlinks), runs distinct repos concurrently, and aborts queued waiters without stranding later tasks", async () => {
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });

    let repoAAlias = repoA;
    if (process.platform !== "win32") {
      repoAAlias = join(root, "repo-a-link");
      symlinkSync(repoA, repoAAlias);
    }

    const lock = createRepoLock();
    const events: string[] = [];
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstEnteredReady = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });

    const first = lock.run(repoA, async () => {
      events.push("a1:start");
      firstEntered();
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      events.push("a1:end");
      return "a1";
    });

    await firstEnteredReady;

    const queuedController = new AbortController();
    const queuedAborted = lock.run(
      repoAAlias,
      async () => {
        events.push("a-aborted:should-not-run");
        return "never";
      },
      queuedController.signal,
    );

    const third = lock.run(repoAAlias, async () => {
      events.push("a3:start");
      throw new Error("boom");
    });

    const fourth = lock.run(repoA, async () => {
      events.push("a4:start");
      return "a4";
    });

    // Distinct repository must proceed immediately without waiting for Repo A.
    const repoBResult = await lock.run(repoB, async () => {
      events.push("b1:run");
      return "b1";
    });
    expect(repoBResult).toBe("b1");
    expect(events).toEqual(["a1:start", "b1:run"]);

    queuedController.abort();
    await expect(queuedAborted).rejects.toMatchObject({ name: "AbortError" });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      lock.run(
        repoB,
        async () => {
          events.push("b-aborted:should-not-run");
          return "never";
        },
        preAborted.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });

    releaseFirst();
    await expect(first).resolves.toBe("a1");
    await expect(third).rejects.toThrow("boom");
    await expect(fourth).resolves.toBe("a4");
    expect(events).toEqual(["a1:start", "b1:run", "a1:end", "a3:start", "a4:start"]);
  });
});
