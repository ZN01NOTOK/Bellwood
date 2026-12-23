import { act, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSetting, AgentVendor, ModelCatalog } from "../../shared/index.ts";
import { Chip } from "../ui/chip.tsx";
import { ModelPicker, type ModelPickerProps } from "./ModelPicker.tsx";

const catalog = (vendor: AgentVendor, label: string, models: readonly string[], more: Partial<ModelCatalog> = {}): ModelCatalog => ({
  vendor,
  label,
  source: "vendor",
  availability: "available",
  models: models.map((id) => ({ id, label: id, description: null, efforts: null })),
  defaultEfforts: null,
  defaultModel: null,
  defaultModelId: null,
  efforts: ["low", "medium", "high"],
  effortLabels: { low: "Low", medium: "Medium", high: "High" },
  customModelExample: null,
  ...more,
});

const CATALOGS = [
  catalog("claude", "Claude Code", ["opus", "sonnet"], { customModelExample: "opus-next" }),
  catalog("codex", "Codex", ["sol", "astra"]),
  catalog("kimi", "Kimi Code", ["k3"], { availability: "signed_out" }),
];
const NOW: AgentSetting = { vendor: "claude", model: "opus", effort: "low" };

afterEach(() => vi.unstubAllGlobals());

function Page(props: Partial<ModelPickerProps>) {
  const [open, setOpen] = useState(false);
  return <ModelPicker id="w1" trigger={<Chip>Opus</Chip>} open={open} onOpenChange={setOpen} value={NOW} catalogs={CATALOGS} onSave={async () => {}} {...props} />;
}

