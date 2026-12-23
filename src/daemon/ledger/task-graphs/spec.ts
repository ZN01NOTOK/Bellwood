import { validateAskOptions } from "../../../shared/domain.ts";
import type { TaskEdge, TaskNodeKey } from "../../../shared/domain.ts";
import { assertHubLimit, fail } from "../context.ts";

const NODE_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export const charLen = (s: string): number => [...s].length;

const edgeSig = (fromKey: TaskNodeKey, toKey: TaskNodeKey): string => `${fromKey}\0${toKey}`;

export function validateNodeKey(raw: string): TaskNodeKey {
  const key = raw.trim();
  assertHubLimit("step.key", key);
  if (!NODE_KEY_RE.test(key)) {
    throw fail("invalid", `节点标识「${raw}」不合法：需由字母、数字、_、-、. 组成，以字母或数字开头`);
  }
  return key;
}

export interface GateFields {
  question: string | null;
  options: string[];
  summaryMd: string | null;
  recommended: string | null;
}

function validateGateOptions(raw: string[] | undefined): string[] {
  if (raw === undefined || raw.length === 0) return [];
  const checked = validateAskOptions(raw, "ask.stepOptions");
  if (!checked.ok) throw fail("invalid", checked.error);
  return checked.options;
}

function resolveRecommended(raw: string | undefined, options: readonly string[]): string | null {
  const recommended = raw !== undefined && raw.trim() !== "" ? raw.trim() : null;
  if (recommended === null || options.length === 0 || options.includes(recommended)) return recommended;
  let resolved = recommended;
  if (/^[1-9][0-9]*$/.test(resolved)) {
    const idx = Number(resolved) - 1;
    if (idx >= 0 && idx < options.length) resolved = options[idx]!;
  }
  if (!options.includes(resolved)) throw fail("invalid", `推荐项「${recommended}」必须是拍板卡的选项之一`);
  return resolved;
}

export function validateGateFields(input: {
  question?: string;
  options?: string[];
  summaryMd?: string;
  recommended?: string;
}): GateFields {
  const question = input.question !== undefined ? input.question.trim() : "";
  assertHubLimit("ask.stepQuestion", question);
  const options = validateGateOptions(input.options);
  const summaryMd = input.summaryMd !== undefined && input.summaryMd.trim() !== "" ? input.summaryMd.trim() : null;
  if (summaryMd !== null) assertHubLimit("ask.stepBody", summaryMd);
  return {
    question: question === "" ? null : question,
    options,
    summaryMd,
    recommended: resolveRecommended(input.recommended, options),
  };
}

export const gateOptionsJsonOf = (gate: Pick<GateFields, "options">): string | null =>
  gate.options.length > 0 ? JSON.stringify(gate.options) : null;

function checkGraphSize(nodeKeys: readonly TaskNodeKey[], edges: readonly TaskEdge[]): void {
  if (nodeKeys.length === 0) throw fail("invalid", "任务图至少需要 1 个节点");
  assertHubLimit("graph.steps", nodeKeys);
  assertHubLimit("graph.edges", edges);
}

function buildAdjacency(nodeKeys: readonly TaskNodeKey[], edges: readonly TaskEdge[]) {
  const keySet = new Set<TaskNodeKey>();
  for (const k of nodeKeys) {
    if (keySet.has(k)) throw fail("invalid", `重复的节点标识「${k}」`);
    keySet.add(k);
  }
  const adj = new Map<TaskNodeKey, TaskNodeKey[]>(nodeKeys.map((k) => [k, []]));
  const inDeg = new Map<TaskNodeKey, number>(nodeKeys.map((k) => [k, 0]));
  const edgeSeen = new Set<string>();
  for (const e of edges) {
    if (!keySet.has(e.fromKey)) throw fail("invalid", `依赖边引用了不存在的前置节点「${e.fromKey}」`);
    if (!keySet.has(e.toKey)) throw fail("invalid", `依赖边引用了不存在的目标节点「${e.toKey}」`);
    if (e.fromKey === e.toKey) throw fail("invalid", `节点「${e.fromKey}」不能依赖自己（${e.fromKey} -> ${e.toKey}）`);
    const sig = edgeSig(e.fromKey, e.toKey);
    if (edgeSeen.has(sig)) continue;
    edgeSeen.add(sig);
    adj.get(e.fromKey)!.push(e.toKey);
    inDeg.set(e.toKey, (inDeg.get(e.toKey) ?? 0) + 1);
  }
  return { adj, inDeg };
}

function cyclePath(nodeKeys: readonly TaskNodeKey[], edges: readonly TaskEdge[], inDeg: ReadonlyMap<TaskNodeKey, number>): TaskNodeKey[] {
  // Every leftover node keeps a predecessor inside the leftover set, so walking predecessors must revisit a node.
  const remaining = new Set(nodeKeys.filter((k) => (inDeg.get(k) ?? 0) > 0));
  const predInRem = new Map<TaskNodeKey, TaskNodeKey>();
  for (const e of edges) {
    if (remaining.has(e.fromKey) && remaining.has(e.toKey) && !predInRem.has(e.toKey)) predInRem.set(e.toKey, e.fromKey);
  }
  let cur = [...remaining][0]!;
  const visitedIdx = new Map<TaskNodeKey, number>();
  const backChain: TaskNodeKey[] = [];
  while (!visitedIdx.has(cur)) {
    visitedIdx.set(cur, backChain.length);
    backChain.push(cur);
    cur = predInRem.get(cur)!;
  }
  const cycle = backChain.slice(visitedIdx.get(cur)!).reverse();
  cycle.push(cur);
  return cycle;
}

export function validateDagAndOrder(nodeKeys: readonly TaskNodeKey[], edges: readonly TaskEdge[]): TaskNodeKey[] {
  checkGraphSize(nodeKeys, edges);
  const { adj, inDeg } = buildAdjacency(nodeKeys, edges);
  const queue = nodeKeys.filter((k) => (inDeg.get(k) ?? 0) === 0);
  const order: TaskNodeKey[] = [];
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++]!;
    order.push(u);
    for (const v of adj.get(u)!) {
      const next = (inDeg.get(v) ?? 0) - 1;
      inDeg.set(v, next);
      if (next === 0) queue.push(v);
    }
  }
  if (order.length < nodeKeys.length) {
    throw fail("invalid", `任务图存在循环依赖：${cyclePath(nodeKeys, edges, inDeg).join(" -> ")}`);
  }
  return order;
}
