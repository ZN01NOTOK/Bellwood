import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BELLWOOD_CODEX_PROTOCOL_CONTRACT,
  CODEX_PINNED_PROTOCOL_VERSION,
  diffJsonSchemaTrees,
  evaluateCodexProtocolDrift,
  evaluateJsonSchemaDrift,
} from "./protocol-snapshot.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeJson(dir: string, rel: string, value: unknown): void {
  const full = join(dir, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, JSON.stringify(value, null, 2));
}

function writeBaselineCodexSchemas(dir: string): void {
  const clientRequests = BELLWOOD_CODEX_PROTOCOL_CONTRACT.clientRequests.map((method) => ({
    type: "object",
    required: ["id", "method", "params"],
    properties: {
      id: { type: ["string", "integer"] },
      method: { type: "string", enum: [method] },
      params: { $ref: `#/definitions/${method.replaceAll("/", "_")}Params` },
    },
  }));
  const clientDefs: Record<string, unknown> = Object.fromEntries(
    BELLWOOD_CODEX_PROTOCOL_CONTRACT.clientRequests.map((method) => [
      `${method.replaceAll("/", "_")}Params`,
      method === "thread/start"
        ? {
            type: "object",
            properties: {
              cwd: { type: ["string", "null"] },
              model: { type: ["string", "null"] },
              developerInstructions: { type: ["string", "null"] },
              sandbox: { type: ["string", "null"] },
              approvalPolicy: { type: ["string", "null"] },
              config: { type: ["object", "null"] },
            },
          }
        : method === "turn/start"
          ? {
              type: "object",
              required: ["threadId", "input"],
              properties: {
                threadId: { type: "string" },
                input: { type: "array" },
                cwd: { type: ["string", "null"] },
                model: { type: ["string", "null"] },
                effort: { type: ["string", "null"] },
                summary: { type: ["string", "null"] },
                sandboxPolicy: { type: ["object", "null"] },
              },
            }
          : { type: "object", properties: {} },
    ]),
  );
  clientDefs.ThreadListParams = {
    type: "object",
    properties: {
      useStateDbOnly: {
        type: "boolean",
        description: "If true, return from the state DB without scanning JSONL rollouts to repair thread metadata.",
      },
    },
  };
  writeJson(dir, "ClientRequest.json", { oneOf: clientRequests, definitions: clientDefs });

  const serverNotificationDefs: Record<string, unknown> = {
    CodexErrorInfo: {
      anyOf: [
        {
          type: "string",
          enum: ["contextWindowExceeded", "usageLimitExceeded", "rateLimitExceeded", "other"],
        },
      ],
    },
    AgentMessageDisplay: {
      type: "object",
      required: ["action"],
      properties: { action: { type: "string" } },
    },
    ThreadItem: {
      oneOf: [
        {
          type: "object",
          title: "CommandExecutionThreadItem",
          required: ["id", "type", "command"],
          properties: {
            id: { type: "string" },
            type: { type: "string", enum: ["commandExecution"] },
            command: { type: "string" },
            commandActions: { type: "array" },
            cwd: { type: "string" },
            aggregatedOutput: { type: ["string", "null"] },
          },
        },
        {
          type: "object",
          title: "FileChangeThreadItem",
          required: ["id", "type", "changes"],
          properties: {
            id: { type: "string" },
            type: { type: "string", enum: ["fileChange"] },
            changes: { type: "array" },
          },
        },
        {
          type: "object",
          title: "McpToolCallThreadItem",
          required: ["id", "type", "server", "tool", "arguments", "status"],
          properties: {
            id: { type: "string" },
            type: { type: "string", enum: ["mcpToolCall"] },
            server: { type: "string" },
            tool: { type: "string" },
            arguments: { type: "object" },
            status: { type: "string" },
          },
        },
        {
          type: "object",
          title: "WebSearchThreadItem",
          required: ["id", "type", "query"],
          properties: {
            id: { type: "string" },
            type: { type: "string", enum: ["webSearch"] },
            query: { type: "string" },
            action: { type: ["object", "null"] },
          },
        },
        {
          type: "object",
          title: "AgentMessageThreadItem",
          required: ["id", "type", "text"],
          properties: {
            id: { type: "string" },
            type: { type: "string", enum: ["agentMessage"] },
            text: { type: "string" },
            display: { anyOf: [{ $ref: "#/definitions/AgentMessageDisplay" }, { type: "null" }] },
          },
        },
      ],
    },
    Project: {
      type: "object",
      required: ["id", "position"],
      properties: { id: { type: "string" }, position: { type: "integer" } },
    },
  };

  const notificationParamSchemas: Record<string, unknown> = {
    "serverRequest/resolved": { type: "object", properties: { threadId: { type: "string" }, requestId: { type: ["string", "integer"] } } },
    "thread/started": { type: "object", properties: { thread: { type: "object", properties: { id: { type: "string" } } } } },
    "turn/started": { type: "object", properties: { turn: { type: "object", properties: { id: { type: "string" } } } } },
    "turn/plan/updated": { type: "object", properties: { threadId: { type: "string" }, turnId: { type: "string" }, plan: { type: "array" } } },
    "turn/completed": {
      type: "object",
      properties: {
        turn: {
          type: "object",
          properties: {
            id: { type: "string" },
            status: { type: "string", enum: ["completed", "interrupted", "failed"] },
            error: {
              type: ["object", "null"],
              properties: {
                message: { type: "string" },
                codexErrorInfo: { $ref: "#/definitions/CodexErrorInfo" },
              },
            },
          },
        },
      },
    },
    "item/started": { type: "object", properties: { threadId: { type: "string" }, turnId: { type: "string" }, item: { $ref: "#/definitions/ThreadItem" } } },
    "item/completed": { type: "object", properties: { threadId: { type: "string" }, turnId: { type: "string" }, item: { $ref: "#/definitions/ThreadItem" } } },
    "item/reasoning/textDelta": { type: "object", properties: { itemId: { type: "string" }, delta: { type: "string" } } },
    "item/reasoning/summaryTextDelta": { type: "object", properties: { itemId: { type: "string" }, delta: { type: "string" } } },
    "item/agentMessage/delta": { type: "object", properties: { itemId: { type: "string" }, delta: { type: "string" } } },
    "item/mcpToolCall/progress": {
      type: "object", properties: { threadId: { type: "string" }, turnId: { type: "string" }, itemId: { type: "string" }, message: { type: "string" } },
    },
    "item/fileChange/patchUpdated": { type: "object", properties: { itemId: { type: "string" }, changes: { type: "array" } } },
    "thread/tokenUsage/updated": {
      type: "object",
      properties: {
        threadId: { type: "string" },
        turnId: { type: "string" },
        tokenUsage: {
          type: "object",
          properties: {
            last: { type: "object", properties: { inputTokens: { type: "integer" }, cachedInputTokens: { type: "integer" }, outputTokens: { type: "integer" } } },
            total: { type: "object", properties: { inputTokens: { type: "integer" } } },
          },
        },
      },
    },
    "account/rateLimits/updated": {
      type: "object",
      properties: {
        rateLimits: {
          type: "object",
          properties: {
            limitId: { type: "string" },
            primary: {
              type: "object",
              properties: { usedPercent: { type: "number" }, resetsAt: { type: "integer" }, windowDurationMins: { type: "integer" } },
            },
          },
        },
      },
    },
    "account/login/completed": { type: "object", properties: { loginId: { type: "string" }, success: { type: "boolean" }, error: { type: ["string", "null"] } } },
    "account/updated": { type: "object", properties: { authMode: { type: "string" } } },
  };
  for (const [m, schema] of Object.entries(notificationParamSchemas)) {
    serverNotificationDefs[`${m.replaceAll("/", "_")}Notification`] = schema;
  }
  writeJson(dir, "ServerNotification.json", {
    oneOf: Object.keys(notificationParamSchemas).map((method) => ({
      type: "object",
      properties: {
        method: { type: "string", enum: [method] },
        params: { $ref: `#/definitions/${method.replaceAll("/", "_")}Notification` },
      },
    })),
    definitions: serverNotificationDefs,
  });

  writeJson(dir, "ServerRequest.json", {
    oneOf: [
      {
        type: "object",
        properties: {
          method: { type: "string", enum: ["item/commandExecution/requestApproval"] },
          params: { type: "object", properties: { command: { type: "string" }, cwd: { type: "string" } } },
        },
      },
      {
        type: "object",
        properties: {
          method: { type: "string", enum: ["item/fileChange/requestApproval"] },
          params: { type: "object", properties: { itemId: { type: "string" }, grantRoot: { type: ["string", "null"] } } },
        },
      },
      {
        type: "object",
        properties: {
          method: { type: "string", enum: ["mcpServer/elicitation/request"] },
          params: { $ref: "#/definitions/McpServerElicitationRequestParams" },
        },
      },
      {
        type: "object",
        properties: {
          method: { type: "string", enum: ["item/tool/requestUserInput"] },
          params: { type: "object", properties: { threadId: { type: "string" } } },
        },
      },
    ],
    definitions: {
      McpServerElicitationRequestParams: {
        type: "object",
        required: ["threadId", "serverName", "mode"],
        properties: {
          threadId: { type: "string" },
          serverName: { type: "string" },
          mode: { type: "string", enum: ["form", "url"] },
          _meta: true,
        },
      },
    },
  });

  writeJson(dir, "v2/SkillsListResponse.json", { type: "object", properties: { data: { type: "array" } } });
  writeJson(dir, "v2/ModelListResponse.json", { type: "object", properties: { data: { type: "array" } } });
  writeJson(dir, "v2/GetAccountResponse.json", { type: "object", properties: { account: { type: ["object", "null"] }, requiresOpenaiAuth: { type: "boolean" } } });
  writeJson(dir, "v2/GetAccountRateLimitsResponse.json", { type: "object", properties: { rateLimits: { type: "object" } } });
  writeJson(dir, "v2/ConfigReadResponse.json", { type: "object", properties: { config: { type: "object" } } });
  writeJson(dir, "v2/ThreadStartResponse.json", { type: "object", properties: { thread: { type: "object", properties: { id: { type: "string" } } } } });
  writeJson(dir, "v2/ThreadResumeResponse.json", { type: "object", properties: { thread: { type: "object", properties: { id: { type: "string" } } } } });
  writeJson(dir, "v2/ThreadForkResponse.json", { type: "object", properties: { thread: { type: "object", properties: { id: { type: "string" } } } } });
  writeJson(dir, "v2/TurnStartResponse.json", { type: "object", properties: { turn: { type: "object", properties: { id: { type: "string" } } } } });
  writeJson(dir, "v2/TurnSteerResponse.json", { type: "object", properties: { turnId: { type: "string" } } });
  writeJson(dir, "v2/TurnInterruptResponse.json", { type: "object", properties: {} });
}

