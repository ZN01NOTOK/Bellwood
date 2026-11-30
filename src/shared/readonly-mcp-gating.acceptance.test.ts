import { describe, expect, it } from "vitest";
import { READONLY_MCP_MAX_TOOLS_PER_SERVER } from "./limits.ts";
import type { SessionCapabilities } from "./pm-capabilities.ts";
import {
  buildReadonlyConnectorPolicy,
  buildReadonlyPolicy,
  compileReadonlyMcpHookPlan,
  connectorToolAllowed,
  evaluateReadonlyMcpTool,
  mergeConnectorAnnotations,
  type ReadonlyMcpCatalog,
  type ReadonlyPolicy,
} from "./readonly-policy.ts";

const makePolicy = (connectors: Partial<ReadonlyPolicy["connectors"]> = {}): ReadonlyPolicy =>
  buildReadonlyPolicy({ homeDir: "/Users/u", stateDir: "/Users/u/.agent-hub/state", connectors, env: {} });

describe("readonly MCP gating (regression: unchanged existing rules)", () => {
  it("R1: buildReadonlyPolicy keeps default secret paths, globs, and empty connectors", () => {
    const p = makePolicy();
    expect(p.secretPaths).toContain("/Users/u/.ssh");
    expect(p.secretGlobs).toContain("**/.env");
    expect(p.connectors.extraAllow).toEqual([]);
    expect(p.connectors.deny).toEqual([]);
  });

  it("R2: connectorToolAllowed allows readOnlyHint true, denies unannotated and destructive, and lets deny override", () => {
    expect(connectorToolAllowed(makePolicy(), "slack", "search", { readOnlyHint: true })).toBe(true);
    expect(connectorToolAllowed(makePolicy(), "codegraph", "codegraph_explore", null)).toBe(false);
    expect(connectorToolAllowed(makePolicy(), "jenkins", "drop", { readOnlyHint: true, destructiveHint: true })).toBe(false);
    expect(
      connectorToolAllowed(
        makePolicy({ extraAllow: ["jenkins/*"], deny: ["jenkins/run_groovy_script"] }),
        "jenkins",
        "run_groovy_script",
        { readOnlyHint: true },
      ),
    ).toBe(false);
  });
});

