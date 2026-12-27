import type { SessionId } from "../../shared/domain.ts";
import { requestedCodeMode } from "./claude-code-mode.ts";
import type { LaunchContext } from "../../shared/ledger.ts";
import type { AgentVendor } from "../../shared/vendors.ts";
import { getAgentSession } from "../store/index.ts";
import type { Db } from "../store/index.ts";
import { fail } from "./context.ts";
import type { LedgerPersona } from "./persona.ts";
import type { LedgerProjects } from "./projects.ts";
import type { LedgerWorkerRoles } from "./worker-roles.ts";
import type { LedgerWorkers } from "./workers.ts";

export function createLedgerLaunchContext(
  db: Db,
  persona: LedgerPersona,
  projects: LedgerProjects,
  workers: LedgerWorkers,
  workerRoles?: Pick<LedgerWorkerRoles, "catalogForProject">,
) {
  const { pmRow, pmSession, personaRevision, reconcilePmMemoryIndex } = persona;
  const { activeProjectOf, projectCard } = projects;

  const getLaunchContext = (sessionId: SessionId): LaunchContext => {
    const row = getAgentSession(db, sessionId);
    const worker = row === null ? null : workers.launchContextFor(row);
    if (worker !== null) return worker;
    const session = pmSession(sessionId);
    if (session === null || session.conversationId === null) throw fail("not_found", `会话 ${sessionId} 不存在，或不是项目经理、Worker 的会话`);
    reconcilePmMemoryIndex(session.pmId);
    const pm = pmRow(session.pmId)!;
    const project = activeProjectOf(pm.id);
    const roles = project !== null && workerRoles !== undefined ? workerRoles.catalogForProject(project.id) : [];
    return {
      sessionId,
      ...(requestedCodeMode(db, session) ? { claudeCodeMode: true } : {}),
      role: session.role,
      conversationId: session.conversationId,
      pm: {
        id: pm.id,
        name: pm.name,
        vendor: pm.vendor as AgentVendor,
        persona: pm.persona ?? "",
        personaRevision: personaRevision(pm.id),
      },
      project: project === null ? null : projectCard(project),
      ...(roles.length === 0 ? {} : { roles }),
      worker: null,
    };
  };

  return { getLaunchContext };
}
