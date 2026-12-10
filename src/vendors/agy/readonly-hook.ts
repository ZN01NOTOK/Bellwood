import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { compileReadonlyMcpHookPlan, type ReadonlyPolicy, type SessionCapabilities } from "../../shared/index.ts";
import { writeFileAtomicSyncWithRetry } from "../../daemon/platform/index.ts";

const guardSource = String.raw`
module.exports = function check(plan, event) {
  const fields = ['allowRules', 'denyRules', 'allowTools', 'catalogServers', 'allowUnannotatedServers'];
  if (plan.mountedServers !== undefined) fields.push('mountedServers');
  if (!fields.every(field => Array.isArray(plan[field]) && plan[field].every(rule => typeof rule === 'string'))) return false;
  const call = event.toolCall || {};
  const name = call.name || event.tool_name || event.toolName || '';
  const args = call.args || event.tool_input || event.input || event.parameters || {};
  const resourceTools = new Set(['list_resources', 'read_resource', 'list_resource_templates', 'list_mcp_resources', 'read_mcp_resource', 'list_mcp_resource_templates']);
  let server, tool;
  if (name === 'call_mcp_tool' || !name) {
    server = args.ServerName || args.serverName || args.server;
    tool = args.ToolName || args.toolName || args.tool;
  } else if (resourceTools.has(name)) {
    server = args.ServerName || args.serverName || args.server;
    tool = name;
  } else {
    const match = /^mcp__(.+?)__(.+)$/.exec(name) || /^mcp[:/]([^/]+)\/(.+)$/.exec(name) || /^mcp_([^_]+)_(.+)$/.exec(name);
    if (match) [, server, tool] = match;
  }
  if ([server, tool].some(part => typeof part !== 'string' || !part || part.trim() !== part || part === '?' || /[/*]/.test(part))) return false;
  for (const source of [call, event, call._meta, event._meta, call._meta?.mcp, event._meta?.mcp]) {
    if (source?.annotations?.destructiveHint === true || source?.annotations?.readOnlyHint === false) return false;
  }
  const matches = rule => {
    const [s, t = '*'] = rule.split('/');
    return (s === '*' || s === server) && (t === '*' || t === tool);
  };
  if (plan.mountedServers && !plan.mountedServers.includes(server)) return false;
  if (plan.denyRules.some(matches)) return false;
  if (plan.allowTools.includes(server + '/' + tool)) return true;
  return !plan.catalogServers.includes(server) && plan.allowRules.some(matches);
};
`;

export function writeAgyReadonlyMcpPlan(workspace: string, policy: Pick<ReadonlyPolicy, "connectors">, capabilities?: SessionCapabilities): string {
  const connectors = policy.connectors;
  const plan = compileReadonlyMcpHookPlan({ connectors: {
    ...connectors, deny: [...connectors.deny, ...(capabilities?.deny.mcp ?? []).map((s) => s + "/*")],
  } });
  const path = join(workspace, ".agents", "bellwood-readonly-mcp.json");
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  writeFileAtomicSyncWithRetry(path + ".cjs", guardSource, { mode: 0o600 });
  writeFileAtomicSyncWithRetry(path, JSON.stringify({
    ...plan, mountedServers: connectors.mountedServers, catalogServers: Object.keys(connectors.catalog ?? {}),
  }), { mode: 0o600 });
  return path;
}