describe("Codex app-server contract-scoped semantic schema drift gate (S4)", () => {
  it("tracks every Codex JSON-RPC method sent or handled by src/vendors/codex/*.ts", () => {
    const codexFiles = [
      new URL("../../src/vendors/codex/protocol.ts", import.meta.url),
      new URL("../../src/vendors/codex/notifications.ts", import.meta.url),
      new URL("../../src/vendors/codex/server-requests.ts", import.meta.url),
      new URL("../../src/vendors/codex/catalog.ts", import.meta.url),
      new URL("../../src/vendors/codex/handover.ts", import.meta.url),
      new URL("../../src/vendors/codex/quota.ts", import.meta.url),
      new URL("../../src/vendors/codex/setup.ts", import.meta.url),
    ];
    const tracked = new Set<string>([
      ...BELLWOOD_CODEX_PROTOCOL_CONTRACT.clientRequests,
      ...Object.keys(BELLWOOD_CODEX_PROTOCOL_CONTRACT.serverNotifications),
      ...Object.keys(BELLWOOD_CODEX_PROTOCOL_CONTRACT.serverRequests),
      "initialized",
    ]);
    const discovered = new Set<string>();
    const methodPatterns = [
      /\bmethod:\s*"([a-z][A-Za-z0-9]*(?:\/[a-zA-Z0-9]+)*)"/g,
      /\bcase\s+"([a-z][A-Za-z0-9]*(?:\/[a-zA-Z0-9]+)+)"/g,
      /\brpc\.request\(\s*"([a-z][A-Za-z0-9]*(?:\/[a-zA-Z0-9]+)*)"/g,
      /method\s*===\s*"([a-z][A-Za-z0-9]*(?:\/[a-zA-Z0-9]+)+)"/g,
    ];
    for (const fileUrl of codexFiles) {
      const text = readFileSync(fileUrl, "utf8");
      for (const pattern of methodPatterns) {
        for (const match of text.matchAll(pattern)) {
          discovered.add(match[1]!);
        }
      }
    }
    const missing = [...discovered].filter((m) => !tracked.has(m)).sort();
    expect(missing).toEqual([]);
  });

  it("treats all 9 measured 0.169.0 -> 0.171.0 additive, doc, and unused-type schema deltas as non-breaking", () => {
    const baseDir = makeTempDir("codex-schema-169-");
    const currDir = makeTempDir("codex-schema-171-");
    writeBaselineCodexSchemas(baseDir);
    writeBaselineCodexSchemas(currDir);

    // Apply all 9 measured 0.169.0 -> 0.171.0 deltas to currDir.
    const clientReq = JSON.parse(readFileSync(join(currDir, "ClientRequest.json"), "utf8")) as {
      oneOf: unknown[];
      definitions: Record<string, Record<string, unknown>>;
    };
    clientReq.oneOf.push({
      type: "object",
      properties: { method: { type: "string", enum: ["modelProvider/default/set"] }, params: { type: "object" } },
    });
    clientReq.definitions.ThreadListParams = {
      type: "object",
      properties: {
        includedThreadIds: { type: ["array", "null"] },
        useStateDbOnly: { type: "boolean", description: "Updated description text." },
      },
    };
    writeJson(currDir, "ClientRequest.json", clientReq);
    writeJson(currDir, "v2/ModelProviderDefaultSetParams.json", { type: "object", properties: { providerId: { type: "string" } } });
    writeJson(currDir, "v2/ThreadSearchPartialNotification.json", { type: "object", properties: { data: { type: "array" } } });

    const serverNotif = JSON.parse(readFileSync(join(currDir, "ServerNotification.json"), "utf8")) as {
      oneOf: unknown[];
      definitions: Record<string, Record<string, unknown>>;
    };
    serverNotif.oneOf.push({
      type: "object",
      properties: { method: { type: "string", enum: ["thread/search/partial"] }, params: { type: "object" } },
    });
    (serverNotif.definitions.CodexErrorInfo as { anyOf: Array<{ enum?: string[] }> }).anyOf[0]!.enum!.push("bioPolicy");
    const mcpItem = (serverNotif.definitions.ThreadItem as { oneOf: Array<{ title: string; properties: Record<string, unknown> }> }).oneOf.find(
      (i) => i.title === "McpToolCallThreadItem",
    )!;
    mcpItem.properties.environmentId = { type: ["string", "null"] };
    serverNotif.definitions.AgentMessageDisplay = {
      oneOf: [{ type: "object", properties: { mode: { type: "string", enum: ["show"] } }, required: ["mode"] }],
    };
    serverNotif.definitions.Project = { type: "object", required: ["id"], properties: { id: { type: "string" } } };
    (serverNotif.definitions.account_updatedNotification as { properties: Record<string, unknown> }).properties.reason = { type: ["string", "null"] };
    writeJson(currDir, "ServerNotification.json", serverNotif);

    const serverReq = JSON.parse(readFileSync(join(currDir, "ServerRequest.json"), "utf8")) as {
      definitions: { McpServerElicitationRequestParams: { properties: Record<string, unknown> } };
    };
    serverReq.definitions.McpServerElicitationRequestParams.properties.environmentId = { type: ["string", "null"] };
    writeJson(currDir, "ServerRequest.json", serverReq);

    const diff = diffJsonSchemaTrees(baseDir, currDir);
    const evaluation = evaluateJsonSchemaDrift(diff, {
      baselineDir: baseDir,
      currentDir: currDir,
      contract: BELLWOOD_CODEX_PROTOCOL_CONTRACT,
    });

    expect(evaluation.breaking).toBe(false);
    expect(evaluation.exitCode).toBe(0);
    expect(evaluation.breakingIssues ?? []).toEqual([]);
    expect((evaluation.additiveChanges ?? []).length + (evaluation.untrackedChanges ?? []).length).toBeGreaterThan(0);
  });

  it("flags every real breaking change against Bellwood's Codex contract and fails closed on corrupt schemas", () => {
    const runMutated = (mutate: (currDir: string) => void) => {
      const baseDir = makeTempDir("codex-break-base-");
      const currDir = makeTempDir("codex-break-curr-");
      writeBaselineCodexSchemas(baseDir);
      writeBaselineCodexSchemas(currDir);
      mutate(currDir);
      return evaluateCodexProtocolDrift(baseDir, currDir, BELLWOOD_CODEX_PROTOCOL_CONTRACT);
    };

    // 1. Removed tracked client request.
    const removedReq = runMutated((dir) => {
      const doc = JSON.parse(readFileSync(join(dir, "ClientRequest.json"), "utf8")) as { oneOf: Array<{ properties: { method: { enum: string[] } } }> };
      doc.oneOf = doc.oneOf.filter((entry) => entry.properties.method.enum[0] !== "turn/steer");
      writeJson(dir, "ClientRequest.json", doc);
    });
    expect(removedReq.breaking).toBe(true);
    expect(removedReq.exitCode).toBe(1);
    expect(JSON.stringify(removedReq.breakingIssues)).toContain("turn/steer");

    // 2. Newly added required field on outbound client request.
    const newRequired = runMutated((dir) => {
      const doc = JSON.parse(readFileSync(join(dir, "ClientRequest.json"), "utf8")) as {
        definitions: Record<string, { required?: string[]; properties: Record<string, unknown> }>;
      };
      doc.definitions.thread_startParams!.required = ["workspaceId"];
      doc.definitions.thread_startParams!.properties.workspaceId = { type: "string" };
      writeJson(dir, "ClientRequest.json", doc);
    });
    expect(newRequired.breaking).toBe(true);
    expect(newRequired.exitCode).toBe(1);
    expect(JSON.stringify(newRequired.breakingIssues)).toContain("workspaceId");

    // 3. Removed property from outbound client request.
    const removedOutboundProp = runMutated((dir) => {
      const doc = JSON.parse(readFileSync(join(dir, "ClientRequest.json"), "utf8")) as {
        definitions: Record<string, { properties: Record<string, unknown> }>;
      };
      delete doc.definitions.turn_startParams!.properties.sandboxPolicy;
      writeJson(dir, "ClientRequest.json", doc);
    });
    expect(removedOutboundProp.breaking).toBe(true);
    expect(removedOutboundProp.exitCode).toBe(1);
    expect(JSON.stringify(removedOutboundProp.breakingIssues)).toContain("sandboxPolicy");

    // 4. Removed consumed notification field.
    const removedNotifField = runMutated((dir) => {
      const doc = JSON.parse(readFileSync(join(dir, "ServerNotification.json"), "utf8")) as {
        definitions: { ThreadItem: { oneOf: Array<{ title: string; properties: Record<string, unknown> }> } };
      };
      const cmd = doc.definitions.ThreadItem.oneOf.find((i) => i.title === "CommandExecutionThreadItem")!;
      delete cmd.properties.command;
      writeJson(dir, "ServerNotification.json", doc);
    });
    expect(removedNotifField.breaking).toBe(true);
    expect(removedNotifField.exitCode).toBe(1);
    expect(JSON.stringify(removedNotifField.breakingIssues)).toContain("command");

    // 5. Removed required enum value in CodexErrorInfo.
    const removedEnum = runMutated((dir) => {
      const doc = JSON.parse(readFileSync(join(dir, "ServerNotification.json"), "utf8")) as {
        definitions: { CodexErrorInfo: { anyOf: Array<{ enum?: string[] }> } };
      };
      doc.definitions.CodexErrorInfo.anyOf[0]!.enum = doc.definitions.CodexErrorInfo.anyOf[0]!.enum!.filter(
        (v) => v !== "usageLimitExceeded",
      );
      writeJson(dir, "ServerNotification.json", doc);
    });
    expect(removedEnum.breaking).toBe(true);
    expect(removedEnum.exitCode).toBe(1);
    expect(JSON.stringify(removedEnum.breakingIssues)).toContain("usageLimitExceeded");

    // 6. Removed tracked server request.
    const removedServerReq = runMutated((dir) => {
      const doc = JSON.parse(readFileSync(join(dir, "ServerRequest.json"), "utf8")) as { oneOf: Array<{ properties: { method: { enum: string[] } } }> };
      doc.oneOf = doc.oneOf.filter((entry) => entry.properties.method.enum[0] !== "mcpServer/elicitation/request");
      writeJson(dir, "ServerRequest.json", doc);
    });
    expect(removedServerReq.breaking).toBe(true);
    expect(removedServerReq.exitCode).toBe(1);
    expect(JSON.stringify(removedServerReq.breakingIssues)).toContain("mcpServer/elicitation/request");

    // 7. Corrupt JSON in tracked schema file fails closed.
    const corrupt = runMutated((dir) => {
      writeFileSync(join(dir, "ServerNotification.json"), "{truncated");
    });
    expect(corrupt.breaking).toBe(true);
    expect(corrupt.exitCode).toBe(1);
  });

  it("pins nightly.yml to CODEX_PINNED_PROTOCOL_VERSION and runs contract-scoped evaluateJsonSchemaDrift", () => {
    const nightlyYml = readFileSync(new URL("../../.github/workflows/nightly.yml", import.meta.url), "utf8");
    expect(nightlyYml).toContain(`@openai/codex@${CODEX_PINNED_PROTOCOL_VERSION}`);
    expect(nightlyYml).toContain("BELLWOOD_CODEX_PROTOCOL_CONTRACT");
    expect(nightlyYml).toContain("evaluateJsonSchemaDrift");
  });
});
