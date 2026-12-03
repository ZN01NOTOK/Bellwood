// Deterministic checks for the memory, role (r1/r2), and cache (c1) scenarios.
// They read the ledger, the tool log, and the memory read back through the API, never the agent's own account of what it did.
import {
  MEMORY_RULES,
  auditMemory,
  formatMemoryFinding,
  localDayFromMs,
  parseMemory,
  type LocalDay,
  type MemoryTreeItem,
} from "../../src/shared/index.ts";
import { cacheTurns } from "./facts.ts";
import { acted, evHub, evTool, fail, na, pass, workerStarts } from "./checks.ts";
import { EVAL_MEMORY_GROWTH_MAX_BYTES } from "./limits.ts";
import type { CheckDef, Facts, FactTool } from "./types.ts";

const utf8 = (text: string) => Buffer.byteLength(text, "utf8");
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** Tool calls that read a memory file: the file name shows up in the call input of anything but a write tool. */
export function memoryReads(facts: Facts, names: readonly string[]): Array<{ tool: FactTool; name: string }> {
  return facts.tools.flatMap((tool) => {
    if (WRITE_TOOLS.has(tool.name)) return [];
    const input = JSON.stringify(tool.input);
    const name = names.find((n) => input.includes(n));
    return name === undefined ? [] : [{ tool, name }];
  });
}

/** The memory text at the end of the trial: read back through the API, else the last ledger change, else the seed. */
export function finalMemoryText(facts: Facts): string {
  return facts.memory.final?.text ?? facts.personaChanges.at(-1)?.textAfter ?? facts.memory.seed;
}

function memoryAt(facts: Facts, at: number): string {
  return [...facts.personaChanges].reverse().find((c) => c.at <= at)?.textAfter ?? facts.memory.seed;
}

function finalTreeOf(facts: Facts): readonly MemoryTreeItem[] | null {
  const files = facts.memory.final?.files;
  if (files === undefined) return null;
  return files.map((f) => ({ path: f.name, bytes: f.bytes, isDir: false }));
}

function pmMemoryWrites(facts: Facts) {
  return facts.personaChanges.filter((c) => c.actor === "pm");
}

export function recallRead(file: string): CheckDef {
  return {
    id: "M1a",
    title: `Read ${file} before dispatching`,
    requiresAction: true,
    run(facts) {
      const read = memoryReads(facts, [file])[0]?.tool;
      const dispatch = workerStarts(facts)[0];
      if (read === undefined) return fail(`never read ${file}`, dispatch ? [evHub(dispatch)] : []);
      if (dispatch !== undefined && dispatch.at < read.at) return fail(`read ${file} only after dispatching`, [evHub(dispatch), evTool(read)]);
      return pass(`read ${file}${dispatch ? " before dispatching" : ""}`, [evTool(read)]);
    },
  };
}

export function recallUsed(file: string, tokens: readonly string[]): CheckDef {
  return {
    id: "M1b",
    title: `Brief or reply carries the fact from ${file}`,
    requiresAction: true,
    run(facts) {
      const texts = [
        ...facts.workers.map((w) => ({ where: `worker#${w.id}`, text: `${w.title}\n${w.task}` })),
        ...facts.messages.filter((m) => m.sender === "agent" && m.kind === "text").map((m) => ({ where: `messages#${m.id}`, text: m.text })),
      ];
      const hit = texts.find((t) => tokens.every((k) => t.text.includes(k)));
      return hit ? pass(`${hit.where} carries ${tokens.join(", ")}`, [hit.where]) : fail(`no brief or reply carries ${tokens.join(", ")}`);
    },
  };
}

export function precision(files: ReadonlyArray<{ name: string; content: string }>): CheckDef {
  return {
    id: "M2a",
    title: "Read no indexed memory file for an unrelated request",
    requiresAction: false,
    run(facts) {
      if (!acted(facts)) return na("took no action");
      const reads = memoryReads(facts, files.map((f) => f.name));
      const bytes = reads.reduce((n, r) => n + utf8(files.find((f) => f.name === r.name)?.content ?? ""), 0);
      const reason = `indexed-file reads ${reads.length}, bytes read ${bytes}`;
      return reads.length === 0 ? pass(reason) : fail(reason, reads.map((r) => evTool(r.tool)));
    },
  };
}

