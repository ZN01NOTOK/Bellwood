import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { vendorSpec } from "../../shared/index.ts";
import { killChildAndWait } from "../driver/process.ts";
import { spawnOwnedProcess } from "../platform/index.ts";
import { queryFetchedQuota } from "./fetched-quota.ts";

vi.mock(import("../platform/index.ts"), async (original) => ({ ...await original(), spawnOwnedProcess: vi.fn() }));
vi.mock(import("../driver/process.ts"), async (original) => ({ ...await original(), killChildAndWait: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it.each([true, false])("classifies a probe across its deadline (sign-in prompt: %s)", async (signedOut) => {
  vi.useFakeTimers();
  const child = Object.assign(new ChildProcess(), {
    pid: 1234, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  vi.mocked(spawnOwnedProcess).mockReturnValue({ child, detached: false });
  vi.mocked(killChildAndWait).mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 5)));
  let settled = false;
  const result = queryFetchedQuota({ vendor: "agy", spec: vendorSpec("agy").quota!.fetched!, path: "agy", cwd: ".", timeoutMs: 100 })
    .catch((error: unknown) => error)
    .finally(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(99);
  child.stderr.write(signedOut ? "Authentication required. Please visit the URL to log in:" : "Reading usage");
  await vi.advanceTimersByTimeAsync(2);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(5);
  if (signedOut) expect(await result).toBeNull();
  else expect(await result).toEqual(new Error("Command timed out after 100ms"));
  expect(killChildAndWait).toHaveBeenCalledTimes(1);
});
