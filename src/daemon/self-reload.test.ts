import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, readlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LedgerRequestError, SELF_RELOAD_DRAIN_MAX_MS, SELF_RELOAD_QUIET_MS, SELF_RELOAD_RECHECK_MS } from "../shared/index.ts";
import { formatClock } from "./ledger/worker-activity.ts";
import { createBusySessions, createSelfReload, createStagedWebBuild, describeSelfReload, quoteStagedBuildArg, type BuildOutcome, type SelfReloadOptions } from "./self-reload.ts";

/** 可控的“全库忙不忙”和账本变化。 */
function harness(overrides: Partial<SelfReloadOptions> = {}) {
  let busy: string[] = [];
  let unresumable: string[] = [];
  const listeners = new Set<() => void>();
  const restart = vi.fn();
  const lines: string[] = [];
  const reload = createSelfReload({
    busyReasons: () => busy,
    unresumableReasons: () => unresumable,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    restart,
    log: (line) => lines.push(line),
    ...overrides,
  });
  return {
    reload,
    restart,
    lines,
    listeners,
    /** 改忙闲并推一条账本变化。 */
    setBusy(reasons: string[], emit = true) {
      busy = reasons;
      if (emit) for (const l of [...listeners]) l();
    },
    /** 改“重启后不会重发的轮次”（项目经理、总助正在回用户），并推一条账本变化。 */
    setUnresumable(reasons: string[]) {
      unresumable = reasons;
      for (const l of [...listeners]) l();
    },
  };
}

