import { ASK_CARD_WHERE } from "./hub.ts";
import { TAKEOVER_PREDECESSORS_MAX } from "./limits.ts";
import { HUB_COMMAND as HUB, ORCHESTRATION_SKILL_NAME, TASK_GRAPH_SKILL_NAME } from "./names.ts";
import { orchestrationSkillCatalogEntry } from "./orchestration-skill.ts";
import { skillNameOf } from "./skill-names.ts";
import { hubLimitMaximum } from "./hub-limits.ts";
import { GRAPH_SUNSET_NOTICE } from "./pm-agenda.ts";

export { TASK_GRAPH_SKILL_NAME };

export const BUILTIN_PRODUCT_SKILL_NAMES: ReadonlySet<string> = new Set([
  TASK_GRAPH_SKILL_NAME,
  ORCHESTRATION_SKILL_NAME,
]);

export const TASK_GRAPH_MANUAL_SUMMARY = "把已有任务图做完：放行、打回、换人、拍板与结束";

export function isBuiltinProductSkill(name: string): boolean {
  return BUILTIN_PRODUCT_SKILL_NAMES.has(name.toLowerCase());
}

export function isInternalSkillCommand(name: string): boolean {
  const normalized = skillNameOf(name.trim().replace(/^[/$]+/u, ""));
  return normalized !== null && isBuiltinProductSkill(normalized);
}

export const TASK_GRAPH_SKILL_DESCRIPTION =
  `Bellwood 任务图收尾手册。处理已有任务图里等你处理的步骤、换人接手、挂步骤拍板卡或结束图之前，先加载。任务图不再新建，新工作直接派 Worker，不用加载。`;

