import { join } from "node:path";
import { expect, it } from "vitest";
import { API_PATHS, type StateSnapshot, type WsServerMessage } from "../../shared/api.ts";
import { encodeChangeStreamQuery } from "../../shared/change-stream.ts";
import { activeTriggerEvents } from "../ledger/trigger-store.ts";
import { workerOpsFixture } from "../ledger/test-helpers.ts";
import { createUiServer } from "./server.ts";
import { loginCookie } from "./test-login.ts";

it("matches concurrent creates by client ID and keeps unkeyed creates independent", async () => {
  const f = workerOpsFixture();
  const options = { token: "trigger-test-token", port: 4319 };
  const host = "127.0.0.1:" + options.port;
  const app = createUiServer({ ...options, ledger: f.ledger, staticDir: f.root, uploadsDir: join(f.root, "uploads"), sentFilesDir: join(f.root, "sent") });
  try {
    const headers = { host, origin: "http://" + host, cookie: await loginCookie(app, options) };
    const post = (query = "?clientId=retry", daily = "09:00") => app.inject({
      method: "POST", url: API_PATHS.pmTriggers(f.pm.pm.id) + query, headers, payload: { name: "Daily", daily, body: "Check" },
    });
    const [first, retry] = await Promise.all([post(), post()]);
    expect(first.statusCode).toBe(201);
    expect(retry.json()).toEqual(first.json());
    expect((await post(undefined, "10:00")).statusCode).toBe(409);
    expect((await post("?clientId=")).statusCode).toBe(400);
    expect((await post("")).statusCode).toBe(201);
    expect((await post("")).statusCode).toBe(201);
    expect(f.ledger.snapshot().triggers).toHaveLength(3);
  } finally {
    await app.close();
    await f.close();
  }
});

it("keeps check commands and untrusted diagnostics off the UI wire, including replay after removal", async () => {
  let sandbox = true;
  const f = workerOpsFixture({ readonlyKernelSandboxed: () => sandbox });
  const options = { token: "trigger-test-token", port: 4319 };
  const host = "127.0.0.1:" + options.port;
  const app = createUiServer({ ...options, ledger: f.ledger, staticDir: f.root, uploadsDir: join(f.root, "uploads"), sentFilesDir: join(f.root, "sent") });
  const sockets: { terminate(): void }[] = [];
  try {
    const headers = { host, origin: "http://" + host, cookie: await loginCookie(app, options) };
    const state = async () => (await app.inject({ method: "GET", url: API_PATHS.state, headers })).json<StateSnapshot>();
    const connect = async (query: string) => {
      const messages: WsServerMessage[] = [];
      sockets.push(await app.injectWS(API_PATHS.ws + query, { headers }, {
        onInit: socket => socket.on("message", data => messages.push(JSON.parse(String(data)))),
      }));
      return messages;
    };
    const command = "echo old-command";
    f.hub("trigger.add", { name: "Old", on: command, body: "Wait" });
    const cursor = await state();
    const live = await connect("");
    const check = "run-check --key=PRIVATE_SENTINEL";
    const { id } = f.hub("trigger.add", { name: "Check", event: { kind: "report", check }, body: "Review" }).data.trigger;
    const url = API_PATHS.trigger(id);
    const enable = (enabled: boolean) => app.inject({ method: "PUT", url, headers, payload: { enabled } });
    f.db.run("UPDATE triggers SET last_status = 'failed', last_error = ? WHERE id = ?", "![PRIVATE](https://example.invalid/SENTINEL)", id);
    const snapshot = await state();
    expect(snapshot.triggers?.find(t => t.name === "Old")?.command).toBe(command);
    const projected = snapshot.triggers?.find(t => t.id === id);
    expect(projected?.event).toEqual({ kind: "report", hasCheck: true });
    expect(() => f.hub("trigger.edit", { triggerId: id, event: projected?.event })).toThrow(/不合法/);
    f.db.run("UPDATE triggers SET last_error = 'timeout' WHERE id = ?", id);
    const paused = await enable(false);
    sandbox = false;
    const denied = await enable(true);
    expect(denied.statusCode).toBe(409);
    sandbox = true;
    const resumed = await enable(true);
    expect(paused.statusCode).toBe(200);
    expect(resumed.statusCode).toBe(200);
    const show = f.hub("trigger.show", { triggerId: id });
    expect(show.data.trigger.event?.check).toBe(check);
    expect(show.text).toContain(check);
    expect(f.hub("trigger.edit", { triggerId: id, body: "Updated" }).data.trigger.event?.check).toBe(check);
    expect(activeTriggerEvents(f.db, f.pm.pm.id, "report", f.now())[0]?.event?.check).toBe(check);
    const deleted = await app.inject({ method: "DELETE", url, headers });
    expect(deleted.statusCode).toBe(204);
    expect(deleted.body).toBe("");
    const replay = await connect(encodeChangeStreamQuery({ bootId: cursor.bootId!, seq: cursor.seq }));
    for (const messages of [live, replay]) {
      await expect.poll(() => messages.some(m => m.type === "trigger.removed" && m.data.triggerId === id)).toBe(true);
    }
    for (const [path, data] of Object.entries({ snapshot, live, replay, paused: paused.body, resumed: resumed.body, denied: denied.body })) {
      expect.soft(JSON.stringify(data), path).not.toMatch(/PRIVATE|SENTINEL|example\.invalid|run-check/);
    }
    const visible = { id, event: { kind: "report", hasCheck: true } };
    expect(projected).toMatchObject({ ...visible, lastError: "Event trigger error" });
    expect(paused.json()).toMatchObject({ ...visible, enabled: false, lastError: "Check timed out" });
    expect(resumed.json()).toMatchObject({ ...visible, enabled: true });
    for (const messages of [live, replay]) {
      const updates = messages.flatMap(m => m.type === "trigger.updated" ? [m.data.trigger] : []);
      expect(updates).toMatchObject([visible, { ...visible, enabled: false }, { ...visible, enabled: true }, { ...visible, body: "Updated" }]);
      for (const update of updates) expect(update.event).not.toHaveProperty("check");
    }
  } finally {
    for (const socket of sockets) socket.terminate();
    await app.close();
    await f.close();
  }
});
