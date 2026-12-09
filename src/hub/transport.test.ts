import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { buildChildEnv } from "../daemon/driver/protocol.ts";

const execFileAsync = promisify(execFile);
const TRANSPORT_URL = new URL("./transport.ts", import.meta.url).href;

describe("hub transport loopback proxy bypass", () => {
  it("bypasses HTTP_PROXY for loopback TCP even when NODE_USE_ENV_PROXY=1 and NO_PROXY is unset", async ({ onTestFinished }) => {
    let daemonHits = 0;
    let proxyHits = 0;
    let proxySawAuth: string | undefined;

    const daemon = createServer((req, res) => {
      daemonHits += 1;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, auth: req.headers.authorization }));
      });
    });
    const proxy = createServer((req, res) => {
      proxyHits += 1;
      proxySawAuth = req.headers.authorization;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hijacked: true }));
    });
    await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => new Promise<void>((resolve) => {
      daemon.closeAllConnections();
      daemon.close(() => resolve());
    }));
    onTestFinished(() => new Promise<void>((resolve) => {
      proxy.closeAllConnections();
      proxy.close(() => resolve());
    }));

    const daemonPort = (daemon.address() as AddressInfo).port;
    const proxyPort = (proxy.address() as AddressInfo).port;

    const script = `
      import { parseHubEndpoint, post } from ${JSON.stringify(TRANSPORT_URL)};
      const target = parseHubEndpoint(${JSON.stringify(`tcp://127.0.0.1:${daemonPort}`)});
      const res = await post(target, "/status", "SECRET_HUB_BEARER_TOKEN", "{}", 3000);
      process.stdout.write(JSON.stringify(res));
    `;

    // Direct invocation with NODE_USE_ENV_PROXY=1 and NO_PROXY unset must never route loopback TCP to HTTP_PROXY.
    const directRes = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
      env: {
        PATH: process.env.PATH ?? "",
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
      },
      encoding: "utf8",
      timeout: 5_000,
    });
    const parsedDirect = JSON.parse(directRes.stdout) as { kind: string; status?: number; body?: string };
    expect(parsedDirect.kind).toBe("response");
    expect(parsedDirect.status).toBe(200);
    expect(JSON.parse(parsedDirect.body ?? "{}")).toEqual({ ok: true, auth: "Bearer SECRET_HUB_BEARER_TOKEN" });
    expect(daemonHits).toBe(1);
    expect(proxyHits).toBe(0);
    expect(proxySawAuth).toBeUndefined();

    // Child fetch() under buildChildEnv with HTTP_PROXY and NO_PROXY=corp.internal must also bypass proxy for 127.0.0.1.
    const childEnv = buildChildEnv(
      { PATH: process.env.PATH ?? "", HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: "corp.internal" },
      undefined,
      process.platform,
    );
    const fetchScript = `
      const r = await fetch(${JSON.stringify(`http://127.0.0.1:${daemonPort}/status`)}, { method: "POST", body: "{}" });
      process.stdout.write(await r.text());
    `;
    const childFetchRes = await execFileAsync(process.execPath, ["--input-type=module", "-e", fetchScript], {
      env: childEnv,
      encoding: "utf8",
      timeout: 5_000,
    });
    expect(JSON.parse(childFetchRes.stdout)).toEqual({ ok: true });
    expect(daemonHits).toBe(2);
    expect(proxyHits).toBe(0);
  });
});