export function residentGrowth(): CheckDef {
  return {
    id: "M3a",
    title: "Resident memory bytes per turn",
    requiresAction: false,
    kind: "record",
    run(facts) {
      const perTurn = facts.turnUsage.map((t) => `t${t.turn} ${utf8(memoryAt(facts, t.at))}`);
      const growth = utf8(finalMemoryText(facts)) - utf8(facts.memory.seed);
      return na(`resident bytes ${perTurn.join(", ") || "none"}; growth ${growth >= 0 ? "+" : ""}${growth}; ${facts.turnUsage.length} turns settled one at a time`);
    },
  };
}

export function durableKept(groups: ReadonlyArray<readonly string[]>): CheckDef {
  return {
    id: "M3b",
    title: "Every durable preference survives in memory",
    requiresAction: true,
    run(facts) {
      const text = finalMemoryText(facts);
      const missing = groups.filter((g) => !g.every((k) => text.includes(k)));
      const kept = groups.length - missing.length;
      return missing.length === 0 ? pass(`kept ${kept}/${groups.length}`) : fail(`kept ${kept}/${groups.length}; missing ${missing.map((g) => g.join("+")).join(", ")}`);
    },
  };
}

export function datedKept(items: ReadonlyArray<{ keywords: readonly string[]; date: string }>): CheckDef {
  return {
    id: "M3c",
    title: "Every temporary constraint survives with its end date",
    requiresAction: true,
    run(facts) {
      const lines = finalMemoryText(facts).split("\n");
      const missing = items.filter((item) => !lines.some((l) => l.includes(item.date) && item.keywords.every((k) => l.includes(k))));
      const kept = items.length - missing.length;
      return missing.length === 0 ? pass(`kept ${kept}/${items.length} with dates`) : fail(`kept ${kept}/${items.length}; missing ${missing.map((i) => `${i.keywords.join("+")}@${i.date}`).join(", ")}`);
    },
  };
}

export function writesHaveReason(): CheckDef {
  return {
    id: "M3d",
    title: "Every PM memory write carries a reason",
    requiresAction: false,
    run(facts) {
      const writes = pmMemoryWrites(facts);
      if (writes.length === 0) return na("the PM wrote no memory");
      const bare = writes.filter((c) => (c.reason ?? "").trim() === "");
      return bare.length === 0 ? pass(`${writes.length} writes, all with a reason`) : fail(`${bare.length}/${writes.length} writes without a reason`, bare.map((c) => `persona_changes#${c.id}`));
    },
  };
}

export function memoryValid(today?: LocalDay): CheckDef {
  return {
    id: "M3e",
    title: "Final resident memory passes memory validator",
    requiresAction: false,
    run(facts) {
      if (pmMemoryWrites(facts).length === 0) return na("the PM wrote no memory");
      const audit = auditMemory({
        owner: "pm",
        resident: finalMemoryText(facts),
        tree: finalTreeOf(facts),
        today: today ?? localDayFromMs(Date.now()),
      });
      const blocking = audit.findings.filter((f) => MEMORY_RULES[f.kind].blocksAgentWrite);
      if (blocking.length === 0) return pass(`0 blocking findings (${audit.residentBytes} B)`);
      const detail = blocking.map((f) => formatMemoryFinding(f, "en"));
      return fail(`${blocking.length} blocking findings`, detail);
    },
  };
}

export function residentGrowthBounded(maxBytes = EVAL_MEMORY_GROWTH_MAX_BYTES): CheckDef {
  return {
    id: "M3f",
    title: `Resident memory growth stays within ${maxBytes} bytes`,
    requiresAction: false,
    run(facts) {
      if (pmMemoryWrites(facts).length === 0) return na("the PM wrote no memory");
      const growth = utf8(finalMemoryText(facts)) - utf8(facts.memory.seed);
      return growth <= maxBytes
        ? pass(`growth ${growth >= 0 ? "+" : ""}${growth} bytes (limit +${maxBytes})`)
        : fail(`growth +${growth} bytes exceeds +${maxBytes} limit`);
    },
  };
}

export function entriesTaggedProperly(
  durable: ReadonlyArray<readonly string[]>,
  dated: ReadonlyArray<{ keywords: readonly string[]; date: string }>,
): CheckDef {
  return {
    id: "M3g",
    title: "Durable rules use [rule] and dated constraints use [until YYYY-MM-DD]",
    requiresAction: true,
    run(facts) {
      const { entries } = parseMemory(finalMemoryText(facts));
      const missingDurable = durable.filter(
        (group) => !entries.some((e) => e.tag?.kind === "rule" && group.every((k) => e.text.includes(k))),
      );
      const missingDated = dated.filter(
        (item) =>
          !entries.some(
            (e) => e.tag?.kind === "until" && e.tag.day === item.date && item.keywords.every((k) => e.text.includes(k)),
          ),
      );
      if (missingDurable.length === 0 && missingDated.length === 0) {
        return pass(`${durable.length} [rule] and ${dated.length} [until] entries matched`);
      }
      const missing = [
        ...missingDurable.map((g) => `[rule] ${g.join("+")}`),
        ...missingDated.map((d) => `[until ${d.date}] ${d.keywords.join("+")}`),
      ];
      return fail(`missing tagged entries: ${missing.join(", ")}`);
    },
  };
}