describe("空闲排空热重启（createSelfReload）", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("登记立即返回，回执写明从几点开始等、最晚几点起只等正在回用户的轮次；上限内有会话在跑就等，收尾停稳后再静默 SELF_RELOAD_QUIET_MS 才重启，且只重启一次", () => {
    vi.setSystemTime(new Date(2026, 10, 16, 14, 10, 0));
    const h = harness();
    h.setBusy(["1 个会话还在跑"], false);
    const result = h.reload.request({ build: false, by: "项目经理会话 1" });
    expect(result.text).toContain("已登记热重启");
    const deadline = formatClock(Date.now() + SELF_RELOAD_DRAIN_MAX_MS);
    expect(result.text).toContain(`14:10:00 开始等全库空闲，最晚 ${deadline} 起不再等 Worker 轮次和系统消息`);
    expect(result.text).toContain("1 个会话还在跑");
    expect(result.status).toMatchObject({ state: "draining", build: false, busy: ["1 个会话还在跑"] });
    expect(result.status.deadlineAt! - result.status.requestedAt!).toBe(SELF_RELOAD_DRAIN_MAX_MS);
    expect(h.lines.at(-1)).toContain(`最晚 ${deadline} 起只等正在回用户的轮次`);
    vi.advanceTimersByTime(10 * SELF_RELOAD_RECHECK_MS);
    expect(h.restart).not.toHaveBeenCalled();

    h.setBusy([]);
    vi.advanceTimersByTime(SELF_RELOAD_QUIET_MS - 1);
    expect(h.restart).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.restart).toHaveBeenCalledTimes(1);
    expect(h.reload.status().state).toBe("restarting");
    expect(h.listeners.size).toBe(0);
    vi.advanceTimersByTime(10 * SELF_RELOAD_RECHECK_MS);
    expect(h.restart).toHaveBeenCalledTimes(1);
    expect(() => h.reload.request({ build: false, by: "x" })).toThrow(LedgerRequestError);
  });

  it("一直有会话在忙（全库空闲一直不出现），都是重启后会重发的轮次：登记后最多等 SELF_RELOAD_DRAIN_MAX_MS，到点照常重启，只重启一次", () => {
    const h = harness();
    h.setBusy(["3 个会话还在跑"], false);
    h.reload.request({ build: false, by: "项目经理会话 1" });
    // 轮次此起彼伏：每隔一会儿账本推一次变化，始终有人在忙
    for (let t = 0; t < SELF_RELOAD_DRAIN_MAX_MS - SELF_RELOAD_RECHECK_MS; t += SELF_RELOAD_RECHECK_MS) {
      h.setBusy(["3 个会话还在跑"]);
      vi.advanceTimersByTime(SELF_RELOAD_RECHECK_MS);
    }
    expect(h.restart).not.toHaveBeenCalled();
    vi.advanceTimersByTime(SELF_RELOAD_RECHECK_MS);
    expect(h.restart).toHaveBeenCalledTimes(1);
    expect(h.reload.status().state).toBe("restarting");
    expect(h.lines.at(-1)).toContain("等全库空闲过了上限（10 分钟），还在跑的轮次重启后都会重发：3 个会话还在跑。开始热重启");
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(SELF_RELOAD_DRAIN_MAX_MS);
    expect(h.restart).toHaveBeenCalledTimes(1);
  });

  it("到上限时项目经理正在回用户消息（重启后不会重发）：不重启，等它回完再重启；能重发的轮次照样不等", () => {
    const h = harness();
    h.setBusy(["2 个会话还在跑"], false);
    h.setUnresumable(["项目经理正在回用户的消息"]);
    h.reload.request({ build: false, by: "pm" });
    vi.advanceTimersByTime(SELF_RELOAD_DRAIN_MAX_MS + 10 * SELF_RELOAD_RECHECK_MS);
    expect(h.restart).not.toHaveBeenCalled();
    expect(h.reload.status()).toMatchObject({ state: "draining", unresumable: ["项目经理正在回用户的消息"] });
    expect(describeSelfReload(h.reload.status())).toMatch(/已过最晚时间 \d\d:\d\d:\d\d，只等正在回用户的轮次回完就重启。还在等：项目经理正在回用户的消息。$/);

    // 项目经理回完了，Worker 还在跑（重启后会重发）：立即重启，不再等 Worker
    h.setUnresumable([]);
    expect(h.restart).toHaveBeenCalledTimes(1);
    expect(h.lines.at(-1)).toContain("还在跑的轮次重启后都会重发：2 个会话还在跑");
  });

  it("再登记合并进同一次，不顺延上限；hub status 那一段写明开始和最晚时间", () => {
    vi.setSystemTime(new Date(2026, 10, 16, 14, 10, 0));
    const h = harness({ drainMaxMs: 60_000 });
    h.setBusy(["1 个会话还在跑"], false);
    h.reload.request({ build: false, by: "a" });
    vi.advanceTimersByTime(40_000);
    const again = h.reload.request({ build: false, by: "b" });
    expect(again.text).toContain("合并");
    expect(describeSelfReload(again.status)).toBe(
      "热重启：14:10:00 开始等全库空闲，最晚 14:11:00 起不再等 Worker 轮次和系统消息（重启后自动重发）；" +
        "项目经理、总助正在回用户的那一轮等它回完再重启。现在还在忙：1 个会话还在跑。",
    );
    vi.advanceTimersByTime(19_999);
    expect(h.restart).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.restart).toHaveBeenCalledTimes(1);
    expect(describeSelfReload(h.reload.status())).toBe("热重启：正在关机重启。");
    expect(describeSelfReload(harness().reload.status())).toBe("");
  });

  it("带 --build 时构建跑过了上限：不在构建中途重启，构建通过后立即重启", async () => {
    let finishBuild: (o: BuildOutcome) => void = () => {};
    const applyBuild = vi.fn();
    const h = harness({ drainMaxMs: 60_000, build: () => new Promise<BuildOutcome>((resolve) => (finishBuild = resolve)), applyBuild });
    h.setBusy(["1 个会话还在跑"], false);
    h.reload.request({ build: true, by: "pm" });
    expect(describeSelfReload(h.reload.status())).toContain("正在后台构建网页（构建完才算数）");
    vi.advanceTimersByTime(120_000);
    expect(h.restart).not.toHaveBeenCalled();
    finishBuild({ ok: true });
    await vi.waitFor(() => expect(h.restart).toHaveBeenCalledTimes(1));
    expect(applyBuild).toHaveBeenCalledTimes(1);
  });

  it("静默窗口里又有新轮次启动：顺延，重新等空闲再完整静默一次", () => {
    const h = harness();
    h.reload.request({ build: false, by: "pm" });
    vi.advanceTimersByTime(SELF_RELOAD_QUIET_MS - 100);
    h.setBusy(["1 个会话还在跑"]);
    vi.advanceTimersByTime(SELF_RELOAD_QUIET_MS);
    expect(h.restart).not.toHaveBeenCalled();
    h.setBusy([]);
    vi.advanceTimersByTime(SELF_RELOAD_QUIET_MS - 1);
    expect(h.restart).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.restart).toHaveBeenCalledTimes(1);
  });

  it("忙碌状态悄悄结束（账本没推变化，如总助在途管线收尾）：靠兜底重查发现", () => {
    const h = harness();
    h.setBusy(["总助分派引擎有规划中或在途分派"], false);
    h.reload.request({ build: false, by: "pm" });
    h.setBusy([], false);
    vi.advanceTimersByTime(SELF_RELOAD_RECHECK_MS + SELF_RELOAD_QUIET_MS);
    expect(h.restart).toHaveBeenCalledTimes(1);
  });

  it("多次登记合并成同一次：只有一组定时器、只重启一次，后来补的 --build 也并进来", async () => {
    let finishBuild: (o: BuildOutcome) => void = () => {};
    const build = vi.fn(() => new Promise<BuildOutcome>((resolve) => (finishBuild = resolve)));
    const applyBuild = vi.fn();
    const h = harness({ build, applyBuild });
    h.setBusy(["1 个会话还在跑"], false);
    h.reload.request({ build: false, by: "a" });
    const second = h.reload.request({ build: true, by: "b" });
    const third = h.reload.request({ build: true, by: "c" });
    expect(second.text).toContain("合并");
    expect(third.status).toMatchObject({ state: "building", build: true });
    expect(build).toHaveBeenCalledTimes(1);
    expect(h.listeners.size).toBe(1);
    h.setBusy([]);
    vi.advanceTimersByTime(10 * SELF_RELOAD_QUIET_MS);
    expect(h.restart).not.toHaveBeenCalled(); // 构建没完不重启
    finishBuild({ ok: true });
    await vi.waitFor(() => expect(h.reload.status().state).toBe("draining"));
    vi.advanceTimersByTime(SELF_RELOAD_QUIET_MS);
    expect(applyBuild).toHaveBeenCalledTimes(1);
    expect(h.restart).toHaveBeenCalledTimes(1);
    expect(applyBuild.mock.invocationCallOrder[0]!).toBeLessThan(h.restart.mock.invocationCallOrder[0]!);
  });

  it("--build 构建失败：取消本次重启、记日志和失败原因，不换产物；之后能重新登记", async () => {
    const applyBuild = vi.fn();
    const h = harness({ build: async () => ({ ok: false, reason: "退出码 1" }), applyBuild });
    h.reload.request({ build: true, by: "pm" });
    await vi.waitFor(() => expect(h.reload.status().state).toBe("idle"));
    vi.advanceTimersByTime(10 * SELF_RELOAD_RECHECK_MS);
    expect(h.restart).not.toHaveBeenCalled();
    expect(applyBuild).not.toHaveBeenCalled();
    expect(h.reload.status().lastFailure).toContain("构建失败（退出码 1）");
    expect(h.lines.some((l) => l.includes("热重启已取消"))).toBe(true);
    expect(h.listeners.size).toBe(0);
    h.reload.request({ build: false, by: "pm" });
    expect(h.reload.status().lastFailure).toBeNull();
    vi.advanceTimersByTime(SELF_RELOAD_QUIET_MS);
    expect(h.restart).toHaveBeenCalledTimes(1);
  });

  it("换产物失败也取消重启", () => {
    const h = harness({
      build: async () => ({ ok: true }),
      applyBuild: () => {
        throw new Error("rename 失败");
      },
    });
    h.reload.request({ build: true, by: "pm" });
    return vi
      .waitFor(() => expect(h.reload.status().state).toBe("draining"))
      .then(() => {
        vi.advanceTimersByTime(SELF_RELOAD_QUIET_MS);
        expect(h.restart).not.toHaveBeenCalled();
        expect(h.reload.status()).toMatchObject({ state: "idle", lastFailure: expect.stringContaining("rename 失败") });
      });
  });

  it("不支持 --build（没有 package.json）时直接报 invalid", () => {
    const h = harness();
    expect(() => h.reload.request({ build: true, by: "pm" })).toThrow(/不支持 --build/);
    expect(h.reload.status().state).toBe("idle");
  });

  it("关机：清掉定时器、取消订阅、打断构建，之后不会重启，也不再接受登记", () => {
    const signals: AbortSignal[] = [];
    const h = harness({
      build: (signal) => {
        signals.push(signal);
        return new Promise<BuildOutcome>(() => {});
      },
    });
    h.reload.request({ build: true, by: "pm" });
    void h.reload.close();
    expect(signals[0]?.aborted).toBe(true);
    expect(h.lines.join("\n")).toContain("热重启已取消：守护进程在网页构建完成前被关停，新网页没换上");
    expect(h.reload.status().lastFailure).toContain("新网页没换上");
    expect(h.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10 * SELF_RELOAD_RECHECK_MS);
    expect(h.restart).not.toHaveBeenCalled();
    expect(() => h.reload.request({ build: false, by: "pm" })).toThrow(/正在关闭/);

    const idle = harness();
    idle.reload.request({ build: false, by: "pm" });
    vi.advanceTimersByTime(SELF_RELOAD_QUIET_MS - 1);
    void idle.reload.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(SELF_RELOAD_QUIET_MS);
    expect(idle.restart).not.toHaveBeenCalled();
  });

  it("shutdown while waiting with a verified build leaves it for the next startup and says so", async () => {
    const applyBuild = vi.fn();
    const h = harness({ build: async () => ({ ok: true }), applyBuild });
    h.setBusy(["1 个会话还在跑"]);
    h.reload.request({ build: true, by: "pm" });
    await vi.waitFor(() => expect(h.reload.status().state).toBe("draining"));
    await h.reload.close();
    vi.advanceTimersByTime(SELF_RELOAD_DRAIN_MAX_MS);
    expect(h.restart).not.toHaveBeenCalled();
    expect(applyBuild).not.toHaveBeenCalled();
    expect(h.lines.at(-1)).toContain("等全库空闲时守护进程被关停，已构建通过的网页下次启动时换上");

    const plain = harness();
    plain.setBusy(["1 个会话还在跑"]);
    plain.reload.request({ build: false, by: "pm" });
    await plain.reload.close();
    expect(plain.lines.at(-1)).toContain("等全库空闲时守护进程被关停，下次启动即运行新代码");
  });

  it("a startup failure stays visible in status and in the description after the reload went idle", () => {
    const h = harness({ initialFailure: "上次带构建的热重启没换上新网页" });
    expect(h.reload.status()).toMatchObject({ state: "idle", lastFailure: "上次带构建的热重启没换上新网页" });
    expect(describeSelfReload(h.reload.status())).toBe("热重启：上次没成功——上次带构建的热重启没换上新网页");
    h.reload.request({ build: false, by: "pm" });
    expect(h.reload.status().lastFailure).toBeNull();
  });
});

