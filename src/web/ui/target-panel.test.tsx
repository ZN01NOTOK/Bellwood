import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createRef, useState } from "react";
import { expect, it, vi } from "vitest";
import { TargetMessageBox, TargetModelButton, TargetSendButton } from "../components/Composer.tsx";
import { AreaRoot } from "./area.tsx";
import { Question } from "./question.tsx";
import { TargetTextarea } from "./input.tsx";
import { MenuChoice, MenuItem, MenuLine } from "./menu.tsx";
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

it("keeps the title plain without a press or a menu", () => {
  const { rerender } = render(<TargetPanel title="Work">Body</TargetPanel>);
  const heading = screen.getByRole("heading", { level: 2, name: "Work" });
  const plain = heading.innerHTML;
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  rerender(<TargetPanel title="Work" titleMenu={false}>Body</TargetPanel>);
  expect(heading.innerHTML).toBe(plain);
  rerender(<TargetPanel title="Work" onTitle={undefined}>Body</TargetPanel>);
  expect(heading.innerHTML).toBe(plain);
});

it("opens another place from the title with a pointer, Enter and Space, once each", async () => {
  const open = vi.fn();
  const long = "a-project-name-without-a-single-space-".repeat(6);
  render(<TargetPanel place="chat" title={long} state="working" onTitle={open}>Body</TargetPanel>);
  const heading = screen.getByRole("heading", { level: 2 });
  const title = within(heading).getByRole("button", { name: new RegExp(`^Working ?${long}$`) });
  expect(title).not.toHaveAttribute("aria-haspopup");
  expect(heading).toHaveAttribute("title", long);
  expect(within(title).getByText(long)).toHaveClass("t-button-text");
  await userEvent.click(title);
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard(" ");
  expect(open).toHaveBeenCalledTimes(3);
  expect(title).toHaveFocus();
});

function SideChats({ onNew }: { onNew: () => void }) {
  const [at, setAt] = useState("Rate limits");
  const rows = (
    <>
      {["Rate limits", "Refund rules"].map((name) => <MenuChoice key={name} name={name} checked={name === at} onSelect={() => setAt(name)} />)}
      <MenuLine />
      <MenuItem name="New side chat" onSelect={onNew} />
    </>
  );
  return <AreaRoot area="workbench"><TargetPanel title={at} titleMenu={rows} onClose={() => {}}>Body</TargetPanel></AreaRoot>;
}

it.each(["{Enter}", " ", "{ArrowDown}"])("opens the menu of the title with %j, closes it with Escape and gives the focus back", async (key) => {
  const onNew = vi.fn();
  render(<SideChats onNew={onNew} />);
  const title = within(screen.getByRole("heading", { level: 2 })).getByRole("button", { name: "Rate limits" });
  expect(title).toHaveAttribute("aria-haspopup", "menu");
  expect(title).toHaveAttribute("aria-expanded", "false");
  title.focus();
  await userEvent.keyboard(key);
  const menu = screen.getByRole("menu", { name: "Rate limits" });
  expect(menu).toHaveAttribute("data-area", "workbench");
  expect(title).toHaveAttribute("aria-expanded", "true");
  expect(within(menu).getByRole("menuitemradio", { name: "Rate limits" })).toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{Escape}");
  expect(menu).not.toBeInTheDocument();
  expect(title).toHaveFocus();
  expect(title).toHaveAttribute("aria-expanded", "false");
  expect(onNew).not.toHaveBeenCalled();
});

it("gives the focus back to the title after a pick that renames it", async () => {
  const onNew = vi.fn();
  render(<SideChats onNew={onNew} />);
  const title = screen.getByRole("button", { name: "Rate limits" });
  title.focus();
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("{Home}{ArrowDown}{Enter}");
  expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Refund rules" })).toBe(title);
  expect(screen.getByRole("region", { name: "Refund rules" })).toContainElement(title);
  expect(title).toHaveFocus();
  await userEvent.click(title);
  await userEvent.click(screen.getByRole("menuitem", { name: "New side chat" }));
  expect(onNew).toHaveBeenCalledTimes(1);
  expect(title).toHaveFocus();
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
