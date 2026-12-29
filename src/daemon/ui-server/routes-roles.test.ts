import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { API_PATHS, type MemoryOwner } from "../../shared/index.ts";
import { pmEnvFilePath, roleEnvFilePath } from "../../shared/paths.ts";
import { createLedger, type SqliteLedger } from "../ledger/index.ts";
import type { Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createUiServer } from "./server.ts";

describe("HTTP /api/projects/:id/roles and /api/memory/:ownerKey/env routes", () => {
  let root: string;
  let dataHome: string;
  let folder: string;
  let db: Db;
  let ledger: SqliteLedger;
  let app: ReturnType<typeof createUiServer>;
  let cookie: string;
  const host = "127.0.0.1:4319";
  const origin = `http://${host}`;
  const token = "role-routes-test-token-456";

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "ah-role-routes-"));
    dataHome = join(root, "home");
    folder = join(root, "repo");
    mkdirSync(folder, { recursive: true });
    db = openTestDb();
    ledger = createLedger(db, {
      dataHome,
      pmHomeRoot: join(dataHome, "pms"),
      personasDir: join(dataHome, "personas"),
      pmMemoryDir: join(dataHome, "state", "pm-memory"),
      roleMemoryDir: join(dataHome, "state", "role-memory"),
      pmEnvDir: join(dataHome, "state", "pm-env"),
      roleEnvDir: join(dataHome, "state", "role-env"),
      now: () => 1_770_000_000_000,
    });
    app = createUiServer({
      ledger,
      staticDir: root,
      uploadsDir: join(dataHome, "uploads"),
      sentFilesDir: join(dataHome, "sent-files"),
      token,
      port: 4319,
    });
    await app.ready();
    const login = await app.inject({ method: "GET", url: `/auth?token=${token}`, headers: { host } });
    cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  });

  afterEach(async () => {
    await app.close();
    ledger.close?.();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const headers = () => ({ host, origin, cookie });

  it("keeps unversioned role responses readable by older desktop and mobile clients", async () => {
    const { project } = ledger.createPm({ name: "Role PM", persona: "", folder });
    const url = `/api/projects/${project!.id}/roles`;
    const created = await app.inject({ method: "POST", url, headers: headers(), payload: { name: "editor", summary: "Edit" } });
    const role = created.json().role;
    const item = `${url}/${role.id}`;
    const list = await app.inject({ method: "GET", url: `${url}?includeArchived=1`, headers: headers() });
    expect(list.json().roles[0].scorecard.uses14d).toBe(0);
    const detail = await app.inject({ method: "GET", url: item, headers: headers() });
    const edit = await app.inject({ method: "PUT", url: item, headers: headers(), payload: { summary: "Edit notes" } });
    await app.inject({ method: "DELETE", url: item, headers: headers() });
    const restore = await app.inject({ method: "POST", url: `${item}/restore`, headers: headers() });
    for (const result of [role, detail.json(), edit.json().role, restore.json()]) {
      const empty = { total: 0 };
      expect(result).toMatchObject({
        bareBaseline: { uses14d: 0 },
        scorecard: {
          uses7d: "—", uses14d: "—", settled14d: 0, lastUsedAt: null, byRevision: [], revisionComparison: null,
          deliveredReviewFail: empty, asReviewerFail: empty, rework: empty, timeout: empty, problem: empty,
        },
      });
    }
    expect(restore.json().scorecard.revisionCount).toBe(1);
  });

  it("handles role CRUD, duplicate-name 409, archive/restore, role memory files, and PM system notices", async () => {
    const { pm, project, conversation } = ledger.createPm({
      name: "Role Routes PM",
      persona: "- [rule] Keep notes.",
      folder,
    });
    const projectId = project!.id;

    const empty = await app.inject({ method: "GET", url: API_PATHS.projectRoles(projectId), headers: headers() });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ roles: [] });

    const badName = await app.inject({
      method: "POST",
      url: API_PATHS.projectRoles(projectId),
      headers: headers(),
      payload: { name: "bad(name)", summary: "Checks diffs" },
    });
    expect(badName.statusCode).toBe(400);
    expect(badName.json().error).toMatch(/parentheses/i);

    const created = await app.inject({
      method: "POST",
      url: API_PATHS.projectRoles(projectId),
      headers: headers(),
      payload: {
        name: "reviewer",
        summary: "Reviews PRs for standards",
        text: "- [rule] Check every diff line.\n",
      },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json();
    expect(createdBody.role).not.toHaveProperty("scorecard");
    expect(createdBody.created).toBe(true);
    expect(createdBody.changed).toBe(true);
    const roleId = createdBody.role.id as number;
    expect(createdBody.role).toMatchObject({
      id: roleId,
      projectId,
      name: "reviewer",
      summary: "Reviews PRs for standards",
      revision: 1,
      memory: "- [rule] Check every diff line.\n",
    });

    const dup = await app.inject({
      method: "POST",
      url: API_PATHS.projectRoles(projectId),
      headers: headers(),
      payload: { name: "reviewer", summary: "Another summary" },
    });
    expect(dup.statusCode).toBe(409);

    const putFile = await app.inject({
      method: "PUT",
      url: API_PATHS.memoryFile({ kind: "role", roleId }, "checks/checklist.md"),
      headers: headers(),
      payload: { content: "# Checklist\n- Verify tests.\n", createOnly: true },
    });
    expect(putFile.statusCode).toBe(200);

    const updated = await app.inject({
      method: "PUT",
      url: API_PATHS.projectRole(projectId, roleId),
      headers: headers(),
      payload: {
        summary: "Reviews PRs and checklists",
        text: "- [rule] Check every diff line.\n- [index] checks/checklist.md - PR checklist\n",
      },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().changed).toBe(true);
    expect(updated.json().role.revision).toBe(2);
    expect(updated.json().role.fileCount).toBe(1);

    const personaBefore = await app.inject({ method: "GET", url: API_PATHS.persona(pm.id), headers: headers() });
    expect(personaBefore.statusCode).toBe(200);
    expect(personaBefore.json().workerRoleCount).toBe(1);

    const archived = await app.inject({
      method: "DELETE",
      url: API_PATHS.projectRole(projectId, roleId),
      headers: headers(),
    });
    expect(archived.statusCode).toBe(200);
    expect(archived.json()).toEqual({ roleId, name: "reviewer", alreadyArchived: false });

    const activeOnly = await app.inject({ method: "GET", url: API_PATHS.projectRoles(projectId), headers: headers() });
    expect(activeOnly.json().roles).toEqual([]);

    const withArchived = await app.inject({
      method: "GET",
      url: API_PATHS.projectRoles(projectId, true),
      headers: headers(),
    });
    expect(withArchived.json().roles).toHaveLength(1);
    expect(withArchived.json().roles[0]).not.toHaveProperty("scorecard");
    expect(withArchived.json().roles[0].archivedAt).not.toBeNull();

    const restored = await app.inject({
      method: "POST",
      url: API_PATHS.projectRoleRestore(projectId, roleId),
      headers: headers(),
    });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().archivedAt).toBeNull();
    expect(restored.json()).not.toHaveProperty("bareBaseline");

    const pmMessages = ledger.messagesAfter(conversation.id, 0, 50);
    const roleNotices = pmMessages.filter((m) => m.meta?.event === "worker_role.changed");
    expect(roleNotices.map((m) => m.meta?.action)).toEqual(["created", "updated", "archived", "restored"]);
  });

  it("isolates private .env per MemoryOwner, enforces 0600/no-store/reserved keys, and blocks archived writes", async () => {
    const { pm, project } = ledger.createPm({
      name: "Env Routes PM",
      persona: "- [rule] Keep secrets safe.",
      folder,
    });
    const projectId = project!.id;
    const { role } = ledger.setWorkerRole({ kind: "user" }, projectId, "deployer", {
      summary: "Runs staging deploys",
      text: "- [rule] Dry-run first.\n",
    });

    const pmOwner: MemoryOwner = { kind: "pm", pmId: pm.id };
    const roleOwner: MemoryOwner = { kind: "role", roleId: role.id };

    const putPm = await app.inject({
      method: "PUT",
      url: API_PATHS.memoryEnv(pmOwner),
      headers: headers(),
      payload: { entries: [{ key: "PM_TOKEN", value: "pm-secret-123456" }] },
    });
    expect(putPm.statusCode).toBe(200);
    expect(putPm.headers["cache-control"]).toBe("no-store");
    expect(putPm.json()).toEqual({ entries: [{ key: "PM_TOKEN", value: "pm-secret-123456" }] });

    const putRole = await app.inject({
      method: "PUT",
      url: API_PATHS.memoryEnv(roleOwner),
      headers: headers(),
      payload: { entries: [{ key: "DEPLOY_KEY", value: "role-secret-789012" }] },
    });
    expect(putRole.statusCode).toBe(200);
    expect(putRole.headers["cache-control"]).toBe("no-store");

    const pmEnv = await app.inject({ method: "GET", url: API_PATHS.memoryEnv(pmOwner), headers: headers() });
    expect(pmEnv.statusCode).toBe(200);
    expect(pmEnv.headers["cache-control"]).toBe("no-store");
    expect(pmEnv.json()).toEqual({ entries: [{ key: "PM_TOKEN", value: "pm-secret-123456" }] });

    const roleEnv = await app.inject({ method: "GET", url: API_PATHS.memoryEnv(roleOwner), headers: headers() });
    expect(roleEnv.statusCode).toBe(200);
    expect(roleEnv.json()).toEqual({ entries: [{ key: "DEPLOY_KEY", value: "role-secret-789012" }] });

    if (process.platform !== "win32") {
      expect(statSync(pmEnvFilePath(join(dataHome, "state", "pm-env"), pm.id)).mode & 0o777).toBe(0o600);
      expect(statSync(roleEnvFilePath(join(dataHome, "state", "role-env"), role.id)).mode & 0o777).toBe(0o600);
    }

    const persona = await app.inject({ method: "GET", url: API_PATHS.persona(pm.id), headers: headers() });
    expect(persona.statusCode).toBe(200);
    expect(persona.json().envKeyCount).toBe(1);
    expect(JSON.stringify(persona.json())).not.toContain("pm-secret-123456");

    const roleDetail = await app.inject({
      method: "GET",
      url: API_PATHS.projectRole(projectId, role.id),
      headers: headers(),
    });
    expect(roleDetail.statusCode).toBe(200);
    expect(roleDetail.json().envKeys).toEqual(["DEPLOY_KEY"]);
    expect(JSON.stringify(roleDetail.json())).not.toContain("role-secret-789012");

    const reserved = await app.inject({
      method: "PUT",
      url: API_PATHS.memoryEnv(pmOwner),
      headers: headers(),
      payload: { entries: [{ key: "HUB_TOKEN", value: "override" }] },
    });
    expect(reserved.statusCode).toBe(400);
    expect(reserved.json().error).toMatch(/reserved/i);

    const cleared = await app.inject({
      method: "PUT",
      url: API_PATHS.memoryEnv(pmOwner),
      headers: headers(),
      payload: { entries: [] },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ entries: [] });
    expect(existsSync(pmEnvFilePath(join(dataHome, "state", "pm-env"), pm.id))).toBe(false);

    ledger.archiveWorkerRoleById({ kind: "user" }, projectId, role.id);
    const archivedRoleWrite = await app.inject({
      method: "PUT",
      url: API_PATHS.memoryEnv(roleOwner),
      headers: headers(),
      payload: { entries: [{ key: "X", value: "1" }] },
    });
    expect(archivedRoleWrite.statusCode).toBe(409);

    const unknownOwner = await app.inject({
      method: "GET",
      url: API_PATHS.memoryEnv({ kind: "role", roleId: 9999 }),
      headers: headers(),
    });
    expect(unknownOwner.statusCode).toBe(404);
  });
});
