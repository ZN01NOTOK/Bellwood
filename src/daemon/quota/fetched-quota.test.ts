import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import { vendorSpec } from "../../shared/index.ts";
import { queryClaudeQuota } from "../../vendors/claude/quota.ts";
import { queryCodexQuota } from "../../vendors/codex/quota.ts";
import type { VendorQuotaQuery } from "../../vendors/daemon-types.ts";
import { parseFetchedQuota, queryFetchedQuota } from "./fetched-quota.ts";

const spec = vendorSpec("agy").quota!.fetched!;

/** 本机 `agy -p "/usage"` 的实际输出（2026-11-07）。 */
const REAL = [
  "Gemini Models\tWeekly Limit Remaining\t100%\t2026-11-14T09:11:26Z",
  "Gemini Models\tFive Hour Limit Remaining\t100%\t2026-11-07T14:11:26Z",
  "Claude and GPT models\tWeekly Limit Remaining\t40%\t2026-11-13T03:14:53Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t75%\t2026-11-07T18:23:21Z",
  "",
].join("\n");

describe("parseFetchedQuota", () => {
  it("两组各两个窗口：剩余 → 已用（0 到 1），重置时间 → Unix 秒；每组带厂商编号，不带组名（网页从 spec 取）", () => {
    expect(parseFetchedQuota(REAL, spec, "agy")).toEqual({
      groups: [
        {
          vendor: "agy",
          id: "gemini",
          windows: {
            seven_day: { utilization: 0, resetsAt: Date.parse("2026-11-14T09:11:26Z") / 1000, status: "allowed" },
            five_hour: { utilization: 0, resetsAt: Date.parse("2026-11-07T14:11:26Z") / 1000, status: "allowed" },
          },
        },
        {
          vendor: "agy",
          id: "claude_gpt",
          windows: {
            seven_day: { utilization: 0.6, resetsAt: Date.parse("2026-11-13T03:14:53Z") / 1000, status: "allowed" },
            five_hour: { utilization: 0.25, resetsAt: Date.parse("2026-11-07T18:23:21Z") / 1000, status: "allowed" },
          },
        },
      ],
    });
  });

  it("不认识的组、窗口、坏行跳过；一个窗口都没有的组不返回；整段不认识是空", () => {
    const text = ["Other\tWeekly Limit Remaining\t10%\t2026-11-14T09:11:26Z", "Gemini Models\tMonthly\t10%\tx", "Gemini Models\tFive Hour Limit Remaining\tabc\tx", "垃圾"].join("\n");
    expect(parseFetchedQuota(text, spec, "agy")).toEqual({ groups: [] });
    expect(parseFetchedQuota("", spec, "agy")).toEqual({ groups: [] });
  });

  it("重置时间读不出来也留着窗口（resetsAt 0）；百分比夹在 0 到 100", () => {
    const text = "Gemini Models\tFive Hour Limit Remaining\t120%\tsoon";
    expect(parseFetchedQuota(text, spec, "agy").groups[0]!.windows.five_hour).toEqual({ utilization: 0, resetsAt: 0, status: "allowed" });
  });
});

describe("queryFetchedQuota", () => {
  it("程序不存在：报错（上面当失败处理）", async () => {
    await expect(queryFetchedQuota({ vendor: "agy", path: "/nonexistent/agy", spec, cwd: "/tmp" })).rejects.toThrow();
  });
});

describe("provider responses without quota", () => {
  const codexError = (code: number, message: string) => `
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const request = JSON.parse(line);
      if (request.method === "account/rateLimits/read") {
        console.log(JSON.stringify({ id: request.id, error: { code: ${code}, message: ${JSON.stringify(message)} } }));
      }
    });
  `;

  const probes = [
    {
      provider: "Claude",
      script: `
        require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
          const request = JSON.parse(line);
          console.log(JSON.stringify({
            type: "control_response",
            response: {
              subtype: "success",
              request_id: request.request_id,
              response: { rate_limits_available: false, rate_limits: null },
            },
          }));
        });
      `,
      query: queryClaudeQuota,
    },
    {
      provider: "Codex",
      script: codexError(-32600, "chatgpt authentication required to read rate limits"),
      query: queryCodexQuota,
    },
    {
      provider: "Antigravity",
      script: "process.exit(0);",
      query: (options: VendorQuotaQuery) => queryFetchedQuota({ ...options, vendor: "agy", spec }),
    },
  ];

  const usingFixture = async (script: string, run: (options: VendorQuotaQuery) => Promise<void>) => {
    const cwd = mkdtempSync(join(tmpdir(), "quota-probe-"));
    try {
      const path = writeExecutableNodeScript(join(cwd, "fixture"), script);
      await run({ cwd, path, env: process.env, signal: new AbortController().signal, timeoutMs: 5_000 });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };

  it.each(probes)("$provider reports no subscription quota", async ({ script, query }) => {
    await usingFixture(script, async (options) => expect(await query(options)).toBeNull());
  });

  it("keeps a failed Codex usage request retryable", async () => {
    await usingFixture(codexError(-32603, "usage endpoint timed out"), async (options) => {
      await expect(queryCodexQuota(options)).rejects.toThrow("usage endpoint timed out");
    });
  });

  it("recognizes the interactive Antigravity login prompt while it waits for authentication", async () => {
    const script = 'console.error("Authentication required. Please visit the URL to log in:"); setTimeout(() => {}, 60_000);';
    await usingFixture(script, async (options) => {
      await expect(queryFetchedQuota({ ...options, vendor: "agy", spec })).resolves.toBeNull();
    });
  });

  it("keeps an ordinary Antigravity error retryable", async () => {
    await usingFixture('console.error("Error: usage endpoint timed out"); process.exitCode = 1;', async (options) => {
      await expect(queryFetchedQuota({ ...options, vendor: "agy", spec })).rejects.toThrow("Could not read agy quota");
    });
  });
});
