import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPmFrictionFixture, reportBlock, type PmFrictionFixture } from "./pm-friction-fixture.ts";
import { agentTextOf, askOf, attachmentsOf, CONFIRM_PASS_OPTION, CONFIRM_REJECT_OPTION, systemEventOf } from "../../shared/index.ts";
import type { Message, TaskGraphId } from "../../shared/index.ts";
import { placeAnswers, showsAnswer } from "../../web/next/chat/own-answers.ts";

// A real ledger writes every message here, so a change of its wording fails these tests.
let f: PmFrictionFixture;
beforeEach(() => { f = createPmFrictionFixture(); });
afterEach(() => { f.close(); });

const own = (messages: readonly Message[]) => messages.filter(({ sender }) => sender === "user").map(({ text }) => text);
/** The answers that still stand under their questions. */
const under = (messages: readonly Message[]) => messages.flatMap((message) => {
  const ask = askOf(message);
  return ask?.answered && !ask.closed ? [[ask.chosenOption, ask.answerNote].filter(Boolean).join("\n")].filter(Boolean) : [];
});
const wakes = (messages: readonly Message[]) => messages.filter((message) => systemEventOf(message)?.event === "pm.wakeup");
const ask = (text: string, options?: string[]) => f.ledger.hubCall(f.lin.sessionId, "ask", { text, ...(options && { options }) }).data.messageId;
const answer = (id: number, choice: string | null, note = "", clientId = `click-${id}`) => f.ledger.answerAsk(id, { clientId, ...(choice !== null && { choice }), note });

describe("an answer to a question of the project", () => {
  it.each([
    ["an option", "Yes", "", "Yes"],
    ["an option with a note", "Yes", "On Friday\n补充说明：not today", "Yes\nOn Friday\n补充说明：not today"],
    ["written words", null, "Neither,\nwait for me", "Neither,\nwait for me"],
  ])("stands where %s was given, once", (_, choice, note, text) => {
    const id = ask("Merge 「now」?\n\nAll checks passed.", ["Yes", "No"]);
    f.ledger.postUserMessage({ conversationId: f.lin.conversationId, clientId: "later", text: "Something else first" });
    answer(id, choice, note);
    const placed = placeAnswers(f.pmMessages());
    expect(own(placed)).toEqual(["Something else first", text]);
    expect([under(placed), wakes(placed)]).toEqual([[], []]);
    expect(placed.map((message) => message.id)).toEqual(f.pmMessages().map((message) => message.id));
    expect(askOf(placed.find((message) => message.id === id)!)?.answered).toBe(true);
    expect([f.pmMessages(), placed].map((all) => [showsAnswer(all, `click-${id}`), showsAnswer(all, "click-0")])).toEqual([[true, false], [true, false]]);
  });

  it("shows without its question, and stays under a question whose line is not there", () => {
    const id = ask("Merge now?", ["Yes", "No"]);
    answer(id, "Yes", "On Friday");
    const all = f.pmMessages();
    expect(own(placeAnswers(all.filter((message) => message.id !== id)))).toEqual(["Yes\nOn Friday"]);
    const early = all.filter((message) => message.id === id);
    expect(placeAnswers(early)).toBe(early);
    expect(under(early)).toEqual(["Yes\nOn Friday"]);
  });

  it("tells questions with the same answer apart, also when one has no line", () => {
    const [first, second, third] = [ask("One?", ["Yes", "No"]), ask("Two?", ["Yes", "No"]), ask("Three?", ["Yes", "No"])];
    for (const id of [third, second, first]) answer(id, "Yes");
    const lost = wakes(f.pmMessages()).find(({ text }) => text.includes("Two?"))!;
    const placed = placeAnswers(f.pmMessages().filter((message) => message.id !== lost.id));
    expect(own(placed)).toEqual(["Yes", "Yes"]);
    expect(placed.filter((message) => under([message]).length > 0).map(({ id }) => id)).toEqual([second]);
  });

  it("gives the same messages again for the same history, and leaves a closed question alone", () => {
    const [id, closed] = [ask("Merge now?", ["Yes", "No"]), ask("And this?", ["Yes", "No"])];
    f.ledger.hubCall(f.lin.sessionId, "ask.close", { itemId: f.db.get<{ id: number }>("SELECT id FROM router_items WHERE ask_message_id = ?", closed)!.id });
    answer(id, "Yes");
    const all = f.pmMessages();
    const [before, after] = [placeAnswers(all), placeAnswers([...all])];
    expect(after.every((message, i) => message === before[i])).toBe(true);
    expect(own(after)).toEqual(["Yes"]);
  });
});

