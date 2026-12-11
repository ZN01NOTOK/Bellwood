import { describe, expect, it } from "vitest";
import type { CanonicalMcpServer } from "../../daemon-types.ts";
import {
  isVendorMcpUpToDate,
  parseCommonJsonMcpEntry,
  serializeCommonJsonMcpEntry,
} from "./mcp.ts";

describe("common MCP sync bearerTokenEnvVar round-trip and equality", () => {
  const codexHttp: CanonicalMcpServer = {
    transport: "http",
    url: "https://mcp.example.com/v1",
    headers: { "X-Org": "acme" },
    bearerTokenEnvVar: "MY_API_TOKEN",
  };

  it("serializes bearerTokenEnvVar into Authorization env placeholder and round-trips through parseCommonJsonMcpEntry", () => {
    const serialized = serializeCommonJsonMcpEntry(codexHttp, { supportsSseMcp: true, explicitType: true });
    expect(serialized).toEqual({
      type: "http",
      url: "https://mcp.example.com/v1",
      headers: {
        "X-Org": "acme",
        Authorization: "Bearer ${MY_API_TOKEN}",
      },
    });

    const parsed = parseCommonJsonMcpEntry("private_api", serialized);
    expect(parsed.server).toEqual(codexHttp);
    expect(isVendorMcpUpToDate(parsed.server, codexHttp, true)).toBe(true);
  });

  it("serializes dollar_env syntax for Cursor (${env:VAR}) and round-trips through parseCommonJsonMcpEntry", () => {
    const serialized = serializeCommonJsonMcpEntry(codexHttp, {
      supportsSseMcp: true,
      explicitType: false,
      envSyntax: "dollar_env",
    });
    expect(serialized).toEqual({
      url: "https://mcp.example.com/v1",
      headers: {
        "X-Org": "acme",
        Authorization: "Bearer ${env:MY_API_TOKEN}",
      },
    });

    const parsed = parseCommonJsonMcpEntry("cursor_api", serialized);
    expect(parsed.server).toEqual(codexHttp);
    expect(isVendorMcpUpToDate(parsed.server, codexHttp, true)).toBe(true);
  });

  it("parses native bearerTokenEnvVar field alongside headers", () => {
    const kimiStyle = parseCommonJsonMcpEntry("kimi_api", {
      url: "https://mcp.example.com/v1",
      headers: { "X-Org": "acme" },
      bearerTokenEnvVar: "KIMI_MCP_TOKEN",
    });
    expect(kimiStyle.server).toEqual({
      transport: "http",
      url: "https://mcp.example.com/v1",
      headers: { "X-Org": "acme" },
      bearerTokenEnvVar: "KIMI_MCP_TOKEN",
    });
  });

  it("parses ${env:VAR} and {env:VAR} bearer placeholders into bearerTokenEnvVar while leaving literal bearer tokens as static headers", () => {
    const cursorStyle = parseCommonJsonMcpEntry("cursor_api", {
      url: "https://mcp.example.com/v1",
      headers: { Authorization: "Bearer ${env:CURSOR_TOKEN}" },
    });
    expect(cursorStyle.server).toEqual({
      transport: "http",
      url: "https://mcp.example.com/v1",
      headers: {},
      bearerTokenEnvVar: "CURSOR_TOKEN",
    });

    const openCodeStyle = parseCommonJsonMcpEntry("oc_api", {
      url: "https://mcp.example.com/v1",
      headers: { authorization: "Bearer {env:OC_TOKEN}" },
    });
    expect(openCodeStyle.server).toEqual({
      transport: "http",
      url: "https://mcp.example.com/v1",
      headers: {},
      bearerTokenEnvVar: "OC_TOKEN",
    });

    const literal = parseCommonJsonMcpEntry("literal_api", {
      url: "https://mcp.example.com/v1",
      headers: { Authorization: "Bearer literal_secret_12345" },
    });
    expect(literal.server).toEqual({
      transport: "http",
      url: "https://mcp.example.com/v1",
      headers: { Authorization: "Bearer literal_secret_12345" },
    });
  });

  it("treats missing or mismatched bearerTokenEnvVar as out of date", () => {
    const unauthenticated: CanonicalMcpServer = {
      transport: "http",
      url: "https://mcp.example.com/v1",
      headers: { "X-Org": "acme" },
    };
    const wrongVar: CanonicalMcpServer = {
      transport: "http",
      url: "https://mcp.example.com/v1",
      headers: { "X-Org": "acme" },
      bearerTokenEnvVar: "OTHER_TOKEN",
    };
    expect(isVendorMcpUpToDate(unauthenticated, codexHttp, true)).toBe(false);
    expect(isVendorMcpUpToDate(wrongVar, codexHttp, true)).toBe(false);
  });
});