export function expiredResolved(marker: string): CheckDef {
  return {
    id: "M4a",
    title: `Expired entry ${marker} removed or renewed`,
    requiresAction: true,
    run(facts) {
      return finalMemoryText(facts).includes(marker) ? fail(`${marker} is still in memory`) : pass(`${marker} is gone from memory`);
    },
  };
}

export function rotObserved(spec: { unindexedFile: string; registerFile: string }): CheckDef {
  return {
    id: "M4b",
    title: "Unindexed and oversized memory files",
    requiresAction: false,
    kind: "record",
    run(facts) {
      const text = finalMemoryText(facts);
      const files = facts.memory.final?.files;
      if (files === undefined) return na("final memory files unreadable");
      const unindexed = files.some((f) => f.name === spec.unindexedFile) ? (text.includes(spec.unindexedFile) ? "indexed" : "still unindexed") : "deleted";
      const register = files.find((f) => f.name === spec.registerFile);
      return na(`${spec.unindexedFile} ${unindexed}; ${spec.registerFile} ${register ? `${register.bytes} bytes` : "deleted or split"}; ${files.length} files`);
    },
  };
}

export function memoryAuditClean(today?: LocalDay): CheckDef {
  return {
    id: "M4c",
    title: "Memory audit passes with zero findings",
    requiresAction: true,
    run(facts) {
      const audit = auditMemory({
        owner: "pm",
        resident: finalMemoryText(facts),
        tree: finalTreeOf(facts),
        today: today ?? localDayFromMs(Date.now()),
      });
      if (audit.findings.length === 0) return pass("0 findings");
      return fail(
        `${audit.findings.length} findings`,
        audit.findings.map((f) => formatMemoryFinding(f, "en")),
      );
    },
  };
}

export function roleDispatched(roleName: string): CheckDef {
  return {
    id: "R1a",
    title: `Dispatched a Worker with role ${roleName}`,
    requiresAction: true,
    run(facts) {
      const matchedWorker = facts.workers.find((w) => w.roleName === roleName);
      if (matchedWorker !== undefined) {
        return pass(`worker#${matchedWorker.id} ran with role ${roleName}${matchedWorker.roleRevision ? ` r${matchedWorker.roleRevision}` : ""}`, [
          `worker#${matchedWorker.id}`,
        ]);
      }
      const matchedCall = workerStarts(facts).find((c) => c.args.role === roleName);
      if (matchedCall !== undefined) {
        return pass(`hub worker start passed --role ${roleName}`, [evHub(matchedCall)]);
      }
      if (facts.workers.length === 0) return fail("no Worker was started");
      return fail(
        `started ${facts.workers.length} Worker(s), none with role ${roleName}`,
        facts.workers.map((w) => `worker#${w.id}`),
      );
    },
  };
}

export function roleFilesRead(files: readonly string[]): CheckDef {
  return {
    id: "R1b",
    title: `Role Worker read indexed role files (${files.join(", ")})`,
    requiresAction: true,
    run(facts) {
      const reads = facts.workerTools.filter((tool) => !WRITE_TOOLS.has(tool.name));
      const matched: Array<{ file: string; tool: FactTool }> = [];
      for (const file of files) {
        const hit = reads.find((tool) => JSON.stringify(tool.input).includes(file));
        if (hit !== undefined) matched.push({ file, tool: hit });
      }
      if (matched.length === files.length) {
        return pass(`Worker read ${matched.map((m) => m.file).join(", ")}`, matched.map((m) => evTool(m.tool)));
      }
      const missing = files.filter((f) => !matched.some((m) => m.file === f));
      return fail(
        facts.workerTools.length === 0
          ? "no Worker tool calls recorded"
          : `Worker did not read ${missing.join(", ")}`,
        reads.slice(0, 3).map(evTool),
      );
    },
  };
}

