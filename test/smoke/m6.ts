// 内置时钟触发器的冒烟（S23）：真 claude。项目经理用 hub trigger add 建一个 1 分钟后到点的触发器，
// 守护进程到点往项目经理的对话发“【触发器 #…】定时提醒”消息，项目经理按任务说明回复。
import { systemEventOf } from "../../src/shared/index.ts";
import { MODEL, Smoke, expect, scenario, waitUntil, type Outcome } from "./kit.ts";
import { messagesOf } from "../e2e/harness.ts";

interface TriggerRow {
  name: string;
  command: string;
  status: string;
  last_status: string | null;
  next_fire_at: number | null;
}

export async function runTriggers(outcomes: Outcome[], only: (name: string) => boolean): Promise<void> {
  if (!only("S23")) return;
  const smoke = await Smoke.boot();
  const ok = await scenario(outcomes, "S23 内置时钟：项目经理建触发器，1 分钟后到点收到消息并按时回复", async () => {
    const secret = `PEAR-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const { conversationId } = await smoke.client.createPm({ name: "阿周", defaultModel: MODEL, persona: "阿周：简洁、直接。", folder: smoke.folder("s19") });
    await smoke.ask(
      conversationId,
      `请用 hub trigger add 建一个触发器：名字“冒烟”，--on 写 hub clock --after 1m，任务说明是“只回复这一句：定时暗号 ${secret}”。建完只回复“建好了”。`,
    );
    const [row] = smoke.query<TriggerRow>("SELECT * FROM triggers");
    expect(row?.name === "冒烟" && row.command === "hub clock --after 1m" && row.next_fire_at !== null, `triggers 里没有预期的那一行：${JSON.stringify(row)}`);
    const due = row!.next_fire_at!;
    const fire = await waitUntil(
      "到点的消息被项目经理处理完",
      async () => {
        const m = messagesOf(await smoke.client.state(), conversationId).find((x) => systemEventOf(x)?.event === "trigger.fire");
        return m?.status === "replied" ? m : undefined;
      },
      150_000,
    );
    expect(fire.createdAt >= due && fire.createdAt < due + 90_000, `不是按时发的：到点 ${due}，发出 ${fire.createdAt}`);
    expect(fire.text.includes("「冒烟」】定时提醒") && fire.text.includes(secret), `消息不对：${fire.text}`);
    const replies = (await smoke.repliesAfter(conversationId, fire.id)).join("\n");
    expect(replies.includes(secret), `项目经理没按任务说明回复：${replies}`);
    const [after] = smoke.query<TriggerRow>("SELECT * FROM triggers");
    expect(after?.status === "completed" && after.last_status === "sent", `到点后的状态不对：${JSON.stringify(after)}`);
    return `到点后 ${Math.round((fire.createdAt - due) / 1000)} 秒发出，回复“${replies.trim()}”`;
  });
  const problems = await smoke.finish(!ok);
  if (problems.length > 0) outcomes.push({ name: "S23（收尾）", ok: false, detail: problems.join("；") });
}
