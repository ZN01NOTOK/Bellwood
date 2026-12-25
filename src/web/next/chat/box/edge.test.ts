import { describe, expect, it, vi } from "vitest";
import type { PendingMessage } from "../../../state.ts";
import { makeAttachment } from "../../../test-utils.ts";
import type { EdgeCard } from "./edge-cards.ts";
import { edgeItems, EMPTY_EDGE, foldEdge, nextEdge, noticeOf, showEdge } from "./edge.ts";
import type { EdgeEntry, EdgeFacts, EdgeItem } from "./edge.ts";

const unsent = (over: Partial<PendingMessage> = {}): PendingMessage => ({ clientId: "c1", conversationId: 1, pmId: 1, text: "Ship it", attachments: [], phase: "failed", createdAt: 1, ...over });

const factsOf = (over: Partial<EdgeFacts> = {}): EdgeFacts => ({
  computer: "Tokyo", staging: { files: [], notice: null, dismissNotice: vi.fn() }, pending: [], retrying: new Set(), undelivered: null,
  stop: { failed: false, onStop: vi.fn() }, tooLong: null, cards: [], outside: null, onSendAgain: vi.fn(), onChooseAgain: vi.fn(), onUploadAgain: vi.fn(), ...over,
});
const linesOf = (over: Partial<EdgeFacts>) => edgeItems(factsOf(over)).flatMap((item) => (item.card ? [] : [item.action ? `${item.text} [${item.action.label}]` : item.text]));
const waits = (key: string, isFailed = false) => ({ card: { key, kind: "step", step: { key, askMessageId: 1, text: "", blockerId: 1 } } satisfies EdgeCard, isFailed });
const file = (name: string) => ({ key: name, file: new File(["x"], name) });
const staged = (names: string[], message: string, kind: "failed" | "skipped" = "failed") => ({ files: names.map(file), notice: { kind, message }, dismissNotice: vi.fn() });

describe("what the edge can say", () => {
  it.each<[string, Partial<EdgeFacts>, string[]]>([
    ["nothing", {}, []],
    ["a message over the limit", { tooLong: "message" }, ["This message is too long"]],
    ["a reply over the limit", { tooLong: "reply" }, ["This reply is too long"]],
    ["an upload that failed, by its name", { staging: staged(["a.txt", "b.txt"], '"b.txt" failed to upload: no space') }, ["Couldn’t upload b.txt [Try again]"]],
    ["an upload that failed without a name", { staging: staged(["a.txt", "b.txt"], "No answer") }, ["Couldn’t upload the files [Try again]"]],
    ["a command that was refused", { staging: staged([], "No such command") }, ["Not sent. No such command"]],
    ["a file that was not taken", { staging: staged(["a.txt"], '"b.txt" is empty, skipped', "skipped") }, ['"b.txt" is empty, skipped']],
    ["a computer that did not answer", { pending: [unsent()] }, ["Not sent, Tokyo didn’t answer [Try again]"]],
    ["a file that is gone", { pending: [unsent({ failure: "attachments_missing", attachments: [makeAttachment({ name: "a.txt" })] })] }, ["Not sent, a.txt was moved or deleted [Choose again]"]],
    ["a refused message", { pending: [unsent({ failure: "rejected", reason: { text: "Too many files", raw: "400" } })] }, ["Not sent. Too many files"]],
    ["a message that is on its way", { pending: [unsent({ phase: "sending" })] }, []],
    ["what failed around the conversation", { outside: noticeOf({ id: "stop", text: "Couldn’t stop it", action: { label: "Try again", run: vi.fn() }, onDismiss: vi.fn() }) }, ["Couldn’t stop it [Try again]"]],
  ])("%s", (_, facts, lines) => expect(linesOf(facts)).toEqual(lines));

  it("keeps a message that is sent again, with its button at work", () => {
    const [item] = edgeItems(factsOf({ pending: [unsent({ phase: "sending" })], retrying: new Set(["c1"]) }));
    expect(item).toMatchObject({ id: "unsent:c1", action: { label: "Try again", busy: true } });
  });

  it("puts what failed first, with the latest message in front, and what waits last in the order it was given", () => {
    const ids = edgeItems(factsOf({ pending: [unsent(), unsent({ clientId: "c2" })], stop: { failed: true, onStop: vi.fn() }, cards: [waits("a"), waits("b"), waits("c", true)] })).map(({ id }) => id);
    expect(ids).toEqual(["card:c", "unsent:c2", "unsent:c1", "stop", "card:a", "card:b"]);
  });
});

describe("which one is shown", () => {
  const item = (id: string, isOwn = true): EdgeItem => ({ id, text: id, isOwn });
  const shownAfter = (...steps: EdgeItem[][]) => steps.reduce((state, items) => nextEdge(state, items), EMPTY_EDGE).shown;

  it("gives a free place to the wanted one, and to the first one without it", () => {
    const items = [item("a", false), item("b", false)];
    expect([null, "b", "gone"].map((wanted) => nextEdge(EMPTY_EDGE, items, wanted).shown)).toEqual(["a", "b", "a"]);
    expect(nextEdge(nextEdge(EMPTY_EDGE, items), items, "b").shown).toBe("a");
  });

  it("keeps the one that is there until it is over", () => {
    expect(shownAfter([item("waiting", false)], [item("news", false), item("waiting", false)])).toBe("waiting");
    expect(shownAfter([item("a"), item("b")], [item("b")])).toBe("b");
    expect(shownAfter([item("a")], [])).toBeNull();
  });

  it("gives the place to something that you just did and that failed", () => {
    expect(shownAfter([item("waiting", false)], [item("stop"), item("waiting", false)])).toBe("stop");
    expect(shownAfter([item("a")], [item("b"), item("a")])).toBe("b");
  });

  it("gives a card the place again each time its answer fails, and leaves it there when the failure is taken away", () => {
    const other = item("other");
    const failed = nextEdge(nextEdge(EMPTY_EDGE, [other, item("card", false)]), [item("card"), other]);
    expect(failed.shown).toBe("card");
    const back = nextEdge(failed, [other, item("first", false), item("card", false)]);
    expect(back.shown).toBe("card");
    expect(nextEdge(showEdge(back, "other"), [item("card"), other]).shown).toBe("card");
  });

  it("does not show a folded one again until it happens again", () => {
    const items = [item("a"), item("b")];
    const folded = nextEdge(foldEdge(nextEdge(EMPTY_EDGE, items), "a"), items);
    expect(folded.shown).toBe("b");
    expect(nextEdge(folded, [item("a")]).shown).toBeNull();
    expect(nextEdge(nextEdge(folded, []), [item("a")]).shown).toBe("a");
  });

  it("gives a card its place back from a sentence that took it, rather than to the first one", () => {
    const card = (id: string): EdgeEntry => ({ id, isOwn: false, card: {} });
    const cards = [card("first"), card("second")];
    const onSecond = nextEdge(showEdge(nextEdge(EMPTY_EDGE, cards), "second"), cards);
    const covered = nextEdge(onSecond, [item("long"), ...cards]);
    expect([covered.shown, covered.card]).toEqual(["long", "second"]);
    expect(nextEdge(covered, cards).shown).toBe("second");
    expect(nextEdge(covered, [card("first")]).shown).toBe("first");
  });

  it("settles, so that a render can ask for it", () => {
    const items = [item("a"), item("waiting", false)];
    const settled = nextEdge(EMPTY_EDGE, items);
    expect(nextEdge(settled, items)).toBe(settled);
  });
});
