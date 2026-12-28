import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { normalizePathForComparison, unlinkDirectoryLinkSync } from "../platform/index.ts";
import type { MemoryTreeResponse } from "../../shared/api.ts";
import { normalizeName, systemMessageDedupeKey, utf8Bytes } from "../../shared/domain.ts";
import { canRequestClaudeCodeMode } from "../../vendors/registry.ts";
import type {
  AgentSessionRow,
  ConversationId,
  PersonaChange,
  PersonaChangeId,
  Pm,
  PmId,
  SessionId,
} from "../../shared/domain.ts";
import type {
  CreatePmInput,
  CreatePmResult,
  EditPersonaInput,
  EditPersonaResult,
  LedgerActor,
  PersonaUpdate,
  PersonaView,
  SyncPersonaFilesResult,
} from "../../shared/ledger.ts";
import {
  MAX_NAME_CHARS,
  MAX_PERSONA_BYTES,
  PERSONA_CHANGES_LIMIT,
  PM_ARCHIVE_RETENTION_MS,
} from "../../shared/limits.ts";
import {
  localDayFromMs,
  type MemoryEnvEntry,
  type MemoryFileDetail,
  type MemoryOwner,
  type MemoryTreeItem,
  type WorkerRoleId,
} from "../../shared/memory.ts";
import {
  agentMemoryWriteVerdict,
  formatMemoryWriteRejection,
} from "../../shared/memory-audit.ts";
import {
  AGENT_VENDORS,
  checkAgentSetting,
  checkEffort,
  checkModel,
  checkModelEffort,
  defaultPmVendor,
  effortLabel,
  isAgentVendor,
  normalizeEffortInput,
  splitModelEffort,
  vendorLabel,
} from "../../shared/vendors.ts";
import type { AgentSetting, AgentVendor } from "../../shared/vendors.ts";
import { personaFilePath, removeSessionLaunchDir } from "../../shared/paths.ts";
import { LOG_PREFIX } from "../../shared/names.ts";
import { isJellyColorId, isPmFruit, pickNewPmLook, resolvePmLook, type PmLookSetting, type SlimeLook } from "../../shared/slimes.ts";
import { auditPmMemoryWithRoles, buildMemoryTreeResponse } from "../memory/shared-audit.ts";
import { createMemoryStore, type MemoryStore, type ReconcileMemoryIndexResult } from "../memory/store.ts";
import type { MemoryEnvStore } from "../memory/env-store.ts";
import { getAgentSession, type Db } from "../store/index.ts";
import { assertHubLimit, fail } from "./context.ts";
import type { LedgerContext, LedgerFiles, Pending } from "./context.ts";
import { contentHash } from "./files.ts";
import type { LedgerMessages } from "./messages.ts";
import { PM_SELECT, toConversation, toPersonaChange, toPm } from "./rows.ts";
import type { ConversationDbRow, PersonaChangeDbRow, PmDbRow } from "./rows.ts";
import type { LedgerSessions } from "./sessions.ts";

export type PersonaEditor = { actor: "user" } | { actor: "file" } | { actor: "fallback" } | { actor: "pm"; session: AgentSessionRow };

const BAD_NAME = `不能是空的、超过 ${MAX_NAME_CHARS} 个字，或带换行等控制字符`;

const agentOf = (pm: PmDbRow): AgentSetting => ({ vendor: pm.vendor as AgentVendor, model: pm.default_model, effort: pm.effort });

const sameAgent = (a: AgentSetting, b: AgentSetting) => a.vendor === b.vendor && a.model === b.model && a.effort === b.effort;

function agentNotes(
  rawBefore: AgentSetting,
  rawAfter: AgentSetting,
  label: LedgerContext["modelLabel"],
  catalogOf?: (vendor: AgentVendor) => ReturnType<LedgerContext["modelCatalog"]>,
): string[] {
  const catalogBefore = catalogOf?.(rawBefore.vendor) ?? null;
  const catalogAfter = catalogOf?.(rawAfter.vendor) ?? null;
  // Old agy rows store effort inside the model id, so split them before comparing.
  const before = { vendor: rawBefore.vendor, ...splitModelEffort(rawBefore.vendor, rawBefore.model, rawBefore.effort, catalogBefore) };
  const after = { vendor: rawAfter.vendor, ...splitModelEffort(rawAfter.vendor, rawAfter.model, rawAfter.effort, catalogAfter) };
  const notes: string[] = [];
  if (before.vendor !== after.vendor) notes.push(`厂商：${vendorLabel(before.vendor)} → ${vendorLabel(after.vendor)}`);
  if (before.model !== after.model) notes.push(`模型：${label(before.vendor, before.model)} → ${label(after.vendor, after.model)}`);
  if (before.effort !== after.effort) {
    notes.push(`思考程度：${effortLabel(before.effort, before.vendor, catalogBefore)} → ${effortLabel(after.effort, after.vendor, catalogAfter)}`);
  }
  return notes;
}

function optionalSetting(value: unknown, what: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw fail("invalid", `${what}要是字符串`);
  return value.trim() || null;
}

function validAgent(raw: { vendor: unknown; model: unknown; effort: unknown }, catalogOf?: (vendor: AgentVendor) => ReturnType<LedgerContext["modelCatalog"]>): AgentSetting {
  const vendorCandidate = isAgentVendor(raw.vendor) ? raw.vendor : null;
  const catalog = vendorCandidate ? (catalogOf?.(vendorCandidate) ?? null) : null;
  const setting = {
    vendor: raw.vendor,
    model: optionalSetting(raw.model, "模型"),
    effort: normalizeEffortInput(vendorCandidate, optionalSetting(raw.effort, "思考程度"), catalog),
  };
  const problem = checkAgentSetting(setting, catalog);
  if (problem !== null) throw fail("invalid", problem);
  const { vendor, model, effort } = setting as AgentSetting;
  return { vendor, ...splitModelEffort(vendor, model, effort, catalog) };
}

