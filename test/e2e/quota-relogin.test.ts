// Real daemon with an isolated data directory and fake Claude: a login that changes no file Bellwood watches (the macOS
// keychain case) must still reach the Usage popover the next time the user opens it.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { API_PATHS, QUOTA_REFRESH_MIN_INTERVAL_MS, QUOTA_REFRESH_PARAM, type QuotaResponse } from "../../src/shared/index.ts";
import { Client, makeEnv, sleep, waitUntil, type E2eEnv } from "./harness.ts";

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
  const opened = `${API_PATHS.quota}?${QUOTA_REFRESH_PARAM}=1`;
  const recovered = await waitUntil("Claude usage after re-login", async () => {
    const groups = claudeGroups(await read(opened));
    if (groups.length > 0) return groups;
    await sleep(1_000);
    return undefined;
  }, QUOTA_REFRESH_MIN_INTERVAL_MS + 15_000);
  expect(recovered).toEqual([{ vendor: "claude", id: "claude", windows: { five_hour: { utilization: 0.02, resetsAt, status: "allowed" } } }]);
  expect(await daemon.terminate()).toEqual({ code: 0, signal: null });
}, QUOTA_REFRESH_MIN_INTERVAL_MS + 45_000);

it("forgets the old account's usage when another screen notices an external login without asking for a quota refresh", async () => {
  env = makeEnv({ isolateUserHome: true });
  const claudeDir = join(env.userHome!, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  const login = (expiresAt: number) => writeFileSync(join(claudeDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { expiresAt } }));
  login(1000);
  env.setScript({ subscriptionQuota: { five_hour: { utilization: 40, resets_at: new Date(Date.now() + 3_600_000).toISOString() } } });
  const daemon = await env.start();
  const client = await Client.login(daemon);
  const read = async (path: string) => (await (await client.get(path)).json()) as QuotaResponse;
  await waitUntil("old account usage", async () => claudeGroups(await read(`${API_PATHS.quota}?${QUOTA_REFRESH_PARAM}=1`)).length > 0 || undefined);

  login(2000);
  expect((await client.get(`${API_PATHS.providers}?refresh=1`)).status).toBe(200);
  const switched = await read(API_PATHS.quota);
  expect(claudeGroups(switched)).toEqual([]);
  expect(switched.vendors?.find((v) => v.vendor === "claude")).toEqual({ vendor: "claude", fetchedAt: null, refreshing: false, lastAttempt: null });
  expect(await daemon.terminate()).toEqual({ code: 0, signal: null });
}, 45_000);
