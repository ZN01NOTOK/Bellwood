// Real daemon with an isolated data directory and fake Claude: a login that changes no file Bellwood watches (the macOS
// keychain case) must still reach the Usage popover the next time the user opens it.
import { afterEach, expect, it } from "vitest";
import { API_PATHS, QUOTA_REFRESH_PARAM, type QuotaResponse } from "../../src/shared/index.ts";
import { Client, makeEnv, waitUntil, type E2eEnv } from "./harness.ts";

let env: E2eEnv;
afterEach(async () => {
  await env?.cleanup();
});

const claudeGroups = (quota: QuotaResponse) => quota.groups.filter((g) => g.vendor === "claude");

it("shows the re-logged-in Claude usage when Usage opens after a logged-out startup probe", async () => {
  env = makeEnv();
  const daemon = await env.start();
  const client = await Client.login(daemon);
  const usageProbes = () => env.log().filter((entry) => entry.kind === "stdin" && entry.line.includes('"subtype":"get_usage"')).length;
  await waitUntil("startup quota probe", () => usageProbes() > 0 || undefined);
  const read = async (path: string) => (await (await client.get(path)).json()) as QuotaResponse;
  const loggedOut = await waitUntil("logged-out answer settles", async () => {
    const quota = await read(API_PATHS.quota);
    return quota.vendors?.find((v) => v.vendor === "claude")?.refreshing === true ? undefined : quota;
  });
  expect(claudeGroups(loggedOut)).toEqual([]);
  expect.soft(loggedOut.vendors?.find((v) => v.vendor === "claude")?.lastAttempt?.outcome).toBe("unavailable");

  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  env.setScript({ subscriptionQuota: { five_hour: { utilization: 2, resets_at: new Date(resetsAt * 1000).toISOString() } } });
  const opened = await read(`${API_PATHS.quota}?${QUOTA_REFRESH_PARAM}=1`);
  expect(opened.vendors?.find((v) => v.vendor === "claude")?.refreshing).toBe(true);
  const recovered = await waitUntil("Claude usage after re-login", async () => {
    const quota = await read(API_PATHS.quota);
    return quota.vendors?.find((v) => v.vendor === "claude")?.refreshing === true ? undefined : claudeGroups(quota);
  });
  expect(recovered).toEqual([{ vendor: "claude", id: "claude", windows: { five_hour: { utilization: 0.02, resetsAt, status: "allowed" } } }]);
  expect(await daemon.terminate()).toEqual({ code: 0, signal: null });
}, 45_000);