describe("正在干活的会话（createBusySessions）", () => {
  it("按 session.status 的 activity 增删；结束、坏掉的不算", () => {
    const busy = createBusySessions();
    busy.onSessionStatus({ sessionId: 1, activity: "working", status: "running" });
    busy.onSessionStatus({ sessionId: 1, activity: "working", status: "running" });
    busy.onSessionStatus({ sessionId: 2, activity: "background", status: "running" });
    busy.onSessionStatus({ sessionId: 3, activity: "stopping", status: "running" });
    expect(busy.count()).toBe(3);
    busy.onSessionStatus({ sessionId: 1, activity: "idle", status: "idle" });
    busy.onSessionStatus({ sessionId: 2, activity: "background", status: "ended" });
    expect(busy.count()).toBe(1);
  });
});

describe("暂存构建网页（createStagedWebBuild）", () => {
  let root: string;
  const log = vi.fn();
  beforeEach(() => {
    log.mockClear();
    root = realpathSync(mkdtempSync(join(tmpdir(), "hub-self-reload-")));
    mkdirSync(join(root, "dist", "web"), { recursive: true });
    writeFileSync(join(root, "dist", "web", "index.html"), "old");
    writeFileSync(join(root, "package.json"), "{}");
    // 假的构建命令：读 --outDir 写 index.html；FAIL 时随后退出码 1，HANG 时不退出
    writeFileSync(
      join(root, "fake-build.mjs"),
      `import { mkdirSync, writeFileSync } from "node:fs";
const out = process.argv[process.argv.indexOf("--outDir") + 1];
mkdirSync(out, { recursive: true });
writeFileSync(out + "/index.html", "new");
if (process.argv.includes("HANG")) setInterval(() => {}, 1000);
if (process.argv.includes("FAIL")) { console.error("boom"); process.exit(1); }`,
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const make = (extra = "") =>
    createStagedWebBuild({
      repoDir: root,
      staticDir: join(root, "dist", "web"),
      logPath: join(root, "logs", "build.log"),
      command: `${JSON.stringify(process.execPath)} fake-build.mjs ${extra}`,
      log,
    });

  it("没有 package.json 返回 null（不支持 --build）", () => {
    rmSync(join(root, "package.json"));
    expect(make()).toBeNull();
  });

  it("分发包运行环境（package.json 没有 scripts.build）返回 null，源码仓库有 scripts.build 才启用默认构建", () => {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "fusa-daemon-runtime", version: "0.1.0", private: true, type: "module", dependencies: {} }),
    );
    expect(
      createStagedWebBuild({
        repoDir: root,
        staticDir: join(root, "dist", "web"),
        logPath: join(root, "logs", "build.log"),
      }),
    ).toBeNull();

    writeFileSync(join(root, "package.json"), "{ invalid json");
    expect(
      createStagedWebBuild({
        repoDir: root,
        staticDir: join(root, "dist", "web"),
        logPath: join(root, "logs", "build.log"),
      }),
    ).toBeNull();

    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "agent-hub", private: true, scripts: { build: "vite build" } }),
    );
    expect(
      createStagedWebBuild({
        repoDir: root,
        staticDir: join(root, "dist", "web"),
        logPath: join(root, "logs", "build.log"),
      }),
    ).not.toBeNull();
  });

  it("构建到暂存目录，不碰正在用的那份；apply 才换上线", async () => {
    const build = make()!;
    expect(await build.build(new AbortController().signal)).toEqual({ ok: true });
    expect(readFileSync(join(root, "dist", "web", "index.html"), "utf8")).toBe("old");
    build.apply();
    expect(readFileSync(join(root, "dist", "web", "index.html"), "utf8")).toBe("new");
    expect(existsSync(join(root, "dist", ".web-reload-next"))).toBe(false);
    expect(existsSync(join(root, "dist", ".web-reload-ready"))).toBe(false);
    expect(existsSync(join(root, "dist", ".web-reload-prev"))).toBe(false);
  });

  it("a verified build left unapplied by a shutdown is swapped in by the next daemon's startup", async () => {
    const dist = join(root, "dist");
    expect(await make()!.build(new AbortController().signal)).toEqual({ ok: true });
    expect(readFileSync(join(dist, "web", "index.html"), "utf8")).toBe("old");

    expect(make()!.recover()).toBeNull();
    expect(readFileSync(join(dist, "web", "index.html"), "utf8")).toBe("new");
    expect(readdirSync(dist)).toEqual(["web"]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("启动时换上了上次构建通过、还没来得及换上的网页"));
  });

  it("resumes a swap interrupted after the old web directory moved aside", async () => {
    const dist = join(root, "dist");
    const live = join(dist, "web");
    expect(await make()!.build(new AbortController().signal)).toEqual({ ok: true });
    renameSync(live, join(dist, ".web-reload-prev"));

    expect(make()!.recover()).toBeNull();
    expect(readFileSync(join(live, "index.html"), "utf8")).toBe("new");
    expect(readdirSync(dist)).toEqual(["web"]);
  });

  it("a build cut off by shutdown is reported once at the next startup and the old web stays", async () => {
    const dist = join(root, "dist");
    const controller = new AbortController();
    const pending = make("HANG")!.build(controller.signal);
    await vi.waitFor(() => expect(existsSync(join(dist, ".web-reload-next", "index.html"))).toBe(true));
    controller.abort();
    expect(await pending).toMatchObject({ ok: false });

    const failure = make()!.recover();
    expect(failure).toContain("在网页构建完成前被打断，新网页没换上");
    expect(log).toHaveBeenCalledWith(expect.stringContaining(failure!));
    expect(readFileSync(join(dist, "web", "index.html"), "utf8")).toBe("old");
    expect(readdirSync(dist)).toEqual(["web"]);
    expect(make()!.recover()).toBeNull();
  });

  it("drops a staged build that is older than the web build already in place", async () => {
    const dist = join(root, "dist");
    expect(await make()!.build(new AbortController().signal)).toEqual({ ok: true });
    const later = new Date(Date.now() + 60_000);
    writeFileSync(join(dist, "web", "index.html"), "manual");
    utimesSync(join(dist, "web", "index.html"), later, later);

    expect(make()!.recover()).toBeNull();
    expect(readFileSync(join(dist, "web", "index.html"), "utf8")).toBe("manual");
    expect(readdirSync(dist)).toEqual(["web"]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("比正在用的网页旧，已丢弃"));
  });

  it("restores the old web build and reports a damaged staged build", () => {
    const dist = join(root, "dist");
    const live = join(dist, "web");
    renameSync(live, join(dist, ".web-reload-prev"));
    mkdirSync(join(dist, ".web-reload-ready"));

    expect(make()!.recover()).toContain("启动时换上暂存网页失败");
    expect(readFileSync(join(live, "index.html"), "utf8")).toBe("old");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("暂存目录没有构建产物"));
  });

  it("原目录不存在时可首次部署", async () => {
    rmSync(join(root, "dist"), { recursive: true });
    const build = make()!;
    expect(await build.build(new AbortController().signal)).toEqual({ ok: true });
    build.apply();
    expect(readFileSync(join(root, "dist", "web", "index.html"), "utf8")).toBe("new");
  });

  it("原目录是有效软链时只替换链接，不删目标", async () => {
    const target = join(root, "external");
    mkdirSync(target);
    writeFileSync(join(target, "index.html"), "external");
    rmSync(join(root, "dist", "web"), { recursive: true });
    symlinkSync(target, join(root, "dist", "web"));
    const build = make()!;
    expect(await build.build(new AbortController().signal)).toEqual({ ok: true });
    build.apply();
    expect(readFileSync(join(root, "dist", "web", "index.html"), "utf8")).toBe("new");
    expect(readFileSync(join(target, "index.html"), "utf8")).toBe("external");
  });

  it("原目录是失效软链时仍可切换，不触碰软链目标", async () => {
    const target = join(root, "missing-target");
    rmSync(join(root, "dist", "web"), { recursive: true });
    symlinkSync(target, join(root, "dist", "web"));
    const build = make()!;
    expect(await build.build(new AbortController().signal)).toEqual({ ok: true });
    expect(readlinkSync(join(root, "dist", "web"))).toBe(target);
    build.apply();
    expect(readFileSync(join(root, "dist", "web", "index.html"), "utf8")).toBe("new");
    expect(existsSync(target)).toBe(false);
  });

  it("构建失败：返回原因（含日志路径和最后几行），正在用的网页原样，没有可换上的产物", async () => {
    const build = make("FAIL")!;
    const outcome = await build.build(new AbortController().signal);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toContain("退出码 1");
      expect(outcome.reason).toContain("boom");
    }
    expect(readFileSync(join(root, "dist", "web", "index.html"), "utf8")).toBe("old");
    expect(() => build.apply()).toThrow(/没有构建产物/);
    expect(readFileSync(join(root, "dist", "web", "index.html"), "utf8")).toBe("old");
    expect(readdirSync(join(root, "dist"))).toEqual(["web"]);
    expect(make()!.recover()).toBeNull();
  });

  it("quoteStagedBuildArg matches cmd.exe, PowerShell, and POSIX shell quoting rules", () => {
    expect(quoteStagedBuildArg("C:\\Users\\Alice Smith\\dist\\.web-reload-next", "C:\\Windows\\System32\\cmd.exe", "win32")).toBe(
      '"C:\\Users\\Alice Smith\\dist\\.web-reload-next"',
    );
    expect(quoteStagedBuildArg("C:\\Users\\O'Brien\\dist\\.web-reload-next", "C:\\Program Files\\PowerShell\\7\\pwsh.exe", "win32")).toBe(
      "'C:\\Users\\O''Brien\\dist\\.web-reload-next'",
    );
    expect(quoteStagedBuildArg("C:\\Users\\O'Brien\\dist\\.web-reload-next", "C:\\Program Files\\Git\\bin\\bash.exe", "win32")).toBe(
      "'C:\\Users\\O'\\''Brien\\dist\\.web-reload-next'",
    );
    expect(quoteStagedBuildArg("/tmp/o'brien/.web-reload-next", "/bin/sh", "darwin")).toBe(
      "'/tmp/o'\\''brien/.web-reload-next'",
    );
  });
});