describe("an answer to a step", () => {
  const graphOf = (steps: object[]) => f.createGraph({ title: "Export", steps }).data.graph.id;
  const askStep = (graphId: TaskGraphId, node: string, options?: string[]) => f.ledger.hubCall(f.lin.sessionId, "ask", { graphId, node, text: "Which way?", ...(options && { options }) }).data.messageId;
  const decide = (graphId: TaskGraphId, node: string, askMessageId: number, choice: string | null, note = "") =>
    f.ledger.decideTaskNode(graphId, node, { clientId: "step-click", askMessageId, choice, ...(note !== "" && { note }) }).messageId;
  const plan = { key: "plan", title: "Plan", brief: "Write the plan", confirm: true };
  async function work(graphId: TaskGraphId, node: string): Promise<number> {
    const workerId = f.showGraph(graphId).nodes.find(({ key }) => key === node)!.activeWorkerId!;
    await f.startWorktree(workerId);
    f.workerTurn(workerId, reportBlock({ status: "做完了", summary: "Written" }));
    await f.ledger.settleDriverEvents();
    return workerId;
  }
  /** What shows with the question loaded, and what shows without it: the same, or the line itself. */
  function expectMoved(askId: number, wake: number | null, text: string, alone: string | null = text): void {
    expect(wake).not.toBeNull();
    const placed = placeAnswers(f.pmMessages());
    expect(placed.find(({ id }) => id === wake)).toMatchObject({ sender: "user", text });
    expect(under(placed)).toEqual([]);
    expect(showsAnswer(placed, "step-click")).toBe(true);
    const line = f.pmMessages().find(({ id }) => id === wake)!;
    expect(placeAnswers(f.pmMessages().filter(({ id }) => id !== askId)).find(({ id }) => id === wake)).toMatchObject(alone === null ? line : { sender: "user", text: alone });
  }

  it.each<[string, string | null, string, string]>([["an option and a note", "Left", "Slowly", "Left\nSlowly"], ["written words", null, "Straight on", "Straight on"]])("moves %s to where the next step came up, or where the last one ended", (_, choice, note, text) => {
    const next = graphOf([{ key: "way", title: "Way" }, { key: "go", title: "Go", deps: ["way"] }]);
    const first = askStep(next, "way", ["Left", "Right"]);
    expectMoved(first, decide(next, "way", first, choice, note), text);
    const last = graphOf([{ key: "way", title: "Way", deps: [] }, { key: "other", title: "Other", deps: [] }]);
    const second = askStep(last, "way", ["Left", "Right"]);
    expectMoved(second, decide(last, "way", second, choice, note), text);
  });

  it("moves an answer for a Worker that has ended, and one that sends its work back", async () => {
    const asked = graphOf([{ key: "impl", title: "Build", brief: "Build it" }]);
    const workerId = f.showGraph(asked).nodes[0]!.activeWorkerId!;
    await f.startWorktree(workerId);
    f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId });
    const first = askStep(asked, "impl", ["Left", "Right"]);
    expectMoved(first, decide(asked, "impl", first, null, "Straight on\n\nand slowly"), "Straight on\n\nand slowly");
    const checked = graphOf([plan]);
    const ended = await work(checked, "plan");
    const second = askStep(checked, "plan");
    f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId: ended });
    expectMoved(second, decide(checked, "plan", second, CONFIRM_REJECT_OPTION, "Add tests"), `${CONFIRM_REJECT_OPTION}\nAdd tests`);
  });

  it("shows a pass with its words, and the line itself while nothing tells whether there were any", async () => {
    const graphId = graphOf([plan, { key: "go", title: "Go", deps: ["plan"] }]);
    await work(graphId, "plan");
    const asked = askStep(graphId, "plan");
    expectMoved(asked, decide(graphId, "plan", asked, CONFIRM_PASS_OPTION, "Well done"), `${CONFIRM_PASS_OPTION}\nWell done`, null);
  });

  /** Lines that the ledger writes itself, as somebody may quote them. */
  const QUOTES = [
    "Not yet\n定案：通过", "定案：通过", "Not yet\n定案：通过\n补充说明：fine", "First\n轮到了：the rest\nLast", "轮到了：me", "First\n补充说明：second", "补充说明：only this",
    "Not yet\n\n换人：nobody", "Not yet\n\n放行：nobody\n\nand more", "She said 「yes」\n定案：", "【用户拍板】Which way?\n定案：Right", "One\n\n\nTwo",
  ];
  /** The reader's own words with the question loaded. Without it the same words, or else the line as the ledger wrote it. */
  function expectTrue(askId: number, wake: number | null, text: string): string {
    const all = f.pmMessages();
    const at = (messages: readonly Message[]) => placeAnswers([...messages]).find(({ id }) => id === wake)!;
    expect(at(all)).toMatchObject({ sender: "user", text });
    const alone = at(all.filter(({ id }) => id !== askId));
    if (alone.sender === "user") expect(alone.text).toBe(text);
    else expect(alone).toEqual(all.find(({ id }) => id === wake));
    return alone.sender;
  }
  /** A step that a Worker did and that has ended, with a question on it. */
  async function ended(step: object, options?: string[]) {
    const graphId = graphOf([step]);
    const workerId = f.showGraph(graphId).nodes[0]!.activeWorkerId!;
    if ("confirm" in step) await work(graphId, "plan");
    else await f.startWorktree(workerId);
    const key = f.showGraph(graphId).nodes[0]!.key;
    const asked = askStep(graphId, key, options);
    f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId });
    return { graphId, key, asked };
  }

  it.each(["As in these", "Two\n\nparagraphs", ""])("shows the files that came with %j, and no path", async (words) => {
    const files = ["/up/a1b2c3d4e5f60718/Screen 1.png", "/up/0011223344556677/notes.pdf"].map((path) => ({ id: path.split("/")[2]!, name: path.split("/")[3]!, path, size: 0, mime: path.endsWith("png") ? "image/png" : "application/octet-stream" }));
    const note = agentTextOf({ text: words, meta: { attachments: files } });
    const wake = (askId: number, line: number | null, text: string) => {
      expectTrue(askId, line, text);
      expect(attachmentsOf(placeAnswers(f.pmMessages()).find(({ id }) => id === line)!)).toEqual(files);
    };
    const plain = ask("Which color?");
    answer(plain, null, note);
    wake(plain, wakes(f.pmMessages())[0]!.id, words);
    const next = graphOf([{ key: "way", title: "Way" }, { key: "go", title: "Go", deps: ["way"] }]);
    const step = askStep(next, "way", ["Left", "Right"]);
    wake(step, decide(next, "way", step, null, note), words);
    const over = await ended({ key: "impl", title: "Build", brief: "Build it" }, ["Left", "Right"]);
    wake(over.asked, decide(over.graphId, over.key, over.asked, null, note), words);
    const back = await ended(plan);
    wake(back.asked, decide(back.graphId, back.key, back.asked, null, note), [CONFIRM_REJECT_OPTION, words].filter(Boolean).join("\n"));
  });

  it.each(QUOTES)("never shows what the reader did not say, for a note such as %j", async (note) => {
    const plain = [ask("Merge 「now」?", ["Yes", "通过"]), ask("Which 」name?\n\n定案：通过")];
    answer(plain[0]!, "Yes", note);
    answer(plain[1]!, null, note);
    const lines = wakes(f.pmMessages()).map(({ id }) => id);
    expect(expectTrue(plain[0]!, lines[0]!, `Yes\n${note}`)).toBe("user");
    expect(expectTrue(plain[1]!, lines[1]!, note)).toBe("user");

    for (const choice of ["Left", null]) {
      const text = [choice, note].filter(Boolean).join("\n");
      const next = graphOf([{ key: "way", title: "Way" }, { key: "go", title: "Go", deps: ["way"] }]);
      const first = askStep(next, "way", ["Left", "Right"]);
      expectTrue(first, decide(next, "way", first, choice, note), text);
      const last = graphOf([{ key: "way", title: "Way", deps: [] }, { key: "other", title: "Other", deps: [] }]);
      const second = askStep(last, "way", choice === null ? undefined : ["Left", "Right"]);
      expect(expectTrue(second, decide(last, "way", second, choice, note), text)).toBe("user");
      const over = await ended({ key: "impl", title: "Build", brief: "Build it" }, ["Left", "Right"]);
      expectTrue(over.asked, decide(over.graphId, over.key, over.asked, choice, note), text);
    }
    const back = await ended(plan);
    expect(expectTrue(back.asked, decide(back.graphId, back.key, back.asked, null, note), `${CONFIRM_REJECT_OPTION}\n${note}`)).toBe("user");
    const passed = graphOf([plan, { key: "other", title: "Other", deps: [] }]);
    await work(passed, "plan");
    const third = askStep(passed, "plan");
    expect(expectTrue(third, decide(passed, "plan", third, CONFIRM_PASS_OPTION, note), `${CONFIRM_PASS_OPTION}\n${note}`)).toBe("user");
  });

  it("does not take the words of an earlier answer to the same step", async () => {
    const graphId = graphOf([plan]);
    const workerId = await work(graphId, "plan");
    const first = askStep(graphId, "plan");
    expect(decide(graphId, "plan", first, CONFIRM_REJECT_OPTION, "Add tests")).toBeNull();
    f.workerTurn(workerId, reportBlock({ status: "做完了", summary: "Again" }));
    await f.ledger.settleDriverEvents();
    const second = askStep(graphId, "plan");
    f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId });
    const wake = f.ledger.decideTaskNode(graphId, "plan", { clientId: "second", askMessageId: second, choice: null, note: "And docs" }).messageId;
    const placed = placeAnswers(f.pmMessages().filter(({ id }) => id !== second));
    expect(placed.find(({ id }) => id === wake)).toMatchObject({ sender: "user", text: `${CONFIRM_REJECT_OPTION}\nAnd docs` });
    expect(under(placed)).toEqual([`${CONFIRM_REJECT_OPTION}\nAdd tests`]);
  });

  it("leaves an answer that went straight to the Worker under its question", async () => {
    const graphId = graphOf([plan]);
    await work(graphId, "plan");
    const asked = askStep(graphId, "plan");
    expect(decide(graphId, "plan", asked, CONFIRM_REJECT_OPTION, "Add tests")).toBeNull();
    const placed = placeAnswers(f.pmMessages());
    expect(under(placed)).toEqual([`${CONFIRM_REJECT_OPTION}\nAdd tests`]);
    expect(own(placed)).toEqual([]);
  });

  it("leaves every other line that woke the project as it is", () => {
    graphOf([{ key: "one", title: "One" }]);
    const graphId = graphOf([{ key: "one", title: "One", deps: [] }, { key: "two", title: "Two", deps: [] }]);
    f.ledger.skipTaskNode(graphId, "one", {});
    const all = f.pmMessages();
    expect(wakes(all).length).toBeGreaterThan(0);
    expect(wakes(placeAnswers(all))).toEqual(wakes(all));
  });
});
