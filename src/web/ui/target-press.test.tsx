import { act, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bundledModelCatalog, type AgentSetting } from "../../shared/index.ts";
import { ModelPicker } from "../components/ModelPicker.tsx";
import { TargetSettingsRow, type TargetRowQuestion } from "../components/SettingsList.tsx";
import { MAX_PENDING_POINTERS, SETTLE_MS } from "../limits.ts";
import { Confirm } from "./confirm.tsx";
import { Question } from "./question.tsx";
import { PermissionStrip, Strip } from "./strip.tsx";
import { Toast } from "./toast.tsx";

const LONG = SETTLE_MS * 2;
const pass = (ms: number) => act(() => {
  vi.advanceTimersByTime(ms);
});
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const down = (name: string | RegExp, init: object = {}) => fireEvent.pointerDown(button(name), { button: 0, pointerType: "mouse", isPrimary: true, ...init });
/** What a mouse or a finger ends with. */
const up = (name: string | RegExp) => fireEvent.click(button(name), { detail: 1 });
const mouse = { pointerId: 1, pointerType: "mouse" };
const pen = { pointerId: 2, pointerType: "pen" };
const click = (name: string | RegExp, pointer: typeof mouse) =>
  fireEvent(button(name), new PointerEvent("click", { ...pointer, detail: 1, bubbles: true }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"], now: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

it.each([
  { name: /One minute/, view: (run: () => void) => <Question id="q" text="How long?" answers={["One minute"]} onAnswer={run} /> },
  { name: "Allow", view: (run: () => void) => <PermissionStrip id="p" allow={{ label: "Allow", onClick: run }}>Run?</PermissionStrip> },
  { name: "Dismiss", view: (run: () => void) => <Strip id="s" onDismiss={run}>Failed</Strip> },
  { name: "Retry", view: (run: () => void) => <Strip id="s" action={{ label: "Retry", onClick: run }}>Failed</Strip> },
  { name: "Sign out", view: (run: () => void) => <TargetSettingsRow label="Account" question={{ id: "sign-out:a", text: "Sign out?", verb: "Sign out", onConfirm: run, onCancel: vi.fn() }} /> },
].flatMap((part) => [0, 1].map((pointerId) => ({ ...part, pointerId }))))("does not let an early mouse click spend a later pen or Space press on $name, with the mouse as pointer $pointerId", ({ name, view, pointerId }) => {
  const mouse = { pointerId, pointerType: "mouse" };
  const run = vi.fn();
  const { unmount } = render(view(run));
  down(name, mouse);
  pass(LONG);
  down(name, pen);
  click(name, mouse);
  expect(run).not.toHaveBeenCalled();
  click(name, pen);
  click(name, pen);
  expect(run).toHaveBeenCalledTimes(1);
  unmount();
  render(view(run));
  down(name, mouse);
  pass(LONG);
  fireEvent.keyDown(button(name), { key: " " });
  click(name, mouse);
  expect(run).toHaveBeenCalledTimes(1);
  expect(fireEvent.keyUp(button(name), { key: " " })).toBe(true);
  fireEvent.click(button(name), { detail: 0 });
  expect(run).toHaveBeenCalledTimes(2);
});

describe("a question judges a press by where and when it began", () => {
  const answer = vi.fn();
  const ask = (id = "q1", answers = ["One minute", "Ten minutes"]) => <Question id={id} text="How long is it cached?" answers={answers} onAnswer={answer} />;
  beforeEach(() => answer.mockClear());

  it("drops abandoned presses without authorizing an unrelated release", () => {
    render(ask());
    pass(LONG);
    for (let pointerId = 1; pointerId <= MAX_PENDING_POINTERS + 1; pointerId++) down(/One minute/, { pointerId });
    up(/One minute/);
    click(/One minute/, mouse);
    expect(answer).not.toHaveBeenCalled();
    click(/One minute/, { ...mouse, pointerId: MAX_PENDING_POINTERS + 1 });
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a held Space across questions, even after the new one settles", () => {
    const { rerender } = render(ask());
    pass(LONG);
    fireEvent.keyDown(button(/One minute/), { key: " " });
    rerender(ask("q2"));
    pass(LONG);
    expect(fireEvent.keyDown(button(/One minute/), { key: " ", repeat: true })).toBe(false);
    fireEvent.keyUp(button(/One minute/), { key: " " });
    fireEvent.click(button(/One minute/));
    expect(answer).not.toHaveBeenCalled();
    fireEvent.keyDown(button(/One minute/), { key: " " });
    fireEvent.keyUp(button(/One minute/), { key: " " });
    fireEvent.click(button(/One minute/));
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("matches the pointer id even within one device type and cancels only that pointer", () => {
    render(ask());
    pass(LONG);
    const touch = { pointerType: "touch", pointerId: 3 };
    down(/One minute/, touch);
    click(/One minute/, { ...touch, pointerId: 4 });
    expect(answer).not.toHaveBeenCalled();
    down(/Ten minutes/, pen);
    fireEvent.pointerCancel(button(/One minute/), touch);
    click(/One minute/, touch);
    click(/Ten minutes/, pen);
    expect(answer).toHaveBeenCalledExactlyOnceWith("Ten minutes");
  });

  it("uses the pointer released for a browser click without a pointer id", () => {
    render(ask());
    down(/One minute/, mouse);
    pass(LONG);
    down(/One minute/, pen);
    fireEvent.pointerUp(button(/One minute/), mouse);
    up(/One minute/);
    expect(answer).not.toHaveBeenCalled();
    fireEvent.pointerUp(button(/One minute/), pen);
    up(/One minute/);
    expect(answer).toHaveBeenCalledExactlyOnceWith("One minute");
  });

  it("never lends a released touch to another finger, a bare mouse click or a replay", () => {
    render(ask());
    pass(LONG);
    const primary = { pointerType: "touch", pointerId: 7 };
    const other = { pointerType: "touch", pointerId: 9, isPrimary: false };
    down(/One minute/, primary);
    down(/One minute/, other);
    fireEvent.pointerUp(button(/One minute/), other);
    fireEvent.pointerUp(button(/One minute/), primary);
    click(/One minute/, other);
    click(/One minute/, mouse);
    expect(answer).not.toHaveBeenCalled();
    click(/One minute/, primary);
    click(/One minute/, primary);
    click(/One minute/, mouse);
    expect(answer).toHaveBeenCalledExactlyOnceWith("One minute");
  });

  it("takes a press that began after half a second, however long it lasts", () => {
    render(ask());
    pass(SETTLE_MS);
    down(/One minute/);
    pass(LONG);
    up(/One minute/);
    expect(answer).toHaveBeenCalledExactlyOnceWith("One minute");
  });

  it.each([40, SETTLE_MS - 1])("ignores a press that began %i ms after the question came, even when it is held", (began) => {
    render(ask());
    pass(began);
    down(/One minute/);
    pass(LONG);
    up(/One minute/);
    expect(answer).not.toHaveBeenCalled();
  });

  it("ignores a press that began on the question before, with the same words under the pointer", () => {
    const { rerender } = render(ask());
    pass(LONG);
    down(/One minute/);
    rerender(ask("q2"));
    pass(LONG);
    up(/One minute/);
    expect(answer).not.toHaveBeenCalled();
  });

  it("ignores a press that began on another answer or outside the question", () => {
    render(<><button type="button">Outside</button>{ask()}</>);
    pass(LONG);
    down(/One minute/);
    up(/Ten minutes/);
    down("Outside");
    up(/Ten minutes/);
    expect(answer).not.toHaveBeenCalled();
  });

  it("ignores a press that the browser took over for a scroll, and other buttons of the mouse", () => {
    render(ask());
    pass(LONG);
    down(/One minute/, { pointerType: "touch" });
    fireEvent.pointerCancel(button(/One minute/));
    up(/One minute/);
    down(/One minute/, { button: 2 });
    up(/One minute/);
    expect(answer).not.toHaveBeenCalled();
  });

  it("takes one press of Enter and none of its repeats", () => {
    const { rerender } = render(ask());
    pass(LONG);
    fireEvent.keyDown(button(/One minute/), { key: "Enter" });
    fireEvent.click(button(/One minute/), { detail: 0 });
    expect(answer).toHaveBeenCalledTimes(1);
    rerender(ask("q2"));
    pass(LONG);
    expect(fireEvent.keyDown(button(/One minute/), { key: "Enter", repeat: true })).toBe(false);
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("does not let Space go up on an answer when it went down before the answer had the focus", () => {
    render(ask());
    pass(LONG);
    expect(fireEvent.keyUp(button(/One minute/), { key: " " })).toBe(false);
    fireEvent.keyDown(button(/One minute/), { key: " " });
    expect(fireEvent.keyUp(button(/One minute/), { key: " " })).toBe(true);
  });

  it("takes a click from assistive technology, which has no press of its own", () => {
    render(ask());
    fireEvent.click(button(/One minute/));
    expect(answer).not.toHaveBeenCalled();
    pass(SETTLE_MS);
    fireEvent.click(button(/One minute/));
    expect(answer).toHaveBeenCalledTimes(1);
  });
});

describe("a strip and a permission use the same rule", () => {
  it("does not dismiss the notice that took the place of another one", () => {
    const close = vi.fn();
    const strip = (id: string, text: string) => <Strip id={id} onDismiss={close}>{text}</Strip>;
    const { rerender } = render(strip("send-1", "Not sent"));
    pass(LONG);
    down("Dismiss");
    rerender(strip("sign-in", "Claude Code is signed out"));
    up("Dismiss");
    pass(40);
    down("Dismiss");
    up("Dismiss");
    expect(close).not.toHaveBeenCalled();
    pass(SETTLE_MS);
    down("Dismiss");
    up("Dismiss");
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("starts again when the action of the same notice changes", () => {
    const run = vi.fn();
    const strip = (label: string) => <Strip id="work-1" action={{ label, onClick: run }}>Codex stopped</Strip>;
    const { rerender } = render(strip("Continue"));
    pass(LONG);
    rerender(strip("Start over"));
    down("Start over");
    up("Start over");
    expect(run).not.toHaveBeenCalled();
  });

  it("neither allows nor denies the next request with a press meant for the last one", () => {
    const allow = vi.fn();
    const deny = vi.fn();
    const strip = (id: string) => <PermissionStrip id={id} deny={{ label: "Deny", onClick: deny }} allow={{ label: "Allow", onClick: allow }}>Run a command?</PermissionStrip>;
    const { rerender } = render(strip("p1"));
    pass(LONG);
    down("Allow");
    rerender(strip("p2"));
    pass(LONG);
    up("Allow");
    rerender(strip("p3"));
    down("Deny");
    pass(LONG);
    up("Deny");
    expect([allow.mock.calls.length, deny.mock.calls.length]).toEqual([0, 0]);
    down("Deny");
    up("Deny");
    down("Allow");
    up("Allow");
    expect([allow.mock.calls.length, deny.mock.calls.length]).toEqual([1, 1]);
  });
});

const holds = {
  mouse: { start: (name: string) => down(name), end: up },
  Space: {
    start: (name: string) => fireEvent.keyDown(button(name), { key: " " }),
    end: (name: string) => {
      if (fireEvent.keyUp(button(name), { key: " " })) fireEvent.click(button(name), { detail: 0 });
    },
  },
};

describe("folding a question and going to another one follow the same rule as its answers", () => {
  const did = vi.fn();
  const ask = (id = "a", at = 2, of = 4) => (
    <Question id={id} text="Which one?" answers={["OK"]} onAnswer={() => did(id, "answer")} onFold={() => did(id, "fold")} pages={{ at, of, onGo: (to) => did(id, to) }} />
  );
  const buttons = [{ name: "Not now", does: "fold" }, { name: "Previous question", does: 1 }, { name: "Next question", does: 3 }];
  const cases = buttons.flatMap((one) => (["mouse", "Space"] as const).map((hold) => ({ ...one, hold })));
  beforeEach(() => did.mockClear());

  it.each(cases)("does not give a $hold held on $name to the next question", ({ name, does, hold }) => {
    const { start, end } = holds[hold];
    const { rerender } = render(ask());
    pass(LONG);
    start(name);
    rerender(ask("b"));
    pass(LONG);
    end(name);
    expect(did).not.toHaveBeenCalled();
    start(name);
    end(name);
    expect(did).toHaveBeenCalledExactlyOnceWith("b", does);
  });

  it.each(cases)("takes no $hold that began in the first half second on $name, and keeps the time through a render", ({ name, does, hold }) => {
    const { start, end } = holds[hold];
    const { rerender } = render(ask());
    pass(SETTLE_MS - 1);
    start(name);
    pass(LONG);
    end(name);
    expect(did).not.toHaveBeenCalled();
    rerender(ask("b"));
    pass(SETTLE_MS - 1);
    rerender(ask("b"));
    pass(1);
    start(name);
    rerender(ask("b"));
    end(name);
    expect(did).toHaveBeenCalledExactlyOnceWith("b", does);
  });

  it.each([
    { what: "the question moved in the list", at: 3, of: 4, next: 4 },
    { what: "the list has another length", at: 2, of: 5, next: 3 },
  ])("drops a held page press when $what, and keeps the held answer", ({ at, of, next }) => {
    const { rerender } = render(ask());
    pass(LONG);
    down("Next question", { pointerId: 1 });
    down(/OK/, { pointerId: 2 });
    rerender(ask("a", at, of));
    click("Next question", mouse);
    expect(did).not.toHaveBeenCalled();
    click(/OK/, pen);
    expect(did).toHaveBeenCalledExactlyOnceWith("a", "answer");
    down("Next question");
    up("Next question");
    expect(did).toHaveBeenCalledTimes(1);
    pass(SETTLE_MS);
    down("Next question");
    up("Next question");
    expect(did).toHaveBeenLastCalledWith("a", next);
  });

  it("does not use a press that began while there was nowhere to go", () => {
    const { rerender } = render(ask("a", 1, 2));
    pass(LONG);
    down("Previous question");
    rerender(ask("a", 2, 2));
    pass(LONG);
    up("Previous question");
    expect(did).not.toHaveBeenCalled();
    expect(button("Next question")).toBeDisabled();
  });

  it("goes one question for a held Enter", () => {
    const { rerender } = render(ask());
    pass(LONG);
    fireEvent.keyDown(button("Next question"), { key: "Enter" });
    fireEvent.click(button("Next question"), { detail: 0 });
    rerender(ask("b", 3));
    pass(LONG);
    expect(fireEvent.keyDown(button("Next question"), { key: "Enter", repeat: true })).toBe(false);
    expect(did.mock.calls).toEqual([["a", 3]]);
  });

  it("folds at once on Escape, but not the next question while the key is still down or was pressed before it came", () => {
    const outside = vi.fn();
    const inside = (id: string) => <div onKeyDown={outside}>{ask(id)}</div>;
    const { rerender } = render(inside("a"));
    fireEvent.keyDown(button("Not now"), { key: "Escape" });
    expect(did).toHaveBeenCalledExactlyOnceWith("a", "fold");
    pass(LONG);
    rerender(inside("b"));
    fireEvent.keyDown(button("Not now"), { key: "Escape", repeat: true });
    const early = createEvent.keyDown(button("Not now"), { key: "Escape" });
    Object.defineProperty(early, "timeStamp", { value: LONG - 1 });
    fireEvent(button("Not now"), early);
    expect(did).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(button("Not now"), { key: "Escape" });
    expect(did).toHaveBeenLastCalledWith("b", "fold");
    expect(outside).not.toHaveBeenCalled();
  });
});

describe("a question in a settings row belongs to one operation on one subject", () => {
  const ran = vi.fn();
  const left = vi.fn();
  // Every render brings new callbacks, as a page does.
  const row = (id: string, more: Partial<TargetRowQuestion> = {}) => (
    <TargetSettingsRow label="Account" question={{ id, text: "Continue?", verb: "Sign out", onConfirm: () => ran(id), onCancel: () => left(id), ...more }} />
  );
  beforeEach(() => {
    ran.mockClear();
    left.mockClear();
  });

  it.each([
    { hold: "mouse", what: "another account with the same words", id: "sign-out:b", verb: "Sign out" },
    { hold: "mouse", what: "another verb for the same account", id: "sign-out:a", verb: "Disconnect" },
    { hold: "Space", what: "another account with the same words", id: "sign-out:b", verb: "Sign out" },
    { hold: "Space", what: "another verb for the same account", id: "sign-out:a", verb: "Disconnect" },
  ] as const)("does not give a held $hold to $what", ({ hold, id, verb }) => {
    const { start, end } = holds[hold];
    const { rerender } = render(row("sign-out:a"));
    pass(LONG);
    start("Sign out");
    rerender(row(id, { verb }));
    pass(LONG);
    end(verb);
    expect(ran).not.toHaveBeenCalled();
    start(verb);
    end(verb);
    expect(ran).toHaveBeenCalledExactlyOnceWith(id);
    start("Cancel");
    rerender(row("sign-out:c"));
    pass(LONG);
    end("Cancel");
    expect(left).not.toHaveBeenCalled();
  });

  it.each(["mouse", "Space"] as const)("keeps a held %s and the time already waited when the page only renders again", (hold) => {
    const { start, end } = holds[hold];
    const { rerender } = render(row("sign-out:a"));
    pass(SETTLE_MS - 1);
    rerender(row("sign-out:a"));
    pass(1);
    start("Sign out");
    rerender(row("sign-out:a"));
    end("Sign out");
    expect(ran).toHaveBeenCalledExactlyOnceWith("sign-out:a");
  });

  it("asks again after Cancel with a new half second, and takes no repeat of a held Enter", () => {
    const { rerender } = render(row("sign-out:a"));
    pass(LONG);
    down("Sign out");
    rerender(<TargetSettingsRow label="Account" />);
    rerender(row("sign-out:a"));
    up("Sign out");
    pass(LONG);
    expect(fireEvent.keyDown(button("Sign out"), { key: "Enter", repeat: true })).toBe(false);
    expect(ran).not.toHaveBeenCalled();
  });

  it("tries the same operation again only with a press that began after it failed", () => {
    const { rerender } = render(row("sign-out:a"));
    pass(LONG);
    down("Sign out");
    up("Sign out");
    rerender(row("sign-out:a", { busy: true }));
    down("Sign out");
    rerender(row("sign-out:a", { busy: false }));
    up("Sign out");
    expect(ran).toHaveBeenCalledTimes(1);
    down("Sign out");
    up("Sign out");
    expect(ran).toHaveBeenCalledTimes(2);
  });

  it("cannot be asked without saying which one it is", () => {
    // @ts-expect-error a question without an id
    const question: TargetRowQuestion = { text: "Sign out?", verb: "Sign out", onConfirm: ran, onCancel: left };
    expect(question).not.toHaveProperty("id");
  });
});

interface Shown {
  verb?: string;
  busy?: boolean;
  error?: string;
}

describe("a confirmation and a toast belong to one operation on one subject, without a wait of their own", () => {
  const ran = vi.fn();
  const left = vi.fn();
  const toggled = vi.fn();
  // Every render brings new callbacks, as a page does.
  const parts = {
    confirm: (id: string, { verb = "Sign out", busy = false, error }: Shown = {}) => (
      <Confirm id={id} open verb={verb} busy={busy} {...(error ? { error } : {})} option={{ label: "Also delete the branch", checked: false, onChange: () => toggled(id) }} onConfirm={() => ran(id)} onClose={() => left(id)}>Continue?</Confirm>
    ),
    toast: (id: string, { verb = "Sign out", busy = false }: Shown = {}) => <Toast id={id} kind="error" action={{ label: verb, busy, onClick: () => ran(id) }} onDismiss={() => left(id)}>Not sent</Toast>,
  };
  const cases = (["confirm", "toast"] as const).flatMap((part) => (["mouse", "Space"] as const).map((hold) => ({ part, hold, out: part === "confirm" ? "Cancel" : "Dismiss" })));
  beforeEach(() => {
    for (const spy of [ran, left, toggled]) spy.mockClear();
  });

  it.each(cases)("does not give a $hold held on a $part to another subject or verb", ({ part, hold, out }) => {
    const { start, end } = holds[hold];
    const show = parts[part];
    const { rerender } = render(show("a"));
    for (const [id, verb] of [["b", "Sign out"], ["b", "Disconnect"], ["a", "Disconnect"]] as const) {
      rerender(show("a"));
      start("Sign out");
      rerender(show(id, { verb }));
      end(verb);
      rerender(show("a"));
      start(out);
      rerender(show(id, { verb }));
      end(out);
      expect([ran.mock.calls, left.mock.calls]).toEqual([[], []]);
      start(verb);
      end(verb);
      expect(ran).toHaveBeenCalledExactlyOnceWith(id);
      ran.mockClear();
    }
  });

  it.each(cases)("still takes a $hold held on a $part that is only rendered again, with the newest callback", ({ part, hold, out }) => {
    const { start, end } = holds[hold];
    const show = parts[part];
    const { rerender } = render(show("a"));
    const shown = button("Sign out");
    start("Sign out");
    rerender(show("a"));
    end("Sign out");
    start(out);
    rerender(show("a"));
    end(out);
    expect([ran.mock.calls, left.mock.calls]).toEqual([[["a"]], [["a"]]]);
    expect(button("Sign out")).toBe(shown);
  });

  it.each(["confirm", "toast"] as const)("takes no click on a %s that waited behind the change, and no repeat of a held Enter", (part) => {
    const show = parts[part];
    const { rerender } = render(show("a"));
    pass(LONG);
    rerender(show("b"));
    const early = createEvent.pointerDown(button("Sign out"), { button: 0, pointerType: "mouse", isPrimary: true });
    Object.defineProperty(early, "timeStamp", { value: LONG - 1 });
    fireEvent(button("Sign out"), early);
    up("Sign out");
    expect(fireEvent.keyDown(button("Sign out"), { key: "Enter", repeat: true })).toBe(false);
    expect(ran).not.toHaveBeenCalled();
    down("Sign out");
    up("Sign out");
    expect(ran).toHaveBeenCalledExactlyOnceWith("b");
  });

  it.each(["confirm", "toast"] as const)("tries the same %s again only with a press that began after it failed", (part) => {
    const show = parts[part];
    const verb = part === "confirm" ? "Try again" : "Sign out";
    const { rerender } = render(show("a"));
    rerender(show("a", { busy: true }));
    down("Sign out");
    rerender(show("a", { error: "Not signed out" }));
    up(verb);
    expect(ran).not.toHaveBeenCalled();
    down(verb);
    up(verb);
    expect(ran).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("guards the choice that goes with a confirmation as well", () => {
    const { rerender } = render(parts.confirm("a"));
    const choice = () => screen.getByRole("switch");
    fireEvent.pointerDown(choice(), { button: 0, pointerType: "mouse", isPrimary: true });
    rerender(parts.confirm("b"));
    fireEvent.click(choice(), { detail: 1 });
    expect(toggled).not.toHaveBeenCalled();
    fireEvent.pointerDown(choice(), { button: 0, pointerType: "mouse", isPrimary: true });
    fireEvent.click(choice(), { detail: 1 });
    expect(toggled).toHaveBeenCalledExactlyOnceWith("b");
  });

  it("starts the next confirmation on the way out, and leaves the focus alone in the same one", () => {
    const { rerender } = render(parts.confirm("a"));
    act(() => button("Sign out").focus());
    rerender(parts.confirm("a", { busy: true }));
    rerender(parts.confirm("a", { error: "Not signed out" }));
    expect(button("Try again")).toHaveFocus();
    rerender(parts.confirm("b"));
    expect(button("Cancel")).toHaveFocus();
  });

  it("closes a confirmation only with an Escape or a press outside that began on it", () => {
    const { rerender } = render(parts.confirm("a"));
    pass(LONG);
    const scrim = document.querySelector(".t-scrim")!;
    fireEvent.pointerDown(scrim, { button: 0, pointerType: "mouse" });
    pass(LONG);
    rerender(parts.confirm("b"));
    fireEvent.click(scrim);
    fireEvent.keyDown(button("Cancel"), { key: "Escape", repeat: true });
    expect(left).not.toHaveBeenCalled();
    fireEvent.pointerDown(scrim, { button: 0, pointerType: "mouse" });
    fireEvent.click(scrim);
    fireEvent.keyDown(button("Cancel"), { key: "Escape" });
    expect(left.mock.calls).toEqual([["b"], ["b"]]);
  });
});

it("does not give a finger that is still down on the model picker to the next conversation", () => {
  const value: AgentSetting = { vendor: "claude", model: null, effort: null };
  const signIn = vi.fn();
  const catalogs = [{ ...bundledModelCatalog("claude"), availability: "signed_out" as const }];
  const picker = (id: string) => <ModelPicker id={id} open trigger={<button type="button">Model</button>} onOpenChange={() => {}} value={value} catalogs={catalogs} onSave={async () => {}} onSignIn={() => signIn(id)} />;
  const { rerender } = render(picker("w1"));
  down("Sign in", { pointerType: "touch" });
  rerender(picker("w2"));
  up("Sign in");
  expect(signIn).not.toHaveBeenCalled();
  down("Sign in", { pointerType: "touch" });
  up("Sign in");
  expect(signIn).toHaveBeenCalledExactlyOnceWith("w2");
});

it("cannot show a confirmation, a toast or a model picker without saying whose it is", () => {
  const nothing = () => {};
  const parts = [
    // @ts-expect-error a confirmation without an id
    <Confirm key="confirm" open verb="Sign out" onConfirm={nothing} onClose={nothing}>Continue?</Confirm>,
    // @ts-expect-error a toast without an id
    <Toast key="toast" kind="done">Saved</Toast>,
    // @ts-expect-error a model picker without an id
    <ModelPicker key="picker" open trigger={<button type="button">Model</button>} onOpenChange={nothing} value={null} catalogs={[]} onSave={async () => {}} />,
  ];
  for (const part of parts) expect(part.props).not.toHaveProperty("id");
});
