import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN, HUB_EXIT, hubPath } from "../shared/hub.ts";
import { runHub } from "./cli.ts";

it("sends a resume only to a target that declares it, and checks the number before any request", async () => {
  const requests: Array<{ path: string; body: string }> = [];
  let capabilities: object | undefined;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      requests.push({ path: req.url!, body });
      res.end(JSON.stringify(req.url === hubPath("status") ? { ok: true, data: { role: "pm", turnId: null, workCapabilities: capabilities } } : { ok: true, text: "ok", data: {} }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const env = { [ENV_HUB_TOKEN]: "test", [ENV_HUB_SOCK]: "tcp://127.0.0.1:" + (server.address() as AddressInfo).port };
  const call = async (...argv: string[]) => {
    let error = "";
    const code = await runHub({ env, argv, cwd: process.cwd(), stdin: () => Readable.from(["Go on"]),
      stdout: { write: () => {} }, stderr: { write: s => { error += s; } } });
    return { code, error };
  };
  const send = ["worker", "send", "7", "--resume", "1300", "--stdin"];
  try {
    const old = { version: 1, groups: true, taskGraphs: "full", review: false, takeover: false, resourceClaims: false };
    for (const unsupported of [undefined, old, { ...old, manualResume: "true" }, { ...old, version: 2, manualResume: true }]) {
      capabilities = unsupported;
      for (const argv of [["resume", "1300"], send]) {
        expect(await call(...argv)).toMatchObject({ code: HUB_EXIT.rejected, error: expect.stringContaining("不支持按停止编号恢复") });
        expect(requests.splice(0).map(r => r.path)).toEqual([hubPath("status")]);
      }
    }
    capabilities = { ...old, workerQueue: true, triggerEvents: true, triggerDelivery: true, manualResume: true };
    expect((await call("resume", "1300")).code).toBe(HUB_EXIT.ok);
    expect(await call(...send)).toMatchObject({ code: HUB_EXIT.ok, error: "" });
    const sent = requests.splice(0).filter(r => r.path !== hubPath("status"));
    expect(sent.map(r => r.path)).toEqual([hubPath("resume"), hubPath("worker.send")]);
    expect(JSON.parse(sent[0]!.body)).toEqual({ stopId: 1300 });
    expect(JSON.parse(sent[1]!.body)).toMatchObject({ workerId: 7, resume: 1300, text: "Go on" });
    for (const argv of [["resume"], ["resume", "x"], ["resume", "0"], ["resume", "1", "2"], ["worker", "send", "7", "--resume", "x", "--stdin"], ["worker", "send", "7", "--resume", "--stdin"]]) {
      expect((await call(...argv)).code, argv.join(" ")).toBe(HUB_EXIT.usage);
    }
    expect(requests).toEqual([]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