async function opened(props: Partial<ModelPickerProps> = {}) {
  const save = vi.fn<ModelPickerProps["onSave"]>(async () => {});
  const view = render(<Page onSave={save} {...props} />);
  await userEvent.click(screen.getByRole("button", { name: "Opus" }));
  return { save, view };
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const choice = (name: string | RegExp) => screen.getByRole("menuitemradio", { name });

it("changes nothing until Save, and Cancel drops the draft", async () => {
  const { save } = await opened();
  expect(button("Save")).toHaveAttribute("aria-disabled", "true");
  await userEvent.click(choice("sonnet"));
  expect(save).not.toHaveBeenCalled();
  await userEvent.click(button("Cancel"));
  expect(button("Opus")).toHaveFocus();
  await userEvent.click(button("Opus"));
  expect(choice("opus")).toHaveAttribute("aria-checked", "true");
  await userEvent.click(choice("sonnet"));
  await userEvent.click(button("Save"));
  expect(save).toHaveBeenCalledExactlyOnceWith({ vendor: "claude", model: "sonnet", effort: "low" });
  await waitFor(() => expect(button("Opus")).toHaveFocus());
});

it("changes provider, model and effort with the keyboard only", async () => {
  const save = vi.fn<ModelPickerProps["onSave"]>(async () => {});
  render(<Page onSave={save} />);
  button("Opus").focus();
  await userEvent.keyboard("{Enter}");
  expect(button("Provider: Claude Code")).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(choice("Claude Code")).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  expect(button("Provider: Claude Code")).toHaveFocus();
  await userEvent.keyboard("{Enter}{ArrowDown}{Enter}");
  expect(button("Provider: Codex")).toHaveFocus();
  await userEvent.tab();
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(choice("sol")).toHaveAttribute("aria-checked", "true");
  await userEvent.tab();
  expect(screen.getByRole("slider", { name: "Effort" })).toHaveFocus();
  await userEvent.keyboard("{End}{ArrowLeft}");
  expect(screen.getByRole("slider")).toHaveAttribute("aria-valuetext", "Medium");
  await userEvent.tab();
  await userEvent.tab();
  await userEvent.keyboard("{Enter}");
  expect(save).toHaveBeenCalledExactlyOnceWith({ vendor: "codex", model: "sol", effort: "medium" });
  await waitFor(() => expect(button("Opus")).toHaveFocus());
});

it("goes back to the default effort", async () => {
  const { save } = await opened();
  await userEvent.click(screen.getByTitle("Low"));
  expect(screen.getByRole("slider")).toHaveAttribute("aria-valuenow", "0");
  await userEvent.click(button("Save"));
  expect(save).toHaveBeenCalledWith({ ...NOW, effort: null });
});

it("checks a name you write before it can be saved", async () => {
  const { save } = await opened();
  await userEvent.click(choice("Custom…"));
  const field = screen.getByRole("textbox", { name: "Model name" });
  await waitFor(() => expect(field).toHaveFocus());
  await userEvent.keyboard("my model{Enter}");
  expect(screen.getByText("A model name has no spaces")).toBeInTheDocument();
  expect(button("Save")).toHaveAttribute("aria-disabled", "true");
  expect(save).not.toHaveBeenCalled();
  await userEvent.clear(field);
  await userEvent.type(field, "my-model{Enter}");
  expect(save).toHaveBeenCalledExactlyOnceWith({ vendor: "claude", model: "my-model", effort: "low" });
});

it("offers to sign in and cannot save a provider that is signed out", async () => {
  const signIn = vi.fn();
  const { save } = await opened({ onSignIn: signIn });
  await userEvent.click(button("Provider: Claude Code"));
  await userEvent.click(choice(/Kimi Code/));
  await userEvent.click(button("Save"));
  expect(save).not.toHaveBeenCalled();
  await userEvent.click(button("Sign in"));
  expect(signIn).toHaveBeenCalledExactlyOnceWith("kimi");
});

it("does not offer a provider that is out of quota, and says until when", async () => {
  await opened({ unavailable: { codex: "Until 15:05" } });
  await userEvent.click(button("Provider: Claude Code"));
  expect(choice(/Codex/)).toHaveTextContent("Until 15:05");
  await userEvent.click(choice(/Codex/));
  expect(choice("Claude Code")).toBeInTheDocument();
});

describe("a provider that becomes unavailable while the picker is open", () => {
  const LIMIT = { claude: "Until 15:05" };
  const submit = {
    "the button": async () => {
      await userEvent.click(choice("sonnet"));
      return () => userEvent.click(button("Save"));
    },
    Enter: async () => {
      await userEvent.click(choice("Custom…"));
      const field = screen.getByRole("textbox", { name: "Model name" });
      await userEvent.type(field, "sonnet");
      return () => userEvent.type(field, "{Enter}");
    },
  };

  it.each([
    { by: "the button", when: "before" },
    { by: "the button", when: "after" },
    { by: "Enter", when: "before" },
    { by: "Enter", when: "after" },
  ] as const)("cannot be saved with $by when that happens $when you choose, says why, and can be once it is over", async ({ by, when }) => {
    const { save, view } = await opened();
    const limit = (unavailable: ModelPickerProps["unavailable"]) => view.rerender(<Page onSave={save} {...(unavailable && { unavailable })} />);
    if (when === "before") limit(LIMIT);
    const press = await submit[by]();
    if (when === "after") limit(LIMIT);
    expect(screen.getByText("Until 15:05")).toBeVisible();
    expect(button("Save")).toHaveAttribute("aria-disabled", "true");
    await press();
    expect(save).not.toHaveBeenCalled();
    limit(undefined);
    expect(screen.queryByText("Until 15:05")).not.toBeInTheDocument();
    await press();
    expect(save).toHaveBeenCalledExactlyOnceWith({ vendor: "claude", model: "sonnet", effort: "low" });
  });

  it("still lets you save another provider or Auto", async () => {
    const { save, view } = await opened({ auto: true, unavailable: LIMIT });
    expect(choice("opus")).toHaveAttribute("aria-checked", "true");
    await userEvent.click(button("Provider: Claude Code"));
    expect(screen.getAllByText("Until 15:05")).toHaveLength(1);
    await userEvent.click(choice("Codex"));
    expect(screen.queryByText("Until 15:05")).not.toBeInTheDocument();
    await userEvent.click(button("Save"));
    expect(save).toHaveBeenLastCalledWith({ vendor: "codex", model: null, effort: null });
    view.unmount();
    const auto = await opened({ auto: true, unavailable: LIMIT });
    await userEvent.click(button("Provider: Claude Code"));
    await userEvent.click(choice("Auto"));
    await userEvent.click(button("Save"));
    expect(auto.save).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("keeps the way to sign in", async () => {
    const signIn = vi.fn();
    await opened({ onSignIn: signIn, value: { vendor: "kimi", model: null, effort: null }, unavailable: { kimi: "Until 15:05" } });
    expect(screen.getByText("Until 15:05")).toBeVisible();
    await userEvent.click(button("Sign in"));
    expect(signIn).toHaveBeenCalledExactlyOnceWith("kimi");
  });
});

it("stays open while it saves and keeps your choice when that fails", async () => {
  let fail = (_reason: Error) => {};
  const save = vi.fn<ModelPickerProps["onSave"]>(() => new Promise((_, reject) => {
    fail = reject;
  }));
  await opened({ onSave: save });
  await userEvent.click(choice("sonnet"));
  await userEvent.click(button("Save"));
  await userEvent.click(button(/Save/));
  await userEvent.click(choice("opus"));
  await userEvent.keyboard("{Escape}");
  expect(save).toHaveBeenCalledTimes(1);
  expect(choice("sonnet")).toHaveAttribute("aria-checked", "true");
  fail(new Error("Could not save the model"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the model");
  expect(choice("sonnet")).toHaveAttribute("aria-checked", "true");
  await userEvent.click(button("Save"));
  expect(save).toHaveBeenCalledTimes(2);
});

describe("a picker that stays open while the page goes on to another conversation", () => {
  /** A save that ends when the test says so. */
  const slow = () => {
    const ends: Record<string, { done: () => void; fail: (reason: Error) => void }> = {};
    const calls: unknown[] = [];
    const onSave = (id: string): ModelPickerProps["onSave"] => (value) => {
      calls.push([id, value?.model]);
      return new Promise<void>((done, fail) => {
        ends[id] = { done, fail };
      });
    };
    return { calls, end: (id: string, reason?: string) => act(async () => (reason ? ends[id]!.fail(new Error(reason)) : ends[id]!.done())), props: (id: string) => ({ id, onSave: onSave(id) }) };
  };

  it.each(["floating", "on a phone"])("drops the draft and shows what the next one uses, %s", async (where) => {
    if (where === "on a phone") vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const { save, view } = await opened();
    await userEvent.click(choice("sonnet"));
    view.rerender(<Page id="w2" value={{ vendor: "codex", model: "sol", effort: null }} onSave={save} />);
    expect(choice("sol")).toHaveAttribute("aria-checked", "true");
    expect(button("Save")).toHaveAttribute("aria-disabled", "true");
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Change model" })).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    expect(save).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(button("Opus")).toHaveFocus());
  });

  it("keeps the draft and the focus when the same one is only rendered again", async () => {
    const { view } = await opened();
    await userEvent.click(choice("Custom…"));
    await userEvent.type(screen.getByRole("textbox"), "my-");
    const save = vi.fn<ModelPickerProps["onSave"]>(async () => {});
    view.rerender(<Page onSave={save} />);
    await userEvent.keyboard("model{Enter}");
    expect(save).toHaveBeenCalledExactlyOnceWith({ vendor: "claude", model: "my-model", effort: "low" });
  });

  it("leaves a save on its way with the last one, whichever ends first", async () => {
    const { calls, end, props } = slow();
    const { view } = await opened(props("w1"));
    await userEvent.click(choice("sonnet"));
    await userEvent.click(button("Save"));
    view.rerender(<Page {...props("w2")} />);
    await userEvent.click(choice("sonnet"));
    await userEvent.click(button("Save"));
    expect(calls).toEqual([["w1", "sonnet"], ["w2", "sonnet"]]);
    await end("w1");
    expect(button(/Save/)).toHaveAttribute("aria-busy", "true");
    await end("w2");
    await waitFor(() => expect(button("Opus")).toHaveFocus());
  });

  it("does not show why the last one was not saved, and is locked again only where a save is on its way", async () => {
    const { end, props } = slow();
    const { view } = await opened(props("w1"));
    await userEvent.click(choice("sonnet"));
    await userEvent.click(button("Save"));
    view.rerender(<Page {...props("w2")} />);
    await userEvent.click(screen.getByTitle("High"));
    view.rerender(<Page {...props("w1")} />);
    expect(button(/Save/)).toHaveAttribute("aria-busy", "true");
    view.rerender(<Page {...props("w2")} />);
    await userEvent.click(screen.getByTitle("High"));
    await end("w1", "Could not save the model");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuetext", "High");
    expect(button("Save")).not.toHaveAttribute("aria-disabled");
  });

  it("starts on the title when it opens for another one", async () => {
    const page = (id: string, open: boolean) => <ModelPicker id={id} open={open} trigger={<Chip>Opus</Chip>} onOpenChange={() => {}} value={NOW} catalogs={CATALOGS} onSave={async () => {}} />;
    const { rerender } = render(page("w1", false));
    rerender(page("w2", true));
    await waitFor(() => expect(button("Provider: Claude Code")).toHaveFocus());
  });
});

it("waits for the turn to end before another provider change", async () => {
  const { save } = await opened({ switchingTo: "codex" });
  expect(screen.getByText("Switching to Codex after this turn")).toBeInTheDocument();
  await userEvent.click(choice("sonnet"));
  expect(choice("opus")).toHaveAttribute("aria-checked", "true");
  await userEvent.click(button("Save"));
  expect(save).not.toHaveBeenCalled();
});

it("saves Auto as null, only where it is offered", async () => {
  const { save, view } = await opened({ auto: true });
  await userEvent.click(button("Provider: Claude Code"));
  await userEvent.click(choice("Auto"));
  expect(screen.queryByRole("slider")).not.toBeInTheDocument();
  await userEvent.click(button("Save"));
  expect(save).toHaveBeenCalledExactlyOnceWith(null);
  view.unmount();
  await opened();
  await userEvent.click(button("Provider: Claude Code"));
  expect(screen.queryByRole("menuitemradio", { name: "Auto" })).not.toBeInTheDocument();
});

it("is a window on a phone and still gives the focus back", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const { save } = await opened();
  expect(screen.getByRole("dialog", { name: "Change model" })).toHaveClass("t-window");
  await userEvent.click(button("Provider: Claude Code"));
  await userEvent.keyboard("{Escape}");
  expect(button("Provider: Claude Code")).toHaveFocus();
  await userEvent.click(choice("sonnet"));
  await userEvent.click(button("Save"));
  expect(save).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(button("Opus")).toHaveFocus());
});
