import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createRef } from "react";
import { expect, it, vi } from "vitest";
import { TargetMessageBox, TargetModelButton, TargetSendButton } from "../components/Composer.tsx";
import { Question } from "./question.tsx";
import { TargetTextarea } from "./input.tsx";
import { TargetPanel } from "./panel.tsx";
import { TargetOwnMessage } from "./prose.tsx";
import { StepLines } from "./row.tsx";
import { Strip } from "./strip.tsx";
import { Toast, ToastPlace } from "./toast.tsx";

it("names a panel by its title, goes back, closes, and gives its scroller to a list", async () => {
  const back = vi.fn();
  const close = vi.fn();
  const body = createRef<HTMLDivElement>();
  render(
    <TargetPanel title="Refund rules" state="working" mode="virtual" bodyRef={body} onBack={back} backLabel="Back to Work" onClose={close} strip={<Strip>Couldn’t load the rest</Strip>} foot={<p>Foot</p>}>
      <StepLines steps={[{ text: "Read retry.ts" }, { text: "pnpm test", code: true }]} />
    </TargetPanel>,
  );
  const panel = screen.getByRole("region", { name: "Refund rules" });
  expect(within(panel).getByRole("heading", { level: 2 })).toHaveTextContent("Refund rules");
  expect(within(panel).getByRole("img", { name: "Working" })).toBeInTheDocument();
  await userEvent.click(within(panel).getByRole("button", { name: "Back to Work" }));
  await userEvent.click(within(panel).getByRole("button", { name: "Close" }));
  expect([back.mock.calls.length, close.mock.calls.length]).toEqual([1, 1]);
  expect(within(body.current!).getAllByRole("listitem")).toHaveLength(2);
  expect(body.current).not.toContainElement(screen.getByRole("alert"));
});

it("puts a question on the edge of the message box and leaves the focus in the text", async () => {
  const box = (asks: boolean) => (
    <TargetMessageBox
      {...(asks ? { question: <Question id="q1" text="Ship it?" answers={["Yes", "Not yet"]} onAnswer={() => {}} /> } : {})}
      editor={<TargetTextarea aria-label="Message" />}
      actions={<><TargetModelButton aria-haspopup="menu">Opus High</TargetModelButton><TargetSendButton disabled onClick={() => {}} /></>}
    />
  );
  const { rerender } = render(box(false));
  const text = screen.getByRole("textbox", { name: "Message" });
  await userEvent.type(text, "Half a sen");
  rerender(box(true));
  expect(screen.getByRole("group", { name: "Question" })).toBeInTheDocument();
  expect(text).toHaveFocus();
  expect(text).toHaveValue("Half a sen");
  expect(screen.getByRole("button", { name: "Opus High" })).toHaveAttribute("aria-haspopup", "menu");
});

it("keeps a toast out of the way and your own lines as you wrote them", () => {
  render(<><ToastPlace><Toast id="t" kind="done">Saved</Toast></ToastPlace><TargetOwnMessage waiting>{"one\ntwo"}</TargetOwnMessage></>);
  expect(screen.getByRole("status").parentElement).toHaveClass("t-toast-place");
  expect(document.querySelector("[data-waiting]")!.textContent).toBe("one\ntwo");
});
