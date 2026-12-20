import { join } from "node:path";
import { expect, it } from "vitest";
import { API_PATHS } from "../../shared/api.ts";
import { workerOpsFixture } from "../ledger/test-helpers.ts";
import { createUiServer } from "./server.ts";

it("serves the same scoped pages through authenticated GET and rejects mixed, stale and foreign queries", async () => {
  const f = workerOpsFixture();
  const token = "group-route-test-token";
  const host = "127.0.0.1:4319";
  const app = createUiServer({ ledger: f.ledger, token, port: 4319, staticDir: f.root,
    uploadsDir: join(f.root, "uploads"), sentFilesDir: join(f.root, "sent") });
  try {
    const pmId = f.pm.pm.id;
    const other = f.ledger.createPm({ name: "Other", persona: "" });
    const job = { title: "Investigate", task: "Find out", noWorktree: true };
    const first = f.hub("worker.start", { ...job, newGroup: "Export", requestId: "one" }).data.worker;
    const groupId = first.taskGroup!.id;
    f.hub("worker.start", { ...job, groupId, requestId: "two" });
    const url = API_PATHS.taskGroups(pmId, { groupId, section: "active", limit: 1 });
    expect((await app.inject({ method: "GET", url, headers: { host } })).statusCode).toBe(401);
    const login = await app.inject({ method: "GET", url: "/auth?token=" + token, headers: { host } });
    const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    const get = (path: string) => app.inject({ method: "GET", url: path, headers: { host, cookie } });
    expect((await get(API_PATHS.state)).json().workCapabilities).toMatchObject({ groups: true, windows: true });
    const page = (await get(url)).json();
    expect(page).toEqual(f.ledger.taskGroupPage(pmId, { groupId, section: "active", limit: 1 }));
    expect((await get(url + "&cursor=" + page.next)).json().items[0].workerId).toBe(first.id);
    expect((await get(url + "&history=true")).statusCode).toBe(400);
    expect((await get(url + "&groupId=2")).statusCode).toBe(400);
    expect((await get(url + "&pmId=2")).statusCode).toBe(400);
    expect((await get(API_PATHS.taskGroups(other.pm.id, { groupId }))).statusCode).toBe(404);
    f.hub("worker.end", { workerId: first.id });
    expect((await get(url + "&cursor=" + page.next)).statusCode).toBe(409);
    const byName = API_PATHS.taskGroups(pmId, { name: "Export" });
    expect((await get(byName)).json()).toEqual(f.hub("group.show", { name: "Export" }).data);
    const members = { window: "members", groupId, section: "history", around: "worker:" + first.id } as const;
    const anchored = API_PATHS.taskGroups(pmId, members);
    expect((await app.inject({ method: "GET", url: anchored, headers: { host } })).statusCode).toBe(401);
    expect((await get(anchored)).json().items).toMatchObject([{ workerId: first.id }]);
    expect((await get(API_PATHS.taskGroups(other.pm.id, members))).statusCode).toBe(404);
    expect((await get(anchored + "&messageId=1")).statusCode).toBe(400);
    expect((await get(API_PATHS.taskGroups(other.pm.id, { window: "workers", search: "#" + first.id }))).json().items).toEqual([]);
  } finally {
    await app.close();
    await f.close();
  }
});