function nextAgent(current: AgentSetting, input: EditPersonaInput, catalogOf?: (vendor: AgentVendor) => ReturnType<LedgerContext["modelCatalog"]>): AgentSetting {
  if (input.vendor !== undefined && !isAgentVendor(input.vendor)) throw fail("invalid", `厂商只能是 ${AGENT_VENDORS.join("、")}`);
  const vendor = input.vendor ?? current.vendor;
  const catalog = catalogOf?.(vendor) ?? null;
  // A vendor switch resets model and effort, because the old vendor's values do not apply.
  const touched = input.model !== undefined || input.effort !== undefined;
  const from =
    vendor !== current.vendor
      ? { model: null, effort: null }
      : touched
        ? splitModelEffort(vendor, current.model, current.effort, catalog)
        : { model: current.model, effort: current.effort };
  const model = input.model === undefined ? from.model : optionalSetting(input.model, "模型");
  const effort = input.effort === undefined ? from.effort : normalizeEffortInput(vendor, optionalSetting(input.effort, "思考程度"), catalog);
  const next = input.model !== undefined && input.effort === undefined
    ? splitModelEffort(vendor, model, effort, catalog)
    : { model, effort };
  const problem =
    (input.model !== undefined ? checkModel(vendor, model) : null) ??
    (input.effort !== undefined ? checkEffort(vendor, effort, catalog) : null) ??
    (touched ? checkModelEffort(vendor, next.model, next.effort, catalog) : null);
  if (problem !== null) throw fail("invalid", problem);
  return { vendor, ...next };
}
export type LedgerPersona = ReturnType<typeof createLedgerPersona>;

export interface PersonaHandoverHooks {
  switchVendorIn?: (p: Pending, conversationId: ConversationId, agent: AgentSetting) => void;
  clearVendorSwitchIn?: (conversationId: ConversationId) => void;
  cancelHandoverIn?: (p: Pending, conversationId: ConversationId) => void;
  endOpenWorkersIn?: (p: Pending, pmId: PmId) => void;
  onMemoryChanged?: (owner: MemoryOwner) => void;
  assertRoleMemoryAccess?: (roleId: WorkerRoleId, mode: "read" | "write") => void;
  onPurgeOwners?: (pmId: PmId, roleIds: readonly WorkerRoleId[]) => void;
}

const pmOwner = (pmId: PmId): MemoryOwner => ({ kind: "pm", pmId });

function latestCompactionAt(db: Db, conversationId: ConversationId | null, sessionId: SessionId): number | null {
  if (conversationId === null) return null;
  const key = systemMessageDedupeKey(conversationId, { event: "context.compacted", sessionId, uuid: "*", trigger: null });
  return db.get<{ at: number | null }>("SELECT max(created_at) AS at FROM messages WHERE dedupe_key GLOB ?", key)?.at ?? null;
}

function createPersonaMemoryFileAccessors(deps: {
  db: Db;
  memoryStore: MemoryStore;
  memoryEnv?: MemoryEnvStore;
  requirePm: (pmId: PmId) => unknown;
  assertPmNotArchived: (pmId: PmId) => void;
  assertRoleMemoryAccess?: (roleId: WorkerRoleId, mode: "read" | "write") => void;
  onMemoryChanged?: (owner: MemoryOwner) => void;
}) {
  const { db, memoryStore, memoryEnv, requirePm, assertPmNotArchived, assertRoleMemoryAccess, onMemoryChanged } = deps;

  const assertMemoryOwner = (owner: MemoryOwner, mode: "read" | "write"): void => {
    if (owner.kind === "role") {
      if (assertRoleMemoryAccess === undefined) {
        throw fail("not_found", `Unknown memory owner: role:${owner.roleId}`);
      }
      assertRoleMemoryAccess(owner.roleId, mode);
      return;
    }
    requirePm(owner.pmId);
    if (mode === "write") assertPmNotArchived(owner.pmId);
  };

  return {
    listMemoryTree(owner: MemoryOwner): MemoryTreeItem[] {
      assertMemoryOwner(owner, "read");
      return memoryStore.tree(owner);
    },
    getMemoryTree(owner: MemoryOwner): MemoryTreeResponse {
      assertMemoryOwner(owner, "read");
      return buildMemoryTreeResponse(db, memoryStore, owner);
    },
    getMemoryFile(owner: MemoryOwner, path: string): MemoryFileDetail {
      assertMemoryOwner(owner, "read");
      return memoryStore.readFile(owner, path);
    },
    putMemoryFile(
      owner: MemoryOwner,
      path: string,
      content: string,
      options?: { readonly createOnly?: boolean },
    ): { file: MemoryFileDetail; totalBytes: number } {
      assertMemoryOwner(owner, "write");
      const written = memoryStore.writeFile(owner, path, content, options);
      onMemoryChanged?.(owner);
      return written;
    },
    deleteMemoryFile(owner: MemoryOwner, path: string): void {
      assertMemoryOwner(owner, "write");
      memoryStore.deleteFile(owner, path);
      onMemoryChanged?.(owner);
    },
    getMemoryEnv(owner: MemoryOwner): MemoryEnvEntry[] {
      assertMemoryOwner(owner, "read");
      return memoryEnv?.readEntries(owner) ?? [];
    },
    setMemoryEnv(owner: MemoryOwner, entries: readonly MemoryEnvEntry[]): MemoryEnvEntry[] {
      assertMemoryOwner(owner, "write");
      if (memoryEnv === undefined) throw fail("invalid", "Private environment store is not configured");
      return memoryEnv.writeEntries(owner, entries);
    },
    listMemoryEnvKeys(owner: MemoryOwner): string[] {
      assertMemoryOwner(owner, "read");
      return memoryEnv?.listKeys(owner) ?? [];
    },
  };
}

