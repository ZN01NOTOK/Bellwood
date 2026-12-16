// pnpm smoke：用真 claude 跑冒烟场景（m1-plan 第 4 节的 S1～S4、m2-plan 第 4 节的 S5、S6、S8、S9（S7 交接 11-03 拿掉了），外加强制结束 S10、
// m3-plan 第 3 节的 S11～S13、PR #35 审查后加的 S14（Worker）、S17（worktree 准备命令）、S18（资料页改模型和思考程度）、S19（用户直接对 Worker 说）、S20（hub ask 向用户提问）、S21、S21b（Worker 有后台命令时不汇报、跑完汇报一次；等的时候收工后台命令一起停）、m6.ts 的 S23（触发器）、renew-session.ts 的 S22（开新会话）、composer.ts 的 S24、S25（输入框的 / 命令和 @ 文件）、background-idle.ts 的 S26（后台任务不算闲着，直接用驱动层）、worker-background.ts 的 S33、S33b（同 S21、S21b，真账本 + 驱动层，不起守护进程，Worker 里也能跑）、mid-turn.ts 的 S27、S28（一轮中途把消息交给 claude、codex，直接用驱动层）、persona-cache.ts 的 S29（改性格设定后的缓存命中）、codex-resume.ts 的 S30（codex 恢复线程时换了说明用不用新的）、write-scope.ts 的 S31（每家的 Worker 写不了数据目录，直接用驱动层，要在自己的 worktree 里跑）、S32（codex 的绕法和正常干活、claude 自带沙箱关掉）。上传文件的 S15、S16 在 uploads.ts。
// 不进 pnpm check 和 CI；验收时和每次升级 claude 后手动跑。真 claude 用的是订阅额度，每个场景跑通一次就够，失败了先看日志。
// 只跑一部分：pnpm smoke S5 S6，或 pnpm smoke S10（匹配 S10a、S10b）。S1～S4 是一串（S2 靠 S1 记下的暗号），选其中一个就整串都跑。
// 场景失败时数据目录留着（路径会打印），claude 的原始输出在 <目录>/streams/。
// 文件分工：kit.ts 是共用的零件（起守护进程、发消息等回复、读库读日志、查进程）；m1.ts、m2.ts、force-kill.ts、m3.ts、setup.ts 是各组场景。
import { Smoke, CLAUDE, MODEL, type Outcome } from "./kit.ts";
import { runForceKill } from "./force-kill.ts";
import { runM1 } from "./m1.ts";
import { runM2 } from "./m2.ts";
import { runM3 } from "./m3.ts";
import { runUploads } from "./uploads.ts";
import { runSetup } from "./setup.ts";
import { runAgentSettings } from "./agent-settings.ts";
import { runRenewSession } from "./renew-session.ts";
import { runAsk } from "./ask.ts";
import { runTriggers } from "./m6.ts";
import { runComposer } from "./composer.ts";
import { runBackgroundIdle } from "./background-idle.ts";
import { runWorkerBackground } from "./worker-background.ts";
import { runMidTurn } from "./mid-turn.ts";
import { runPersonaCache } from "./persona-cache.ts";
import { runCodexResume } from "./codex-resume.ts";
import { runWriteScope, runWriteScopeBypass } from "./write-scope.ts";
import { PRODUCT_NAME } from "../../src/shared/index.ts";

const filters = process.argv.slice(2);
/** 没写过滤就全跑；写了 S10 也匹配 S10a、S10b，但 S1 不匹配 S10a。 */
const only = (name: string) => filters.length === 0 || filters.some((f) => name === f || (name.startsWith(f) && /^[a-z]$/.test(name.slice(f.length))));

const outcomes: Outcome[] = [];
console.log(`${PRODUCT_NAME} smoke：claude=${CLAUDE}，模型 ${MODEL}`);

let exitCode = 0;
try {
  if (["S1", "S2", "S3", "S4"].some(only)) {
    // S2 重启守护进程后 --resume，要存会话记录（收尾时删）
    const smoke = await Smoke.boot({ persist: true });
    await runM1(outcomes, smoke);
    const problems = await smoke.finish(outcomes.some((o) => !o.ok));
    if (problems.length > 0) {
      outcomes.push({ name: "S1～S4（收尾）", ok: false, detail: problems.join("；") });
      console.log(`收尾发现问题：${problems.join("；")}`);
    } else {
      console.log("关机后没有残留的 claude 进程");
    }
  }
  await runM2(outcomes, only);
  await runForceKill(outcomes, only);
  await runM3(outcomes, only);
  await runUploads(outcomes, only);
  await runSetup(outcomes, only);
  await runAgentSettings(outcomes, only);
  await runRenewSession(outcomes, only);
  await runAsk(outcomes, only);
  await runTriggers(outcomes, only);
  await runComposer(outcomes, only);
  await runBackgroundIdle(outcomes, only);
  await runWorkerBackground(outcomes, only);
  await runMidTurn(outcomes, only);
  await runPersonaCache(outcomes, only);
  await runCodexResume(outcomes, only);
  await runWriteScope(outcomes, only);
  await runWriteScopeBypass(outcomes, only);
} catch (error) {
  console.error("smoke 没跑完：", error);
  exitCode = 1;
}

const failed = outcomes.filter((o) => !o.ok);
console.log(`\n结果：${outcomes.length - failed.length}/${outcomes.length} 通过`);
for (const o of failed) console.log(`  不过：${o.name}：${o.detail}`);
if (failed.length > 0 || outcomes.length === 0) exitCode = 1;
process.exitCode = exitCode;