describe("readonly MCP gating (acceptance: unified evaluator and hook-plan compiler)", () => {
  it("S4/S7: mergeConnectorAnnotations merges wire and catalog conservatively so destructive or non-readonly always wins", () => {
    expect(mergeConnectorAnnotations(null, undefined)).toBeNull();
    expect(mergeConnectorAnnotations(null, { readOnlyHint: true })).toEqual({ readOnlyHint: true });
    expect(mergeConnectorAnnotations({ readOnlyHint: true }, { destructiveHint: true })).toEqual({
      readOnlyHint: true,
      destructiveHint: true,
    });
    expect(mergeConnectorAnnotations({ readOnlyHint: true }, { readOnlyHint: false })).toEqual({
      readOnlyHint: false,
    });
    expect(mergeConnectorAnnotations({ readOnlyHint: false }, { readOnlyHint: true })).toEqual({
      readOnlyHint: false,
    });
  });

  it("S1/S4/S7: evaluateReadonlyMcpTool enforces fail-closed precedence across unresolved, deny, destructive, extraAllow, readOnlyHint, and custom allowlists", () => {
    const catalog: ReadonlyMcpCatalog = {
      codegraph: { probed: true, tools: { codegraph_explore: null } },
      jenkins: {
        probed: true,
        tools: {
          get_build: { readOnlyHint: true, destructiveHint: false },
          build_item: { readOnlyHint: false, destructiveHint: true },
          set_config: { readOnlyHint: false },
        },
      },
      flaky: { probed: false, tools: {} },
      slack: {
        probed: true,
        tools: {
          search: { readOnlyHint: true },
          plain_unannotated: null,
        },
      },
    };

    const customPolicy: Pick<ReadonlyPolicy, "connectors"> = {
      connectors: {
        extraAllow: ["ops/status"],
        deny: ["slack/*"],
        allowUnannotatedServers: ["codegraph", "jenkins", "flaky"],
        catalog,
      },
    };

    // Unresolved identities always fail closed even with wildcard extraAllow.
    expect(
      evaluateReadonlyMcpTool(
        { connectors: { extraAllow: ["*/*"], deny: [] } },
        "?",
        "codegraph_explore",
      ),
    ).toEqual({ allowed: false, reason: "unresolved_identity" });
    expect(evaluateReadonlyMcpTool(customPolicy, "", "codegraph_explore")).toEqual({
      allowed: false,
      reason: "unresolved_identity",
    });

    // Deny overrides readOnlyHint, extraAllow, and allowUnannotatedServers.
    expect(evaluateReadonlyMcpTool(customPolicy, "slack", "search")).toEqual({
      allowed: false,
      reason: "policy_denied",
    });

    // Destructive tools are always hard-blocked, even under extraAllow or allowUnannotatedServers.
    expect(evaluateReadonlyMcpTool(customPolicy, "jenkins", "build_item")).toEqual({
      allowed: false,
      reason: "destructive_hint",
    });
    expect(
      evaluateReadonlyMcpTool(
        { connectors: { extraAllow: ["jenkins/*"], deny: [], catalog } },
        "jenkins",
        "build_item",
      ),
    ).toEqual({ allowed: false, reason: "destructive_hint" });

    // Explicit readOnlyHint: false is blocked on allowUnannotatedServers.
    expect(evaluateReadonlyMcpTool(customPolicy, "jenkins", "set_config")).toEqual({
      allowed: false,
      reason: "non_readonly_hint",
    });

    // Verified readOnlyHint: true from catalog succeeds even when wire omits annotations.
    expect(evaluateReadonlyMcpTool(customPolicy, "jenkins", "get_build", { wireAnnotations: null })).toEqual({
      allowed: true,
      reason: "readonly_hint",
    });

    // Worker #2005 case: unannotated tool on explicitly allowlisted custom server succeeds when probed.
    expect(evaluateReadonlyMcpTool(customPolicy, "codegraph", "codegraph_explore", { wireAnnotations: null })).toEqual({
      allowed: true,
      reason: "custom_server_unannotated",
    });

    // Failed probe fails closed even on allowUnannotatedServers.
    expect(evaluateReadonlyMcpTool(customPolicy, "flaky", "read_thing", { wireAnnotations: null })).toEqual({
      allowed: false,
      reason: "unprobed_server",
    });

    // Inherit mode (empty allowUnannotatedServers) stays fail-closed on unannotated tools, but allows readOnlyHint true.
    const inheritPolicy: Pick<ReadonlyPolicy, "connectors"> = {
      connectors: { extraAllow: [], deny: [], allowUnannotatedServers: [], catalog },
    };
    expect(evaluateReadonlyMcpTool(inheritPolicy, "slack", "search")).toEqual({
      allowed: true,
      reason: "readonly_hint",
    });
    expect(evaluateReadonlyMcpTool(inheritPolicy, "slack", "plain_unannotated")).toEqual({
      allowed: false,
      reason: "missing_readonly_hint",
    });

    // Existing extraAllow rule continues working for non-destructive tools.
    expect(evaluateReadonlyMcpTool(customPolicy, "ops", "status")).toEqual({
      allowed: true,
      reason: "extra_allow",
    });
  });

  it("S1/S3/S10: buildReadonlyConnectorPolicy scopes allowUnannotatedServers to custom mode only and preserves fields through buildReadonlyPolicy", () => {
    const caps: SessionCapabilities = {
      deny: { skills: [], mcp: ["jenkins", "peekaboo"], connectors: [], plugins: [], pluginOf: { skills: {}, mcp: {} } },
      allow: { skills: [], mcp: ["codegraph"] },
    };
    const catalog: ReadonlyMcpCatalog = {
      codegraph: { probed: true, tools: { codegraph_explore: null } },
    };

    const customConnectors = buildReadonlyConnectorPolicy({ workerMode: "custom", capabilities: caps, catalog });
    expect(customConnectors.deny).toEqual(["jenkins/*", "peekaboo/*"]);
    expect(customConnectors.allowUnannotatedServers).toEqual(["codegraph"]);
    expect(customConnectors.catalog).toEqual(catalog);

    const inheritConnectors = buildReadonlyConnectorPolicy({ workerMode: "inherit", capabilities: caps, catalog });
    expect(inheritConnectors.deny).toEqual(["jenkins/*", "peekaboo/*"]);
    expect(inheritConnectors.allowUnannotatedServers).toEqual([]);

    const noneConnectors = buildReadonlyConnectorPolicy({ workerMode: "none", capabilities: caps, catalog });
    expect(noneConnectors.allowUnannotatedServers).toEqual([]);

    const built = buildReadonlyPolicy({
      homeDir: "/Users/u",
      stateDir: "/Users/u/.agent-hub/state",
      connectors: customConnectors,
      env: {},
    });
    expect(built.connectors.allowUnannotatedServers).toEqual(["codegraph"]);
    expect(built.connectors.catalog).toEqual(catalog);
  });

  it("S1/S4/S6: compileReadonlyMcpHookPlan derives deterministic allow/deny sets matching evaluateReadonlyMcpTool and caps large catalogs", () => {
    const bigTools: Record<string, { readOnlyHint: boolean } | null> = {};
    for (let i = 0; i < READONLY_MCP_MAX_TOOLS_PER_SERVER; i++) {
      bigTools[`tool_${String(i).padStart(3, "0")}`] = i % 2 === 0 ? { readOnlyHint: true } : { readOnlyHint: false };
    }
    const catalog: ReadonlyMcpCatalog = {
      big: { probed: true, truncated: true, tools: bigTools },
      codegraph: { probed: true, tools: { codegraph_explore: null } },
      jenkins: {
        probed: true,
        tools: {
          get_build: { readOnlyHint: true },
          build_item: { readOnlyHint: false, destructiveHint: true },
        },
      },
    };
    const policy: Pick<ReadonlyPolicy, "connectors"> = {
      connectors: {
        extraAllow: ["ops/*"],
        deny: ["blocked/*"],
        allowUnannotatedServers: ["codegraph", "jenkins"],
        catalog,
      },
    };

    const plan = compileReadonlyMcpHookPlan(policy);
    expect(plan.allowTools).toContain("codegraph/codegraph_explore");
    expect(plan.allowTools).toContain("jenkins/get_build");
    expect(plan.allowTools).not.toContain("jenkins/build_item");
    expect(plan.denyRules).toContain("blocked/*");
    expect(plan.denyRules).toContain("jenkins/build_item");
    expect(plan.allowRules).toContain("ops/*");
    expect(plan.allowTools.filter((t) => t.startsWith("big/"))).toHaveLength(READONLY_MCP_MAX_TOOLS_PER_SERVER / 2);
  });
});