export function createLedgerPersona(
  ctx: LedgerContext,
  sessions: LedgerSessions,
  messages: LedgerMessages,
  files: LedgerFiles,
  hooks: PersonaHandoverHooks = {},
  sharedMemoryStore?: MemoryStore,
  sharedMemoryEnv?: MemoryEnvStore,
) {
  const { db, now, write } = ctx;
  const { insertSession, dropRateLimitRejection, updateLive } = sessions;
  const { insertSystemMessage } = messages;
  const { pmHomeRoot, personasDir, pmMemoryDir, pmMemoryFallbackDir, writeFile } = files;
  const memoryStore = sharedMemoryStore ?? createMemoryStore({ pmMemoryDir: pmMemoryDir ?? pmMemoryFallbackDir });

  const persistPmMemoryIndex = (pmId: PmId, text: string): boolean => {
    if (pmMemoryDir === undefined) return false;
    return memoryStore.writeIndex(pmOwner(pmId), text);
  };

  const pmRow = (id: PmId) => db.get<PmDbRow>(`${PM_SELECT} WHERE p.id = ?`, id) ?? null;

  const isPmArchived = (pmId: PmId): boolean =>
    db.get("SELECT 1 AS x FROM pm_archives WHERE pm_id = ?", pmId) !== undefined;

  const assertPmNotArchived = (pmId: PmId): void => {
    if (isPmArchived(pmId)) throw fail("conflict", "这个项目经理已归档，请先恢复");
  };

  const assertConversationNotArchived = (conversationId: ConversationId): void => {
    const row = db.get<{ pm_id: number | null }>("SELECT pm_id FROM conversations WHERE id = ?", conversationId);
    if (row?.pm_id != null) assertPmNotArchived(row.pm_id);
  };

  const requirePm = (id: PmId): PmDbRow => {
    const row = pmRow(id);
    if (row === null) throw fail("not_found", `没有编号 ${id} 的项目经理`);
    return row;
  };

  const pmSession = (id: SessionId): (AgentSessionRow & { pmId: PmId }) | null => {
    const row = getAgentSession(db, id);
    return row !== null && row.role === "pm" && row.pmId !== null ? (row as AgentSessionRow & { pmId: PmId }) : null;
  };

  const privateConversation = (pmId: PmId): ConversationDbRow | null =>
    db.get<ConversationDbRow>("SELECT * FROM conversations WHERE kind = 'pm' AND pm_id = ? ORDER BY id LIMIT 1", pmId) ?? null;

  /** Write via temp file plus rename and update persona_file_hash only on success, so a failed write is retried at startup. */
  const persistPersonaFile = (pmId: PmId, text: string): boolean => {
    if (personasDir === undefined) return false;
    const file = personaFilePath(personasDir, pmId);
    try {
      writeFile(file, text);
    } catch (error) {
      console.error(`${LOG_PREFIX} 写性格设定文件失败 ${file}:`, error);
      return false;
    }
    db.run("UPDATE pms SET persona_file = ?, persona_file_hash = ? WHERE id = ?", file, contentHash(text), pmId);
    return true;
  };

  const validName = (raw: string, what: string): string => {
    const name = typeof raw === "string" ? normalizeName(raw) : null;
    if (name === null) throw fail("invalid", `${what}名字不对：${BAD_NAME}`);
    return name;
  };

  const validPersonaText = (text: string) => {
    if (typeof text !== "string") throw fail("invalid", "记忆必须是文字");
    assertHubLimit("memory.text", text);
  };

  const getPersona = (pmId: PmId, activePending?: Pending): PersonaView => {
    requirePm(pmId);
    reconcilePmMemoryIndex(pmId, activePending);
    const pm = requirePm(pmId);
    const active = switchingHandover(pmId);
    const agent = active !== null ? { vendor: active.to_vendor as AgentVendor, model: active.to_model, effort: active.to_effort } : agentOf(pm);
    const changes = db
      .all<PersonaChangeDbRow>("SELECT * FROM persona_changes WHERE pm_id = ? ORDER BY id DESC LIMIT ?", pmId, PERSONA_CHANGES_LIMIT)
      .map(toPersonaChange);
    const owner = pmOwner(pmId);
    const resident = pm.persona ?? "";
    const { tree, audit } = auditPmMemoryWithRoles(db, memoryStore, pmId, resident, localDayFromMs(now()));
    const { findings } = audit;
    const envKeyCount = sharedMemoryEnv?.listKeys(owner).length ?? 0;
    const workerRoleCount =
      db.get<{ count: number }>(
        `SELECT COUNT(*) AS count
           FROM worker_roles wr
           JOIN projects pr ON pr.id = wr.project_id
          WHERE pr.pm_id = ? AND pr.status = 'active' AND wr.archived_at IS NULL`,
        pmId,
      )?.count ?? 0;
    return {
      pmId,
      text: resident,
      ...agent,
      switchingToVendor: active !== null ? (active.to_vendor as AgentVendor) : null,
      changes,
      revertableChangeId: changes[0]?.id ?? null,
      memoryFileCount: tree === null ? null : tree.filter((item) => !item.isDir).length,
      envKeyCount,
      workerRoleCount,
      findings,
    };
  };

  const switchingHandover = (pmId: PmId): { to_vendor: string; to_model: string | null; to_effort: string | null } | null => {
    const conv = privateConversation(pmId);
    if (conv === null) return null;
    return (
      db.get<{ to_vendor: string; to_model: string | null; to_effort: string | null }>(
        "SELECT to_vendor, to_model, to_effort FROM handovers WHERE conversation_id = ? AND status IN ('queued', 'forking', 'writing', 'ready') AND to_vendor IS NOT NULL",
        conv.id,
      ) ?? null
    );
  };

  const effectiveAgent = (pm: PmDbRow): AgentSetting => {
    const active = switchingHandover(pm.id);
    return active !== null ? { vendor: active.to_vendor as AgentVendor, model: active.to_model, effort: active.to_effort } : agentOf(pm);
  };

  const personaRevision = (pmId: PmId): number =>
    db.get<{ id: number | null }>("SELECT MAX(id) AS id FROM persona_changes WHERE pm_id = ?", pmId)?.id ?? 0;

  const personaUpdate = (sessionId: SessionId, sinceRevision: number): PersonaUpdate | null => {
    const session = pmSession(sessionId);
    if (session === null) return null;
    reconcilePmMemoryIndex(session.pmId);
    const pm = requirePm(session.pmId);
    const after = db.all<PersonaChangeDbRow>("SELECT * FROM persona_changes WHERE pm_id = ? AND id > ? ORDER BY id", pm.id, sinceRevision);
    if (after.length === 0) return { revision: sinceRevision, persona: null };
    const base = db.get<PersonaChangeDbRow>("SELECT * FROM persona_changes WHERE id = ? AND pm_id = ?", sinceRevision, pm.id);
    const seenText = base?.text_after ?? after[0]!.text_before;
    const text = pm.persona ?? "";
    const compactedAt = latestCompactionAt(db, session.conversationId, sessionId);
    const bySelf = (changed: (r: PersonaChangeDbRow) => boolean) =>
      after.filter(changed).every((r) => r.actor === "pm" && r.session_id === sessionId && (compactedAt === null || r.created_at > compactedAt));
    return {
      revision: after.at(-1)!.id,
      persona: text === seenText ? null : { text, bySelf: bySelf((r) => r.text_before !== r.text_after) },
    };
  };

  // A revert posts a chat row exactly when its target did, so the chat Undo button never outlives the latest change.
  const isSilentChange = (id: PersonaChangeId): boolean => {
    for (let next: number | null = id; next !== null; ) {
      const row: Pick<PersonaChangeDbRow, "actor" | "text_before" | "text_after" | "revert_of"> | undefined = db.get(
        "SELECT actor, text_before, text_after, revert_of FROM persona_changes WHERE id = ?",
        next,
      );
      if (row === undefined || row.actor !== "user" || row.text_before !== row.text_after) return false;
      next = row.revert_of;
    }
    return true;
  };

  const editPersonaIn = (
    p: Pending,
    pm: PmDbRow,
    next: { text: string; agent: AgentSetting; reason: string | null },
    editor: PersonaEditor,
    revertOf: PersonaChangeId | null = null,
  ): PersonaChange | null => {
    const textBefore = pm.persona ?? "";
    const agentBefore = effectiveAgent(pm);
    const agentChanged = !sameAgent(agentBefore, next.agent);
    if (revertOf === null && next.text === textBefore && !agentChanged && pm.persona !== null) return null;
    const t = now();
    const conversationId = privateConversation(pm.id)?.id;
    const switchingVendor = next.agent.vendor !== (pm.vendor as AgentVendor);
    if (switchingVendor) {
      db.run("UPDATE pms SET persona = ? WHERE id = ?", next.text, pm.id);
    } else {
      db.run(
        "UPDATE pms SET persona = ?, vendor = ?, default_model = ?, effort = ? WHERE id = ?",
        next.text,
        next.agent.vendor,
        next.agent.model,
        next.agent.effort,
        pm.id,
      );
      if (agentChanged) {
        const changed = db.all<{ id: SessionId }>(
          "UPDATE agent_sessions SET model = ?, effort = ?, updated_at = ? WHERE pm_id = ? AND role = 'pm' AND status != 'ended' RETURNING id",
          next.agent.model,
          next.agent.effort,
          t,
          pm.id,
        );
        for (const { id } of changed) {
          // A quota hit on the old model does not apply to the new one, so clear it.
          if (next.agent.model !== agentBefore.model) dropRateLimitRejection(p, id);
          updateLive(p, id, () => {});
        }
      }
      if (conversationId !== undefined) hooks.clearVendorSwitchIn?.(conversationId);
    }
    const change = toPersonaChange(
      db.get<PersonaChangeDbRow>(
        `INSERT INTO persona_changes (pm_id, actor, session_id, text_before, text_after,
                                      vendor_before, vendor_after, model_before, model_after, effort_before, effort_after,
                                      reason, revert_of, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        pm.id,
        editor.actor,
        editor.actor === "pm" ? editor.session.id : null,
        textBefore,
        next.text,
        agentBefore.vendor,
        next.agent.vendor,
        agentBefore.model,
        next.agent.model,
        agentBefore.effort,
        next.agent.effort,
        next.reason,
        revertOf,
        t,
      )!,
    );
    p.changes.push({ type: "pm.updated", data: { pm: toPm(pmRow(pm.id)!) } });
    const settingOnly = agentChanged && next.text === textBefore;
    const silent = editor.actor === "user" && settingOnly && (revertOf === null || isSilentChange(revertOf));
    if (conversationId !== undefined && !silent) {
      const notes = agentNotes(agentBefore, next.agent, ctx.modelLabel, ctx.modelCatalog);
      const settingNote = notes.length === 0 ? "" : `（${notes.join("，")}）`;
      const reasonNote = next.reason === null ? "" : `。理由：${next.reason}`;
      const what = settingOnly ? "设置" : "记忆";
      const text =
        revertOf !== null ? `已撤销${pm.name}的上一次${what}修改${settingNote}` :
        editor.actor === "pm" ? `${pm.name}改了自己的记忆${settingNote}${reasonNote}` :
        editor.actor === "file" ? `发现${pm.name}的记忆文件被手改过，已按文件更新` :
        editor.actor === "fallback" ? `自动切换了${pm.name}的${what}${settingNote}${reasonNote}` :
        `你改了${pm.name}的${what}${settingNote}${reasonNote}`;
      insertSystemMessage(p, conversationId, { event: "persona.changed", pmId: pm.id, personaChangeId: change.id, revertOf }, text);
    }
    if (conversationId !== undefined && switchingVendor) hooks.switchVendorIn?.(p, conversationId, next.agent);
    p.after.push(() => {
      persistPersonaFile(pm.id, next.text);
      persistPmMemoryIndex(pm.id, next.text);
      if (next.text !== textBefore) hooks.onMemoryChanged?.(pmOwner(pm.id));
    });
    return change;
  };

  function reconcilePmMemoryIndex(pmId: PmId, activePending?: Pending): ReconcileMemoryIndexResult | null {
    if (pmMemoryDir === undefined) return null;
    const pm = pmRow(pmId);
    if (pm === null) return null;
    return memoryStore.reconcileIndex(pmOwner(pmId), {
      dbText: pm.persona ?? "",
      fallbackHash: pm.persona_file_hash,
      readOnly: isPmArchived(pmId),
      nowMs: now(),
      onDiskEdit: (diskText) => {
        if (activePending !== undefined) {
          editPersonaIn(activePending, pm, { text: diskText, agent: effectiveAgent(pm), reason: null }, { actor: "file" });
          return "staged";
        }
        if (!db.inTransaction) {
          write((txPending) => {
            const fresh = pmRow(pmId);
            if (fresh !== null) {
              editPersonaIn(txPending, fresh, { text: diskText, agent: effectiveAgent(fresh), reason: null }, { actor: "file" });
            }
          });
          return "committed";
        }
        return false;
      },
    });
  }

  const editPersonaChecked = (p: Pending, pmId: PmId, input: EditPersonaInput, editor: PersonaEditor): PersonaChange | null => {
    requirePm(pmId);
    assertPmNotArchived(pmId);
    reconcilePmMemoryIndex(pmId, p);
    const pm = requirePm(pmId);
    const touchesAgent = input.vendor !== undefined || input.model !== undefined || input.effort !== undefined;
    if (input.text === undefined && !touchesAgent) {
      throw fail("invalid", "新的记忆正文、厂商、模型、思考程度至少给一个");
    }
    if (touchesAgent && editor.actor === "pm") throw fail("forbidden", "厂商、模型、思考程度只能由用户在资料页改");
    if (input.text !== undefined) validPersonaText(input.text);
    if (editor.actor === "pm" && input.text !== undefined) {
      const verdict = agentMemoryWriteVerdict(pm.persona ?? "", input.text, localDayFromMs(now()));
      if (!verdict.ok) throw fail("invalid", formatMemoryWriteRejection(verdict.findings, "zh"));
    }
    const current = effectiveAgent(pm);
    const agent = touchesAgent ? nextAgent(current, input, ctx.modelCatalog) : current;
    const reason = input.reason?.trim() || null;
    if (reason !== null) assertHubLimit("memory.reason", reason);
    return editPersonaIn(p, pm, { text: input.text ?? pm.persona ?? "", agent, reason }, editor);
  };

  const editPersona = (pmId: PmId, input: EditPersonaInput, actor: LedgerActor): EditPersonaResult => {
    let editor: PersonaEditor = { actor: "user" };
    if (actor.kind === "session") {
      const session = pmSession(actor.sessionId);
      if (session === null || session.pmId !== pmId) throw fail("forbidden", "只能改自己的记忆");
      editor = { actor: "pm", session };
    }
    const change = write((p) => editPersonaChecked(p, pmId, input, editor));
    return { change, persona: getPersona(pmId) };
  };

  const syncPersonaFile = (pm: PmDbRow): "recorded" | "rewritten" | null => {
    const file = personaFilePath(personasDir!, pm.id);
    let content: string | null;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      content = null;
    }
    if (pm.persona === null) {
      if (content !== null) {
        db.run("UPDATE pms SET persona = ?, persona_file = ?, persona_file_hash = ? WHERE id = ?", content, file, contentHash(content), pm.id);
        if (content !== "") persistPmMemoryIndex(pm.id, content);
        return null;
      }
      db.run("UPDATE pms SET persona = ? WHERE id = ?", "", pm.id);
      persistPersonaFile(pm.id, "");
      persistPmMemoryIndex(pm.id, "");
      return "rewritten";
    }
    if (content === null) {
      persistPersonaFile(pm.id, pm.persona);
      return "rewritten";
    }
    const hash = contentHash(content);
    if (hash === pm.persona_file_hash) {
      if (content === pm.persona) return null;
      persistPersonaFile(pm.id, pm.persona);
      return "rewritten";
    }
    if (content === pm.persona) {
      db.run("UPDATE pms SET persona_file = ?, persona_file_hash = ? WHERE id = ?", file, hash, pm.id);
      return null;
    }
    if (pm.persona_file_hash === null) {
      persistPersonaFile(pm.id, pm.persona);
      persistPmMemoryIndex(pm.id, pm.persona);
      return "rewritten";
    }
    if (utf8Bytes(content) > MAX_PERSONA_BYTES) {
      console.error(`${LOG_PREFIX} 手改的性格设定文件超过 ${MAX_PERSONA_BYTES} 字节，按数据库重写：${file}`);
      persistPersonaFile(pm.id, pm.persona);
      return "rewritten";
    }
    write((p) => editPersonaIn(p, pm, { text: content, agent: effectiveAgent(pm), reason: null }, { actor: "file" }));
    return "recorded";
  };

  const activePmLooks = (except: PmId): SlimeLook[] =>
    db.all<PmDbRow>(`${PM_SELECT} WHERE a.archived_at IS NULL AND p.id <> ? ORDER BY p.id`, except).map((row) => resolvePmLook(toPm(row)));

  const validLook = (look: PmLookSetting): PmLookSetting => {
    if (look.fruit !== null && !isPmFruit(look.fruit)) throw fail("invalid", `没有叫 ${String(look.fruit)} 的造型`);
    if (look.color !== null && !isJellyColorId(look.color)) throw fail("invalid", `没有叫 ${String(look.color)} 的颜色`);
    return look;
  };

  const setPmLook = (pmId: PmId, look: PmLookSetting): Pm => {
    const { fruit, color } = validLook(look);
    return write((p) => {
      requirePm(pmId);
      if (fruit === null && color === null) {
        db.run("DELETE FROM pm_looks WHERE pm_id = ?", pmId);
      } else {
        db.run(
          `INSERT INTO pm_looks (pm_id, fruit, color, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (pm_id) DO UPDATE SET fruit = excluded.fruit, color = excluded.color, updated_at = excluded.updated_at`,
          pmId,
          fruit,
          color,
          now(),
        );
      }
      const pm = toPm(pmRow(pmId)!);
      p.changes.push({ type: "pm.updated", data: { pm } });
      return pm;
    });
  };

  const createPmIn = (p: Pending, input: CreatePmInput): Omit<CreatePmResult, "project"> => {
    if (input.claudeCodeMode && !canRequestClaudeCodeMode(input.vendor)) throw fail("invalid", "Code Mode requires Claude Code");
    const name = validName(input.name, "项目经理");
    if (input.look !== undefined) validLook(input.look);
    validPersonaText(input.persona);
    const agent = validAgent({ vendor: input.vendor ?? defaultPmVendor(ctx.vendorAvailability), model: input.defaultModel, effort: input.effort }, ctx.modelCatalog);
    const dup = db.get<{ id: number; archived_at: number | null }>(
      "SELECT p.id, a.archived_at FROM pms p LEFT JOIN pm_archives a ON a.pm_id = p.id WHERE p.name = ?",
      name,
    );
    if (dup !== undefined) {
      if (dup.archived_at !== null) {
        throw fail("conflict", `已经有一个叫“${name}”的项目经理（已归档），请换个名字或先恢复它`);
      }
      throw fail("conflict", `已经有一个叫“${name}”的项目经理了，换个名字`);
    }
    const t = now();
    const pmId = db.run(
      "INSERT INTO pms (name, vendor, default_model, effort, persona, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      name,
      agent.vendor,
      agent.model,
      agent.effort,
      input.persona,
      t,
    ).lastInsertRowid;
    if (personasDir !== undefined) db.run("UPDATE pms SET persona_file = ? WHERE id = ?", personaFilePath(personasDir, pmId), pmId);
    const look = input.look ?? pickNewPmLook(activePmLooks(pmId), pmId);
    db.run("INSERT INTO pm_looks (pm_id, fruit, color, updated_at) VALUES (?, ?, ?, ?)", pmId, look.fruit, look.color, t);
    const pm = toPm(pmRow(pmId)!);
    const conversationRow = db.get<ConversationDbRow>(
      "INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('pm', ?, ?, ?) RETURNING *",
      pmId,
      name,
      t,
    )!;
    const cwd = join(pmHomeRoot, String(pmId));
    mkdirSync(cwd, { recursive: true });
    p.changes.push({ type: "pm.created", data: { pm } });
    const conversation = toConversation(conversationRow);
    p.changes.push({ type: "conversation.created", data: { conversation } });
    const session = insertSession(p, { conversationId: conversation.id, pmId, cwd, addDirs: [], generation: 1, ...agent });
    if (input.claudeCodeMode) insertSystemMessage(p, conversation.id, { event: "claude.code_mode_requested", sessionId: session.id },
      "Code Mode requested for this session. Check the steps for calls from code.");
    p.after.push(() => {
      persistPersonaFile(pmId, input.persona);
      if (input.persona !== "") persistPmMemoryIndex(pmId, input.persona);
    });
    return { pm, conversation, sessionId: session.id };
  };

  const revertPersonaChange = (changeId: PersonaChangeId): EditPersonaResult => {
    const row = db.get<PersonaChangeDbRow>("SELECT * FROM persona_changes WHERE id = ?", changeId);
    if (row === undefined) throw fail("not_found", `没有编号 ${changeId} 的修改记录`);
    assertPmNotArchived(row.pm_id);
    reconcilePmMemoryIndex(row.pm_id);
    const change = write((p) => {
      const latest = db.get<{ id: number }>("SELECT id FROM persona_changes WHERE pm_id = ? ORDER BY id DESC LIMIT 1", row.pm_id)!;
      if (latest.id !== row.id) throw fail("conflict", "只能撤销最近一次修改");
      return editPersonaIn(
        p,
        pmRow(row.pm_id)!,
        {
          text: row.text_before,
          agent: { vendor: row.vendor_before as AgentVendor, model: row.model_before, effort: row.effort_before },
          reason: null,
        },
        { actor: "user" },
        row.id,
      );
    });
    return { change, persona: getPersona(row.pm_id) };
  };

  const syncPersonaFiles = (): SyncPersonaFilesResult => {
    const result: SyncPersonaFilesResult = { recordedPmIds: [], rewrittenPmIds: [] };
    if (personasDir === undefined) return result;
    for (const pm of db.all<PmDbRow>(`${PM_SELECT} ORDER BY p.id`)) {
      const outcome = syncPersonaFile(pm);
      if (outcome === "recorded") result.recordedPmIds.push(pm.id);
      else if (outcome === "rewritten") result.rewrittenPmIds.push(pm.id);
      if (outcome !== "recorded") {
        const memOutcome = reconcilePmMemoryIndex(pm.id);
        if (memOutcome?.action === "recorded") result.recordedPmIds.push(pm.id);
      }
    }
    return result;
  };

  const archivePm = (pmId: PmId): Pm => {
    const existing = requirePm(pmId);
    if (existing.archived_at !== null && existing.archived_at !== undefined) {
      return toPm(existing);
    }
    return write((p) => {
      const current = requirePm(pmId);
      if (current.archived_at !== null && current.archived_at !== undefined) {
        return toPm(current);
      }
      const t = now();
      db.run("INSERT INTO pm_archives (pm_id, archived_at) VALUES (?, ?)", pmId, t);
      db.run("DELETE FROM memory_audit_state WHERE pm_id = ?", pmId);
      const conv = privateConversation(pmId);
      if (conv !== null) {
        const queued = db.all<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? AND status = 'queued' ORDER BY id", conv.id);
        for (const { id } of queued) {
          messages.transition(p, id, "stopped");
        }
        const session = sessions.currentSession(conv.id);
        if (session !== null) {
          const stopped = messages.stopIn(p, { ...session, conversationId: conv.id }, "session_ended");
          if (!stopped && (queued.length > 0 || session.status === "running")) {
            p.stops.push({ conversationId: conv.id, sessionId: session.id });
          }
        }
        hooks.cancelHandoverIn?.(p, conv.id);
      }
      hooks.endOpenWorkersIn?.(p, pmId);
      const pm = toPm(pmRow(pmId)!);
      p.changes.push({ type: "pm.updated", data: { pm } });
      return pm;
    });
  };

  const unarchivePm = (pmId: PmId): Pm => {
    const existing = requirePm(pmId);
    if (existing.archived_at === null || existing.archived_at === undefined) {
      return toPm(existing);
    }
    return write((p) => {
      const current = requirePm(pmId);
      if (current.archived_at === null || current.archived_at === undefined) {
        return toPm(current);
      }
      db.run("DELETE FROM pm_archives WHERE pm_id = ?", pmId);
      const pm = toPm(pmRow(pmId)!);
      p.changes.push({ type: "pm.updated", data: { pm } });
      return pm;
    });
  };

  const purgeExpiredArchivedPms = (nowMs: number = now()): PmId[] => {
    const cutoff = nowMs - PM_ARCHIVE_RETENTION_MS;
    const expired = db
      .all<{ pm_id: number }>("SELECT pm_id FROM pm_archives WHERE archived_at <= ? ORDER BY pm_id", cutoff)
      .map((r) => r.pm_id);
    if (expired.length === 0) return [];

    return write((p) => {
      const purged: PmId[] = [];
      // SQLite accepts an empty list. NOT IN (NULL) would miss a session-only reference.
      const inList = (ids: number[]) => `(${ids.join(",")})`;

      for (const pmId of expired) {
        const arch = db.get<{ pm_id: number }>("SELECT pm_id FROM pm_archives WHERE pm_id = ? AND archived_at <= ?", pmId, cutoff);
        if (arch === undefined) continue;

        const projectIds = db
          .all<{ id: number }>(
            "SELECT id FROM projects WHERE pm_id = ? OR conversation_id IN (SELECT id FROM conversations WHERE pm_id = ?) ORDER BY id",
            pmId,
            pmId,
          )
          .map((r) => r.id);

        const workerRows = db.all<{ id: number; pm_conversation_id: number; worker_conversation_id: number }>(
          `SELECT id, pm_conversation_id, worker_conversation_id FROM workers WHERE pm_id = ? OR project_id IN ${inList(projectIds)} ORDER BY id`,
          pmId,
        );
        const workerIds = workerRows.map((w) => w.id);

        const convSet = new Set<number>();
        for (const r of db.all<{ id: number }>("SELECT id FROM conversations WHERE pm_id = ?", pmId)) convSet.add(r.id);
        for (const r of db.all<{ conversation_id: number }>("SELECT conversation_id FROM projects WHERE pm_id = ?", pmId)) convSet.add(r.conversation_id);
        for (const w of workerRows) {
          convSet.add(w.pm_conversation_id);
          convSet.add(w.worker_conversation_id);
        }
        const conversationIds = [...convSet];

        const sessionIds = db.all<{ id: number }>(
          `SELECT id FROM agent_sessions WHERE pm_id = ? OR conversation_id IN ${inList(conversationIds)} OR worker_id IN ${inList(workerIds)}`,
          pmId,
        ).map(r => r.id);

        const deletingIds = db.all<{ id: number }>(
          `SELECT id FROM workers WHERE pm_id = ? OR project_id IN ${inList(projectIds)} OR pm_conversation_id IN ${inList(conversationIds)} OR worker_conversation_id IN ${inList(conversationIds)}`,
          pmId).map(r => r.id);
        if (ctx.workerExit && deletingIds.some(ctx.workerExit.blocksCleanup)) continue;
        const deletingWorkers = inList(deletingIds);
        // An execution cascades with its Worker, but a surviving execution still needs its session.
        if (db.get(`SELECT 1 FROM worker_executions e WHERE worker_id IN ${deletingWorkers}
          AND (registered > settled OR EXISTS (SELECT 1 FROM worker_pending_launches l WHERE l.execution_id = e.execution_id))
          UNION ALL SELECT 1 FROM worker_executions WHERE session_id IN ${inList(sessionIds)} AND worker_id NOT IN ${deletingWorkers}
          LIMIT 1`)) continue;
        purged.push(pmId);

        const messageSet = new Set<number>();
        for (const r of db.all<{ id: number }>(
          `SELECT id FROM messages WHERE conversation_id IN ${inList(conversationIds)} OR session_id IN ${inList(sessionIds)} OR worker_id IN ${inList(workerIds)}`,
        )) {
          messageSet.add(r.id);
        }
        const messageIds = [...messageSet];

        const triggerIds = db.all<{ id: number }>("SELECT id FROM triggers WHERE pm_id = ? ORDER BY id", pmId).map((r) => r.id);

        for (const convId of conversationIds) {
          hooks.cancelHandoverIn?.(p, convId);
        }

        if (sessionIds.length > 0) {
          db.run(`DELETE FROM session_steps WHERE session_id IN ${inList(sessionIds)}`);
          db.run(`DELETE FROM session_persona_seen WHERE session_id IN ${inList(sessionIds)}`);
          db.run(`DELETE FROM session_preamble_seen WHERE session_id IN ${inList(sessionIds)}`);
          db.run(`DELETE FROM hub_calls WHERE session_id IN ${inList(sessionIds)}`);
        }
        if (conversationIds.length > 0) db.run(`DELETE FROM loaded_skills WHERE conversation_id IN ${inList(conversationIds)}`);
        if (conversationIds.length > 0 || sessionIds.length > 0) {
          db.run(
            `DELETE FROM handovers WHERE conversation_id IN ${inList(conversationIds)} OR from_session_id IN ${inList(sessionIds)} OR to_session_id IN ${inList(sessionIds)}`,
          );
        }
        db.run(
          `DELETE FROM handoffs WHERE from_pm_id = ? OR to_pm_id = ? OR project_id IN ${inList(projectIds)} OR from_session_id IN ${inList(sessionIds)} OR to_session_id IN ${inList(sessionIds)}`,
          pmId,
          pmId,
        );
        db.run(
          `UPDATE persona_changes SET revert_of = NULL WHERE pm_id = ? OR session_id IN ${inList(sessionIds)} OR revert_of IN (SELECT id FROM persona_changes WHERE pm_id = ? OR session_id IN ${inList(sessionIds)})`,
          pmId,
          pmId,
        );
        db.run(`DELETE FROM persona_changes WHERE pm_id = ? OR session_id IN ${inList(sessionIds)}`, pmId);

        db.run("DELETE FROM triggers WHERE pm_id = ?", pmId);
        for (const triggerId of triggerIds) {
          p.changes.push({ type: "trigger.removed", data: { triggerId } });
        }

        if (sessionIds.length > 0 || workerIds.length > 0 || messageIds.length > 0) {
          db.run(
            `DELETE FROM actions WHERE CASE WHEN json_valid(params) THEN
               json_extract(params, '$.sessionId') IN ${inList(sessionIds)}
               OR json_extract(params, '$.workerId') IN ${inList(workerIds)}
               OR json_extract(params, '$.messageId') IN ${inList(messageIds)}
             ELSE 0 END`,
          );
        }

        db.run(`DELETE FROM workers WHERE id IN ${deletingWorkers}`);
        if (conversationIds.length > 0 || sessionIds.length > 0 || workerIds.length > 0) {
          db.run(
            `DELETE FROM messages WHERE conversation_id IN ${inList(conversationIds)} OR session_id IN ${inList(sessionIds)} OR worker_id IN ${inList(workerIds)}`,
          );
        }
        const roleIds =
          projectIds.length === 0
            ? []
            : db.all<{ id: number }>(`SELECT id FROM worker_roles WHERE project_id IN ${inList(projectIds)}`).map((r) => r.id);
        if (roleIds.length > 0) {
          db.run(`DELETE FROM worker_role_assignments WHERE role_id IN ${inList(roleIds)}`);
          db.run(`DELETE FROM worker_role_changes WHERE role_id IN ${inList(roleIds)}`);
        }
        if (projectIds.length > 0) {
          db.run(`DELETE FROM worker_roles WHERE project_id IN ${inList(projectIds)}`);
          for (const table of ["project_folders", "project_review_status"]) db.run(`DELETE FROM ${table} WHERE project_id IN ${inList(projectIds)}`);
        }
        db.run(`DELETE FROM projects WHERE pm_id = ? OR conversation_id IN ${inList(conversationIds)}`, pmId);
        if (sessionIds.length > 0) {
          db.run(`DELETE FROM agent_sessions WHERE id IN ${inList(sessionIds)}`);
          for (const sid of sessionIds) sessions.forgetSession(sid);
        }
        if (conversationIds.length > 0) {
          db.run(`DELETE FROM conversations WHERE id IN ${inList(conversationIds)}`);
        }
        db.run("DELETE FROM memory_audit_state WHERE pm_id = ?", pmId);
        db.run("DELETE FROM pm_archives WHERE pm_id = ?", pmId);
        db.run("DELETE FROM pms WHERE id = ?", pmId);
        p.changes.push({ type: "pm.removed", data: { pmId } });

        p.after.push(() => {
          memoryStore.removeOwnerDir(pmOwner(pmId));
          for (const roleId of roleIds) {
            memoryStore.removeOwnerDir({ kind: "role", roleId });
          }
          hooks.onPurgeOwners?.(pmId, roleIds);
          if (personasDir !== undefined) {
            rmSync(personaFilePath(personasDir, pmId), { recursive: true, force: true });
          }
          rmSync(join(pmHomeRoot, String(pmId)), { recursive: true, force: true });
          const seenRoots = new Set<string>();
          const allWtRoots: string[] = [];
          for (const r of [files.worktreesDir, ...(files.extraWorktreeRoots?.() ?? [])]) {
            const key = normalizePathForComparison(r);
            if (!seenRoots.has(key)) {
              seenRoots.add(key);
              allWtRoots.push(r);
            }
          }
          for (const projectId of projectIds) {
            for (const wtRoot of allWtRoots) {
              const projWtDir = join(wtRoot, String(projectId));
              try {
                if (lstatSync(projWtDir).isSymbolicLink()) {
                  unlinkDirectoryLinkSync(projWtDir);
                  continue;
                }
              } catch {
              }
              rmSync(projWtDir, { recursive: true, force: true });
            }
          }
          if (files.launchDir !== undefined) {
            for (const sid of sessionIds) {
              removeSessionLaunchDir(files.launchDir, sid);
            }
          }
          if (files.setupLogsDir !== undefined) {
            for (const wid of workerIds) {
              rmSync(join(files.setupLogsDir, `worker-${wid}.log`), { recursive: true, force: true });
            }
          }
        });
      }
      return purged;
    });
  };

  const memoryFiles = createPersonaMemoryFileAccessors({
    db,
    memoryStore,
    ...(sharedMemoryEnv !== undefined ? { memoryEnv: sharedMemoryEnv } : {}),
    requirePm,
    assertPmNotArchived,
    ...(hooks.assertRoleMemoryAccess !== undefined ? { assertRoleMemoryAccess: hooks.assertRoleMemoryAccess } : {}),
    ...(hooks.onMemoryChanged !== undefined ? { onMemoryChanged: hooks.onMemoryChanged } : {}),
  });

  return {
    pmRow,
    requirePm,
    isPmArchived,
    assertPmNotArchived,
    assertConversationNotArchived,
    pmSession,
    privateConversation,
    validName,
    getPersona,
    reconcilePmMemoryIndex,
    memoryApi: memoryFiles,
    ...memoryFiles,
    personaRevision,
    personaUpdate,
    editPersonaChecked,
    editPersona,
    createPmIn,
    setPmLook,
    revertPersonaChange,
    syncPersonaFiles,
    archivePm,
    unarchivePm,
    purgeExpiredArchivedPms,
  };
}