export function taskGraphSkillBody(): string {
  return `# 任务图收尾手册

${GRAPH_SUNSET_NOTICE}

## 新工作怎么排
- 同一件事放进一个任务组：第一个 Worker 用 \`${HUB} worker start --new-group <名称>\`，后面的用 \`--group-id <组号>\`。
- 要等上一步结果的，读完上一步的汇报，再决定派谁接着做，把结论、分支和提交号写进任务说明。
- 要审查的，派独立审查 Worker 并指定版本：\`--review-branch <分支> --expect-commit <完整提交号>\`。
- 想在已有的图里加步骤或换目标，也这样另派 Worker；图里不再需要的步骤用 \`${HUB} graph skip\` 跳过。

## 跟进
进度以 \`${HUB} graph show\` 为准。步骤只有四个状态：没轮到（\`pending\`）、在干（\`running\`）、等人（\`waiting\`，等你处理或等用户拍板）、完了（\`done\`，跳过也算完了）。
- **下一步什么时候开工**：前置步骤都完了、本步写了 \`brief\` 的自动开工，没写的停下来等你派人。要占名额（\`slot\`）的步骤，同名名额本机所有项目同时只放一步，其余排队；取消或结束占着名额的图，排第一的会接着开工。
- **顺利完成自动收工交棒，不叫醒你**：非检查点步骤的 Worker 汇报“做完了”且“偏离”为“无”时，后台自动收工该 Worker、记下分支/提交/PR/摘要，并带着 \`goal\`、下一步 \`brief\` 与上一步“交棒”自动拉起下游步骤（若“问题”栏留了话，交棒照走同时把汇报抄送给你；需要用户定的可把卡挂在下游步骤上 \`${HUB} ask --node <下游步骤>\`）。
- **检查点步骤**（\`confirm\`）：Worker 汇报“做完了”后停下来交给你审，Worker 原会话保留。通过用 \`${HUB} graph done <步骤>\`，打回用 \`${HUB} worker send <编号> --stdin\`。确实需要用户决定时，再用 \`${HUB} ask --node <步骤>\`，卡片默认提供「通过 / 打回」，并带上本步的交付物。用户通过后自动收工并推进下游；没有下游时通知你。打回意见直接发给原 Worker，改完再次交你审。
- **报“偏离”或异常停在 \`waiting\` 等你处理**：Worker 汇报写了“偏离”、状态是“有问题”或“放弃了”、没按格式、崩溃/额度用完，或自动拉起时目标厂商不可用、手动步骤没写 \`brief\`，步骤都会停在 \`waiting\` 并叫醒你：
  - 回答问题或不认可偏离打回重做：\`${HUB} worker send <编号> --stdin\`；
  - 你决定不了、要用户拍板的事：用 \`${HUB} ask --node <步骤> [--option <选项>...] [--recommended <选项>] [--file [标签=]路径...] --stdin\` 把拍板卡挂在该步骤上（${ASK_CARD_WHERE}）；普通步骤的定案与意见直接发给未收工的 Worker；检查点按上面的通过和打回规则处理。定案记在步骤上。用户若在聊天里口头答复，用 \`${HUB} graph decide <步骤> --choice <选项> [--note <说明>]\` 记下，效果相同；
  - 认可偏离或你已手动完成：\`${HUB} graph done <步骤> [--stdin]\` 放行（正文作为补充转交给下一步）；
  - **换人接手**（出错、额度用完、对话太长、厂商不可用或该换一家）：直接 \`${HUB} worker start --node <步骤> [--role …] [--vendor …] [--model …] [--effort …] [--stdin]\`。还挂着的旧 Worker 自动收工且步骤不标完成；新 Worker 自动继承职责、审查清单、上游交棒、前任的工作目录与分支，以及最近 ${TAKEOVER_PREDECESSORS_MAX} 个前任的汇报、最后的文字、最后几步操作和原始记录路径，并把新的厂商/模型写回步骤。
- 步骤已设置 \`noOuterSandbox\` 的，Worker 等用户在工作台确认后才开工。Computer Use 控制每个应用前都要等用户在工作台确认；用户拒绝时，换个办法或汇报。
- **审查步骤**（\`review\`）：只查不修，结论只有 PASS 和 FAIL，并写明验证提交号。PASS 核对分支、远端和 PR 未变才放行；FAIL 停在 \`waiting\`，另派 Worker 修，修完再派独立审查，然后放行或跳过这一步。审查步骤找不到被审分支时，同样改派独立审查 Worker。
- **交付在图的最后一行**：图里画的步骤都做完时，你会收到交付单（各步结果、改动文件名单与最后一步交棒）。核对结果并按项目约定交付后，用 \`${HUB} graph finish\` 收尾（交付摘要自动同步给总助）。还有后续工作的，另派 Worker。
- 图在需要你处理、需要用户动手、用户拍板后没有下游可接，或图里画的步骤全做完时，才叫你回来；顺利交棒后的进展在 \`${HUB} status\` 看。

## 命令
\`<步骤>\` 是步骤的 key，它在几张活跃的图里重名时加 \`--graph <图编号>\`。
- \`${HUB} graph show [<图编号>]\` / \`${HUB} graph list [--all | --status active|completed|cancelled]\`：看一张图的进度和每步的结果（分支、提交、PR、摘要、定案）/ 列出任务图
- \`${HUB} graph done <步骤> [--pr <URL>] [--commit <SHA>] [--branch <分支>] [--summary <摘要>] [--stdin]\`：放行在等你的步骤（正文是你补给下一步的话），或补记 PR 等结果；有 Worker 在干的步骤会被拒绝，先 \`${HUB} worker end\` 停掉它
- \`${HUB} graph skip <步骤> [--reason <原因>]\` / \`${HUB} graph cancel [<图编号>] [--reason <原因>]\`：跳过一步（不连带跳过下游，下游追溯最近未跳过上游的交棒与目录）/ 取消整张图（自动停掉图里所有在跑的 Worker）
- \`${HUB} graph finish [<图编号>] --stdin\`：所有步骤完成后结束这张图，正文是交付摘要（最多 ${hubLimitMaximum("graph.finishSummary")}，自动同步给总助）；若有未合并的 PR，回执会顺带注明（旧参数 \`--unmerged-ok\` 仍兼容保留）
- \`${HUB} ask --node <步骤> [--option <选项>...] [--recommended <选项>] [--file [标签=]路径...] --stdin\`：在任意未完步骤上挂拍板卡（${ASK_CARD_WHERE}），正文是问题与背景摘要，要用户看的文件用 \`--file\` 挂在卡片下面并记进该步的交付物；普通步骤的定案直接交给挂着的 Worker；没有活跃 Worker 时标完并推进下游。检查点按上面的通过和打回规则处理
- \`${HUB} graph decide <步骤> --choice <选项> [--note <说明>]\`：记下用户在聊天里的口头答复。已有用户拍板卡的检查点按通过或打回处理；还在等你审的检查点用 \`${HUB} graph done\` 放行或 \`${HUB} worker send\` 打回。普通步骤有未收工 Worker 时，定案直接发给它
- 步骤拍板卡会一直等用户答复，给 Worker 续发消息、收汇报或改步骤状态都不会关掉它。要撤回过时的卡，用 \`${HUB} ask close --message <消息编号>\`，编号见 \`${HUB} graph show\`；再次在同一步挂卡会替换旧卡。
- \`${HUB} worker start --node <步骤> …\`：给等你处理的步骤换人或手动派人，已有 brief 可省略 --title 和 --stdin，正文可补充说明；名额被占时排队
- \`${HUB} worker end <编号>\`：只停掉这个 Worker，不会把步骤标完成；未完成的步骤会停在 \`waiting\` 等你处理（顺利完成的步骤由后台自动收工）
`;
}

export function taskGraphSkillMarkdown(): string {
  return `---
name: ${TASK_GRAPH_SKILL_NAME}
description: ${TASK_GRAPH_SKILL_DESCRIPTION}
---

${taskGraphSkillBody()}`;
}

export function taskGraphSkillCatalogEntry(): string {
  return `${TASK_GRAPH_SKILL_NAME}\n${TASK_GRAPH_SKILL_DESCRIPTION}`;
}

export function productSkillsCatalogEntry(): string {
  return [taskGraphSkillCatalogEntry(), orchestrationSkillCatalogEntry()].join("\n");
}
