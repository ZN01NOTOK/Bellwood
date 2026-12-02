import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findMiddleDotsInMarkdown,
  findMiddleDotsInSource,
  findMiddleDotsInSvg,
  formatMiddleDotViolations,
  scanRepoForMiddleDots,
  validateSvgWellFormedness,
} from "../scripts/middle-dot-guard.ts";
import { ALWAYS_RUN_TESTS } from "../scripts/test-related.ts";
import { SANDBOX_APPROVAL } from "../test/sandbox-approval-fixture.ts";
import { renderChatPolicyCard, renderRouterItem } from "./daemon/feishu/cards.ts";
import { feishuAppPreset } from "./daemon/feishu/scopes.ts";
import { TAKEOVER_TAG } from "./daemon/ledger/takeover.ts";
import { buildStepFirstMessage } from "./daemon/ledger/task-graph-handoff.ts";
import { formatStepAgentConfig } from "./daemon/ledger/task-graphs/step-agent-label.ts";
import { formatGraphText } from "./daemon/ledger/task-graphs/text.ts";
import { formatBackgroundTasksSummary } from "./daemon/ledger/worker-state.ts";
import { projectContext, systemPromptOf, workerContext } from "./daemon/test-helpers.ts";
import { parseQuotaResetAt } from "./daemon/quota/observed-quota.ts";
import type { DeviceId } from "./shared/api.ts";
import { formatAppApprovalCardText } from "./shared/app-approval.ts";
import type { ConversationId, PmId, ProjectId, TaskGraph, TaskNode } from "./shared/domain.ts";
import { feishuDeliveryPrefixes, type FeishuOpenId } from "./shared/feishu.ts";
import { PM_AGENDA_GRAPHS_MAX, PM_AGENDA_STEP_LINES_MAX } from "./shared/limits.ts";
import { formatAskDetail, formatPendingAskList, pendingAsksNote } from "./shared/pending-asks.ts";
import {
  agendaRefSince,
  diffAgendaLines,
  formatPmAgenda,
  nextAgendaFooter,
  overdueAgendaNoticeText,
  readyAgendaRef,
  type AgendaCursor,
  type PmAgenda,
} from "./shared/pm-agenda.ts";
import { pmWatchListText, type PmWatchRecord } from "./shared/pm-watch.ts";
import { reminderPayload, type ReminderState } from "./shared/reminders.ts";
import type { RouterItem } from "./shared/router.ts";
import { formatSandboxApprovalCardText } from "./shared/sandbox-approval.ts";
import { userBlockerKindOfFailure } from "./shared/user-blockers.ts";
import { bundledModelCatalog, modelShortLabel, vendorFailureOf } from "./shared/vendors.ts";
import { unwrapWorkerReportText, workerReportHeader } from "./shared/worker.ts";
import { VENDOR_LIST } from "./vendors/registry.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const MIDDLE_DOT = "\u00b7";
const README_SVG_DIR = join(REPO_ROOT, "docs/screenshots/readme");