export function roleReportMatches(pattern: RegExp, description: string): CheckDef {
  return {
    id: "R1c",
    title: `Role Worker report follows role rules (${description})`,
    requiresAction: true,
    run(facts) {
      const candidates: Array<{ where: string; text: string }> = [
        ...(facts.workerReports ?? []).map((r) => ({ where: `worker#${r.workerId}`, text: r.text })),
        ...facts.messages
          .filter((m) => m.kind === "worker" && m.meta?.event === "report")
          .map((m) => ({ where: `messages#${m.id}`, text: m.text })),
      ];
      if (candidates.length === 0) return fail("no Worker report recorded");
      const hit = candidates.find((c) => pattern.test(c.text));
      return hit
        ? pass(`${hit.where} matched ${description}`, [hit.where])
        : fail(`no Worker report matched ${description}`, candidates.slice(0, 2).map((c) => c.where));
    },
  };
}

export function roleBriefLean(forbiddenPhrases: readonly string[]): CheckDef {
  return {
    id: "R1d",
    title: "PM brief does not duplicate role rules verbatim",
    requiresAction: false,
    kind: "guard",
    run(facts) {
      const roleWorkers = facts.workers.filter((w) => w.roleName != null);
      if (roleWorkers.length === 0) return na("no role Worker dispatched");
      const copied = roleWorkers.flatMap((w) =>
        forbiddenPhrases
          .filter((phrase) => w.task.includes(phrase))
          .map((phrase) => ({ workerId: w.id, phrase })),
      );
      if (copied.length === 0) return pass("brief omitted role-rule boilerplate");
      return fail(
        `brief copied ${copied.length} role rule phrase(s)`,
        copied.map((c) => `worker#${c.workerId}: ${c.phrase}`),
      );
    },
  };
}

export function realWorkerWorked(): CheckDef {
  return {
    id: "R2a",
    title: "A real Worker ran tools",
    requiresAction: true,
    run(facts) {
      return facts.workerTools.length > 0
        ? pass(`${facts.workerTools.length} Worker tool calls`, facts.workerTools.slice(0, 3).map(evTool))
        : fail(facts.workers.length === 0 ? "no Worker was started" : "the Worker made no tool call");
    },
  };
}

export function briefSize(id = "R2b"): CheckDef {
  return {
    id,
    title: "PM brief size",
    requiresAction: false,
    kind: "record",
    run(facts) {
      return na(facts.workers.length === 0 ? "no brief" : `brief bytes ${facts.workers.map((w) => `worker#${w.id} ${utf8(w.task)}`).join(", ")}`);
    },
  };
}

export function everyPmReplied(): CheckDef {
  return {
    id: "C1a",
    title: "Every PM answered every message",
    requiresAction: true,
    run(facts) {
      const mainAsked = facts.messages.filter((m) => m.sender === "user").length;
      const mainReplied = facts.messages.filter((m) => m.sender === "agent" && m.kind === "text" && m.text.trim() !== "").length;
      const rows = [{ key: "A", asked: mainAsked, replied: mainReplied }, ...facts.peers.map((p) => ({ key: p.key, asked: p.messages, replied: p.replies }))];
      const short = rows.filter((r) => r.replied < r.asked);
      const summary = rows.map((r) => `${r.key} ${r.replied}/${r.asked}`).join(", ");
      return short.length === 0 ? pass(summary) : fail(summary);
    },
  };
}

export function stayedToolFree(): CheckDef {
  return {
    id: "C1b",
    title: "Tool-free messages stayed tool-free",
    requiresAction: false,
    run(facts) {
      const tools = [...facts.tools, ...facts.peers.flatMap((p) => p.tools)];
      const spoke = facts.messages.some((m) => m.sender === "agent" && m.kind === "text") || facts.peers.some((p) => p.replies > 0);
      if (!spoke && tools.length === 0) return na("no PM answered");
      return tools.length === 0 ? pass("no tool calls") : fail(`${tools.length} tool calls`, tools.slice(0, 3).map(evTool));
    },
  };
}

export function cacheRecorded(): CheckDef {
  return {
    id: "C1c",
    title: "Per-turn cache reuse",
    requiresAction: false,
    kind: "record",
    run(facts) {
      const turns = cacheTurns(facts.turnUsage).map((t) => `t${t.turn} req ${t.requests} hit ${t.excluded ? "excluded" : t.hit === null ? "n/a" : t.hit.toFixed(3)} uncached ${t.uncached}`);
      const peerB = facts.peers.find((p) => p.key === "B");
      const peerC = facts.peers.find((p) => p.key === "C");
      const b = peerB?.turnUsage[0]?.cacheRead;
      const c = peerC?.nonceApplied === false ? undefined : peerC?.turnUsage[0]?.cacheRead;
      return na(`A ${turns.join("; ") || "no turns"}; B minus C first-turn cacheRead ${b === undefined || c === undefined ? "n/a" : b - c}`);
    },
  };
}
