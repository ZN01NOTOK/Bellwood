// Per-vendor runtime for real-model compare: the real CLI binary, a cheap probe model, and the sandbox state the CLI writes.
import { join } from "node:path";
import { AGENT_VENDORS, vendorSpec, type AgentVendor } from "../../src/shared/vendors.ts";

export interface VendorRuntime {
  vendor: AgentVendor;
  binary: string;
  probeModel: string;
}

export function resolveVendorRuntime(
  vendor: AgentVendor,
  env: Readonly<Record<string, string | undefined>>,
  which: (name: string, pathEnv?: string) => string | null,
): VendorRuntime {
  const spec = vendorSpec(vendor);
  const binary = env[spec.cli.envVar] || which(spec.cli.command, env.PATH);
  if (!binary) {
    throw new Error(`${vendor}: ${spec.cli.command} binary not found on PATH and ${spec.cli.envVar} is not set; install it and sign in before a real-model compare.`);
  }
  return { vendor, binary, probeModel: spec.models.routerDefault.model };
}

export function isAgentVendor(value: string): value is AgentVendor {
  return (AGENT_VENDORS as readonly string[]).includes(value);
}

/** Home state a non-claude PM vendor writes inside the sandbox; claude's own state rules live in isolation.ts. */
export function vendorSandboxState(vendor: AgentVendor, home: string): { stateDirs: string[]; readonlyFiles: string[] } {
  if (vendor === "claude") return { stateDirs: [], readonlyFiles: [] };
  const spec = vendorSpec(vendor);
  const readonly = [...new Set([...spec.home.readonlySecrets, ...spec.home.catalogWatchPaths])];
  return {
    stateDirs: spec.home.dirs.map((d) => join(home, d)),
    readonlyFiles: readonly.map((f) => join(home, f)),
  };
}

export function ownSandboxOffArgs(vendor: AgentVendor): readonly string[] {
  return vendorSpec(vendor).capabilities.ownSandboxOffArgs ?? [];
}

/** Vendors whose router can prepend a per-run nonce line to PM C's prompt (flag rewrite or JSON-RPC stdin patch). */
export function supportsPromptNonce(vendor: AgentVendor): boolean {
  return vendor !== "agy";
}