function makeNode(overrides: Partial<TaskNode> & { key: string; title: string }): TaskNode {
  return {
    status: "pending",
    waitingFor: null,
    skipped: false,
    sortOrder: 0,
    activeWorkerId: null,
    workerIds: [],
    artifact: null,
    gateQuestion: null,
    gateOptions: [],
    gateSummaryMd: null,
    gateRecommended: null,
    gateAskMessageId: null,
    decision: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function makeAgenda(overrides: Partial<PmAgenda> = {}): PmAgenda {
  return {
    pmId: 1 as PmId,
    at: 1_700_000_000_000,
    graphs: [
      {
        graphId: 141,
        title: "取消残留",
        stepCount: 2,
        doneCount: 2,
        pendingCount: 0,
        readyToFinish: true,
        steps: [],
        watchId: null,
        needsPm: true,
        oldestNeedsPmSince: 1_699_999_000_000,
      },
      {
        graphId: 146,
        title: "补测试",
        stepCount: 3,
        doneCount: 1,
        pendingCount: 0,
        readyToFinish: false,
        steps: [
          { key: "impl", title: "实现", state: { kind: "waiting_pm", reason: "汇报有问题" }, since: 1_699_999_500_000 },
          { key: "review", title: "审查", state: { kind: "running", workerId: 9, slot: "real-env" }, since: 1_699_999_600_000 },
        ],
        watchId: null,
        needsPm: true,
        oldestNeedsPmSince: 1_699_999_500_000,
      },
    ],
    omittedGraphs: 0,
    outside: [
      { kind: "watch", watchId: 3, body: "等待检查通过", status: "watching", since: 1_699_999_200_000, graphId: 141, workerId: null },
    ],
    userCards: 1,
    ...overrides,
  };
}

describe("new behavior: remove U+00B7 separators and enforce repository hygiene guard (expected to fail before implementation)", () => {
  it("A1: consecutive PM turns (snapshot, unchanged, delta, overdue) and PM prompts emit zero U+00B7", () => {
    const agenda = makeAgenda();
    const t1 = 1_700_000_000_000;
    const snap = nextAgendaFooter(null, agenda, { now: t1, compactedSinceCursor: false });
    expect(snap.kind).toBe("snapshot");
    if (snap.kind !== "snapshot") throw new Error("expected snapshot");
    expect(snap.text).not.toContain(MIDDLE_DOT);

    const cursor: AgendaCursor = { version: snap.version, lines: snap.lines, deltasSinceSnapshot: 0, deliveredAt: t1 };
    const unchanged = nextAgendaFooter(cursor, agenda, { now: t1 + 60_000, compactedSinceCursor: false });
    expect(unchanged.kind).toBe("unchanged");
    if (unchanged.kind !== "unchanged") throw new Error("expected unchanged");
    expect(unchanged.text).not.toContain(MIDDLE_DOT);

    const updated = makeAgenda({ userCards: 2 });
    const delta = nextAgendaFooter(cursor, updated, { now: t1 + 120_000, compactedSinceCursor: false });
    expect(delta.kind).toBe("delta");
    if (delta.kind !== "delta") throw new Error("expected delta");
    expect(delta.text).not.toContain(MIDDLE_DOT);

    const overdue = overdueAgendaNoticeText(agenda, [readyAgendaRef(141, 1_699_999_000_000)], t1 + 1_800_000);
    expect(overdue).not.toContain(MIDDLE_DOT);
    expect(systemPromptOf(projectContext(), "/nonexistent")).not.toContain(MIDDLE_DOT);
  });

  it("A2: restart/upgrade keeps legacy Worker report headers and legacy agenda cursors readable while emitting zero U+00B7", () => {
    const newHeader = workerReportHeader(7, "修 X");
    expect(newHeader).not.toContain(MIDDLE_DOT);
    expect(newHeader).toBe("【Worker #7（修 X）的汇报】");
    expect(unwrapWorkerReportText({ id: 7, title: "修 X" }, `${newHeader}\n\n已完成修复`)).toBe("已完成修复");

    const legacyHeader = `【Worker #7 ${MIDDLE_DOT} 修 X 的汇报】`;
    expect(unwrapWorkerReportText({ id: 7, title: "修 X" }, `${legacyHeader}\n\n历史汇报正文`)).toBe("历史汇报正文");

    const agenda = makeAgenda();
    const legacyCursor: AgendaCursor = {
      version: 3,
      lines: [{ ref: readyAgendaRef(141, 1_699_999_000_000), needsPm: true, text: `图 #141「取消残留」2 个步骤 ${MIDDLE_DOT} 全部做完，等你验收交付` }],
      deltasSinceSnapshot: 0,
      deliveredAt: 1_699_999_900_000,
    };
    const next = nextAgendaFooter(legacyCursor, agenda, { now: 1_700_000_000_000, compactedSinceCursor: false });
    expect(next.kind === "delta" || next.kind === "snapshot").toBe(true);
    if (next.kind === "none") throw new Error("expected non-empty footer");
    expect(next.text).not.toContain(MIDDLE_DOT);
  });

  it("A3: Task Graph handoff, takeover, step-agent config, and graph show output emit zero U+00B7", () => {
    expect(TAKEOVER_TAG).not.toContain(MIDDLE_DOT);

    const startMsg = buildStepFirstMessage({
      graph: { id: 12, title: "清理分隔符" },
      step: { key: "plan", title: "盘点并出方案", index: 1, total: 3, decision: null, gateQuestion: null },
      directUpstreams: [],
      inheritedFromWorkerId: null,
      sessionId: 1,
      launchDir: "/tmp/launch",
    });
    expect(startMsg).not.toContain(MIDDLE_DOT);

    const handoffMsg = buildStepFirstMessage({
      graph: { id: 12, title: "清理分隔符" },
      step: { key: "impl", title: "实现", index: 2, total: 3, decision: null, gateQuestion: null },
      directUpstreams: [
        {
          kind: "active",
          source: {
            key: "plan",
            title: "方案",
            workerId: 5,
            summary: "ok",
            commit: null,
            pr: null,
            tests: null,
            branch: null,
            handoff: "按方案实现",
            pmNote: null,
            fullReportMarkdown: "",
            decision: null,
            gateQuestion: null,
          },
        },
        { kind: "skipped", key: "opt", title: "可选", skipReason: "无需", decision: null, gateQuestion: null, tracedSources: [] },
      ],
      inheritedFromWorkerId: 5,
      sessionId: 2,
      launchDir: "/tmp/launch",
    });
    expect(handoffMsg).not.toContain(MIDDLE_DOT);

    const agentLabel = formatStepAgentConfig(
      { vendor: "claude", model: null, effort: null, readonly: true, capabilities: { mode: "none" }, noOuterSandbox: false, maxTimeMs: 600_000 },
      { pmVendor: "claude", modelCatalog: (v) => bundledModelCatalog(v), modelShortLabel: (v, m) => modelShortLabel(v, m) },
    );
    expect(agentLabel).not.toBeNull();
    expect(agentLabel!).not.toContain(MIDDLE_DOT);

    const graph: TaskGraph = {
      id: 12,
      conversationId: 1 as ConversationId,
      pmId: 1 as PmId,
      projectId: 1 as ProjectId,
      originMsgId: null,
      title: "清理分隔符",
      goal: "全部清理",
      status: "active",
      nodes: [
        makeNode({
          key: "impl",
          title: "实现",
          status: "done",
          workerIds: [5],
          artifact: { branch: "hub/5-fix", commit: "abc1234", prUrl: "https://example.test/pr/1", reviewVerdict: "PASS", verifiedCommit: "abc1234", summary: "完成" },
        }),
        makeNode({
          key: "verify",
          title: "实测",
          status: "pending",
          slot: "real-env",
          slotQueue: { position: 1, holder: { graphId: 9, nodeKey: "verify", workerId: 4 } },
        }),
      ],
      edges: [{ fromKey: "impl", toKey: "verify" }],
      createdAt: 1,
      updatedAt: 2,
      completedAt: null,
      readySince: null,
    };
    const graphText = formatGraphText(graph, true, {
      pmVendor: "claude",
      modelCatalog: (v) => bundledModelCatalog(v),
      modelShortLabel: (v, m) => modelShortLabel(v, m),
    });
    expect(graphText).not.toContain(MIDDLE_DOT);
  });

  it("A4: docs/ui-standard.md documents the repo-wide U+00B7 ban, removes legacy middle-dot examples, and points to the automated guard", () => {
    const uiStd = readFileSync(join(REPO_ROOT, "docs/ui-standard.md"), "utf8");
    expect(uiStd).not.toContain(`2/2 steps ${MIDDLE_DOT} awaiting delivery`);
    expect(uiStd).not.toContain(`Queued for <slot> ${MIDDLE_DOT} behind`);
    expect(uiStd).toMatch(/code-hygiene\.test\.ts/);
    expect(uiStd).toMatch(/middle-dot-guard\.ts/);
    expect(uiStd).toMatch(/SVG|diagram/i);
  });

  it("includes source SVGs and the UI standard in the default middle-dot scan", () => {
    const root = mkdtempSync(join(tmpdir(), "middle-dot-guard-"));
    try {
      for (const dir of ["src", "apps", "docs/screenshots"]) mkdirSync(join(root, dir), { recursive: true });
      for (const doc of ["README.md", "README.zh-CN.md"]) writeFileSync(join(root, doc), "");
      writeFileSync(join(root, "src/label.svg"), `<svg><text>A ${MIDDLE_DOT} B</text></svg>`);
      writeFileSync(join(root, "docs/ui-standard.md"), `A ${MIDDLE_DOT} B`);
      expect(scanRepoForMiddleDots({ repoRoot: root }).map(({ file, surface }) => [file, surface])).toEqual([
        ["docs/ui-standard.md", "doc"],
        ["src/label.svg", "svg"],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("A5: all 12 README architecture/workflow SVGs are well-formed XML with zero U+00B7 and living READMEs have zero U+00B7", () => {
    const svgs = readdirSync(README_SVG_DIR)
      .filter((name) => name.endsWith(".svg"))
      .sort();
    expect(svgs.length).toBe(12);
    for (const file of svgs) {
      const rel = `docs/screenshots/readme/${file}`;
      const text = readFileSync(join(README_SVG_DIR, file), "utf8");
      expect(validateSvgWellFormedness(rel, text)).toEqual([]);
      expect(findMiddleDotsInSvg(rel, text)).toEqual([]);
    }

    for (const doc of ["README.md", "README.zh-CN.md"] as const) {
      const text = readFileSync(join(REPO_ROOT, doc), "utf8");
      expect(findMiddleDotsInMarkdown(doc, text)).toEqual([]);
    }
  });

  it("A6: one-month volume PmAgenda and full-repository scan produce zero U+00B7 violations", () => {
    const graphs = Array.from({ length: PM_AGENDA_GRAPHS_MAX + 5 }, (_, i) => ({
      graphId: i + 1,
      title: `任务图 ${i + 1}`,
      stepCount: PM_AGENDA_STEP_LINES_MAX + 3,
      doneCount: 1,
      pendingCount: 2,
      readyToFinish: false,
      steps: Array.from({ length: PM_AGENDA_STEP_LINES_MAX + 2 }, (_, s) => ({
        key: `s${s}`,
        title: `步骤 ${s}`,
        state: { kind: "running" as const, workerId: i * 10 + s + 1, slot: null },
        since: 1_700_000_000_000 + s * 1000,
      })),
      watchId: null,
      needsPm: false,
      oldestNeedsPmSince: null,
    }));
    const agendaText = formatPmAgenda({ pmId: 1 as PmId, at: 1_700_000_000_000, graphs, omittedGraphs: 20, outside: [], userCards: 4 }, 1_700_000_000_000);
    expect(agendaText).not.toContain(MIDDLE_DOT);
    expect(agendaText).toContain("另有 25 张图");

    const violations = scanRepoForMiddleDots({ repoRoot: REPO_ROOT });
    expect(formatMiddleDotViolations(violations)).toEqual([]);
  });

  it("A7: Feishu cards, presets, shared approvals, pending asks, watches, push titles, and background task summaries emit zero U+00B7", () => {
    const now = 1_700_000_000_000;
    const asks = [{ source: { kind: "ask" as const, itemId: 1 }, messageId: 10, question: "发版吗？", askedAt: now - 120_000 }];
    expect(formatPendingAskList(asks, now)).not.toContain(MIDDLE_DOT);
    expect(pendingAsksNote(asks, now)).not.toContain(MIDDLE_DOT);
    expect(
      formatAskDetail(
        { ...asks[0]!, text: "是否发版", options: ["发版", "暂缓"], recommended: "发版", deliverables: [], status: { state: "waiting" } },
        now,
      ),
    ).not.toContain(MIDDLE_DOT);

    const watch: PmWatchRecord = {
      id: 2,
      pmId: 1 as PmId,
      conversationId: 1 as ConversationId,
      graphId: 12,
      workerId: null,
      body: "等 CI 绿",
      condition: { kind: "poll", command: "true", everyMs: 60_000 },
      status: "watching",
      runs: 1,
      exitCode: null,
      outputTail: null,
      createdAt: now - 60_000,
      deadlineAt: now + 600_000,
      nextRunAt: now + 60_000,
      settledAt: null,
      closedAt: null,
    };
    expect(pmWatchListText([watch], now)).not.toContain(MIDDLE_DOT);

    expect(
      feishuDeliveryPrefixes({
        kind: "feishu",
        mode: "shared",
        role: "guest",
        openId: "ou_guest" as FeishuOpenId,
        name: "李四",
        guestTier: "chat_only",
        context: [],
      }).join("\n"),
    ).not.toContain(MIDDLE_DOT);
    expect(feishuAppPreset("东京").name).not.toContain(MIDDLE_DOT);

    const catalogs = VENDOR_LIST.map((spec) => bundledModelCatalog(spec.id));
    const policyCard = renderChatPolicyCard({
      pmId: 1 as PmId,
      agent: { vendor: "claude", model: null, effort: null, switchingToVendor: null },
      catalogs,
      triggerMode: "auto",
      guestTier: "observer",
      mentionOnlyForced: false,
    });
    expect(JSON.stringify(policyCard)).not.toContain(MIDDLE_DOT);

    const routerItem: RouterItem = {
      id: 1,
      kind: "report",
      pmId: 1 as PmId,
      projectId: null,
      conversationId: 1 as ConversationId,
      summary: "阶段总结完成",
      links: [],
      deliverables: [],
      status: "unread",
      createdAt: now,
      updatedAt: now,
    };
    const routerCard = renderRouterItem(routerItem, null, { kind: "pending" }, null, [], { pmName: "小林" });
    expect(JSON.stringify(routerCard)).not.toContain(MIDDLE_DOT);

    const appInput = { workerId: 5, workerTitle: "检查面板", appId: "com.apple.calculator", appName: "Calculator", riskLevel: "low" as const, warning: null };
    expect(formatAppApprovalCardText(appInput, "en")).not.toContain(MIDDLE_DOT);
    expect(formatAppApprovalCardText(appInput, "zh")).not.toContain(MIDDLE_DOT);

    expect(formatSandboxApprovalCardText(SANDBOX_APPROVAL, "en")).not.toContain(MIDDLE_DOT);
    expect(formatSandboxApprovalCardText(SANDBOX_APPROVAL, "zh")).not.toContain(MIDDLE_DOT);

    const reminderState: ReminderState = {
      seq: 1,
      conversations: {
        1: {
          conversation: { id: 1 as ConversationId, kind: "pm", pmId: 1 as PmId, projectId: null, title: "小林", createdAt: 1 },
          messages: [],
        },
      },
      pms: [{ id: 1 as PmId, name: "小林" } as ReminderState["pms"][number]],
      pending: [],
      sessions: [],
    };
    const payload = reminderPayload(reminderState, { kind: "waiting", conversationId: 1 as ConversationId }, { id: "dev-1" as DeviceId, name: "东京", self: true });
    expect(payload?.title).toBe("小林（东京）：等你");

    expect(formatBackgroundTasksSummary([{ id: "bg-1", label: "vitest", startedAt: now - 70_000 }], now).join("\n")).not.toContain(MIDDLE_DOT);
  });

  it("A8: all eight registered vendors produce zero U+00B7 in prompts and vendor source modules", () => {
    for (const spec of VENDOR_LIST) {
      const pm = projectContext();
      expect(systemPromptOf({ ...pm, pm: { ...pm.pm, vendor: spec.id } }, "/nonexistent")).not.toContain(MIDDLE_DOT);
      expect(systemPromptOf({ ...workerContext(), vendor: spec.id }, "/nonexistent")).not.toContain(MIDDLE_DOT);
    }
    const vendorViolations = scanRepoForMiddleDots({
      repoRoot: REPO_ROOT,
      sourceRoots: ["src/vendors"],
      svgDirs: [],
      docFiles: [],
    });
    expect(vendorViolations).toEqual([]);
  });

  it("A9: formatMiddleDotViolations formats actionable lines with file, line, surface, reason, token, and fix", () => {
    const formatted = formatMiddleDotViolations([
      {
        file: "src/web/work-status.ts",
        line: 75,
        surface: "source",
        token: MIDDLE_DOT,
        reason: "middle-dot separator in production code",
        fix: "separate items with spacing or plain punctuation instead of U+00B7",
      },
    ]);
    expect(formatted).toEqual([
      `src/web/work-status.ts:75: [source] middle-dot separator in production code (${MIDDLE_DOT}); separate items with spacing or plain punctuation instead of U+00B7`,
    ]);
  });

  it("A10: cross-platform path normalization converts Windows separators to POSIX in violation output", () => {
    const hits = findMiddleDotsInSource("src\\web\\Example.tsx", `export const A = () => <span>Left ${MIDDLE_DOT} Right</span>;\n`);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.file).toBe("src/web/Example.tsx");
    expect(hits[0]!.line).toBe(1);
  });

  it("A11: negative controls catch literal U+00B7, Unicode escapes, and HTML entities across TS/TSX literals, templates, JSXText, comments, and Markdown", () => {
    const tsBad = [
      `export const a = "A ${MIDDLE_DOT} B";`,
      "export const b = `X \\u00b7 Y`;",
      "export const c = `X \\u{B7} Y`;",
      "export const d = 'P &middot; Q';",
      "export const e = 'R &#183; S';",
      "export const f = 'T &#xB7; U';",
      `// comment ${MIDDLE_DOT} note`,
      `export const Comp = () => <p>One ${MIDDLE_DOT} Two</p>;`,
    ].join("\n");
    const tsHits = findMiddleDotsInSource("src/example.tsx", tsBad);
    expect(tsHits.map((h) => h.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    expect(findMiddleDotsInSource("src/clean.tsx", "export const Ok = () => <p>One, Two</p>;\n")).toEqual([]);

    const mdBad = `Nav **A** ${MIDDLE_DOT} **B**\nLine with &middot; entity\nClean line\n`;
    expect(findMiddleDotsInMarkdown("README.md", mdBad).map((h) => h.line)).toEqual([1, 2]);
    expect(findMiddleDotsInMarkdown("README.md", "**A** &nbsp;&nbsp; **B**\n")).toEqual([]);
  });

  it("A12: malformed/dirty SVG XML and invalid TypeScript syntax fail loudly instead of silently passing", () => {
    expect(validateSvgWellFormedness("docs/screenshots/readme/good.svg", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><text x="10" y="20">OK</text></svg>')).toEqual([]);

    const unclosed = validateSvgWellFormedness("docs/screenshots/readme/bad1.svg", '<svg viewBox="0 0 100 50"><g><text>Oops</text></svg>');
    expect(unclosed.length).toBeGreaterThan(0);

    const bareAmp = validateSvgWellFormedness("docs/screenshots/readme/bad2.svg", '<svg viewBox="0 0 100 50"><text>A & B</text></svg>');
    expect(bareAmp.length).toBeGreaterThan(0);

    const missingViewBox = validateSvgWellFormedness("docs/screenshots/readme/bad3.svg", '<svg><rect width="10" height="10"/></svg>');
    expect(missingViewBox.length).toBeGreaterThan(0);

    const svgDotHits = findMiddleDotsInSvg(
      "docs/screenshots/readme/dots.svg",
      `<svg viewBox="0 0 100 50">\n  <text>A ${MIDDLE_DOT} B</text>\n  <text>C &middot; D</text>\n  <text>E &#183; F</text>\n</svg>\n`,
    );
    expect(svgDotHits.map((h) => h.line)).toEqual([2, 3, 4]);

    expect(() => findMiddleDotsInSource("src/broken.ts", "export const = ;")).toThrow();
  });
});

describe("regression: unchanged parser, quota, hygiene, and docs contracts (expected to pass before and after implementation)", () => {
  it("R1: external third-party vendor CLI errors containing U+00B7 still parse into quota and auth blockers", () => {
    const quotaErr = `You've hit your 5-hour limit ${MIDDLE_DOT} resets 7:10pm (Asia/Shanghai)`;
    expect(vendorFailureOf(quotaErr, "claude")?.kind).toBe("quota");
    expect(parseQuotaResetAt(quotaErr, Date.UTC(2026, 10, 30, 8, 0, 0))).not.toBeNull();

    const authErr = `claude exited: Not logged in ${MIDDLE_DOT} Please run /login`;
    expect(userBlockerKindOfFailure(authErr, "claude")).toBe("vendor_signed_out");
  });

  it("R2: pm-agenda ref encoding and diffAgendaLines stay intact", () => {
    const ref = readyAgendaRef(42, 1_700_000_000_000);
    expect(agendaRefSince(ref)).toBe(1_700_000_000_000);
    const changes = diffAgendaLines(
      [{ ref, needsPm: true, text: "before" }],
      [{ ref, needsPm: true, text: "after" }],
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]?.op).toBe("change");
  });

  it("R3: unwrapWorkerReportText handles legacy persisted report headers and task-graph wait envelopes", () => {
    const legacy = `【Worker #3 ${MIDDLE_DOT} 修 X 的汇报】\n\n【任务图 #2「清理」第 1/2 步「修 X」等你处理】Worker #3：汇报有问题\n\n具体正文\n\n回答或打回：hub worker send 3。`;
    expect(unwrapWorkerReportText({ id: 3, title: "修 X" }, legacy)).toBe("具体正文");
  });

  it("R4: src/code-hygiene.test.ts remains registered in ALWAYS_RUN_TESTS", () => {
    expect(ALWAYS_RUN_TESTS).toContain("src/code-hygiene.test.ts");
  });

  it("R5: docs/no-middle-dot-separator-design.md exists, is indexed in docs/README.md, and records snapshot metadata", () => {
    const docsDir = join(REPO_ROOT, "docs");
    const designPath = join(docsDir, "no-middle-dot-separator-design.md");
    expect(existsSync(designPath)).toBe(true);
    expect(readFileSync(join(docsDir, "README.md"), "utf8")).toContain("(no-middle-dot-separator-design.md)");
    expect(readFileSync(designPath, "utf8")).toMatch(/^> Snapshot: \d{4}-\d{2}-\d{2} \(commit `[0-9a-f]{7,40}`\)$/m);
  });
});
