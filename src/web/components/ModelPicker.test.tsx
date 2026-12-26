import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bundledModelCatalog, type AgentSetting, type AgentVendor, type ModelCatalog } from "../../shared/index.ts";
import { pointerClick, pointerType } from "../test-pointer.ts";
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
  await pointerClick(screen.getByRole("button", { name: "Opus" }));
  return { save, view };
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const choice = (name: string | RegExp) => screen.getByRole("menuitemradio", { name });
type RowName = "Provider" | "Model" | "Effort";
const row = (name: RowName) => screen.getByRole("menuitem", { name: new RegExp(`^${name}(?::|$)`) });
const shows = (name: RowName, value: string) => expect(row(name)).toHaveAccessibleName(`${name}: ${value}`);
const pick = async (name: RowName, value: string | RegExp) => {
  await pointerClick(row(name));
  await pointerClick(choice(value));
};
const nothingToSave = () => {
  const save = screen.queryByRole("button", { name: "Save" });
  if (save) expect(save).toHaveAttribute("aria-disabled", "true");
};

it("changes nothing until Save, and Cancel drops the draft", async () => {
  const { save } = await opened();
  expect(screen.getAllByRole("menuitem").map((item) => item.getAttribute("aria-label"))).toEqual(["Provider: Claude Code", "Model: opus", "Effort: Low"]);
  expect(screen.queryByRole("button", { name: /Cancel|Save/ })).not.toBeInTheDocument();
  await pick("Model", "sonnet");
  expect(save).not.toHaveBeenCalled();
  await pointerClick(button("Cancel"));
  expect(button("Opus")).toHaveFocus();
  await pointerClick(button("Opus"));
  shows("Model", "opus");
  await pick("Model", "sonnet");
  await pick("Model", "opus");
  expect(screen.queryByRole("button", { name: /Cancel|Save/ })).not.toBeInTheDocument();
  await pick("Model", "sonnet");
  await pointerClick(button("Save"));
  expect(save).toHaveBeenCalledExactlyOnceWith({ vendor: "claude", model: "sonnet", effort: "low" });
  await waitFor(() => expect(button("Opus")).toHaveFocus());
});

it("changes provider, model and effort with the keyboard only", async () => {
  const save = vi.fn<ModelPickerProps["onSave"]>(async () => {});
  render(<Page onSave={save} />);
  button("Opus").focus();
  await userEvent.keyboard("{Enter}");
  expect(row("Provider")).toHaveFocus();
  for (const back of ["{Escape}", "{ArrowLeft}"]) {
    await userEvent.keyboard("{ArrowRight}");
    expect(choice("Claude Code")).toHaveFocus();
    await userEvent.keyboard(back);
    await waitFor(() => expect(row("Provider")).toHaveFocus());
    expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
  }
  await userEvent.keyboard("{ArrowRight}{ArrowDown}{Enter}");
  await waitFor(() => expect(row("Provider")).toHaveFocus());
  shows("Provider", "Codex");
  await userEvent.keyboard("{ArrowDown}{ArrowRight}{ArrowDown}{Enter}");
  await waitFor(() => expect(row("Model")).toHaveFocus());
  shows("Model", "sol");
  await userEvent.keyboard("{ArrowDown}{ArrowRight}{End}{ArrowUp}{Enter}");
  await waitFor(() => expect(row("Effort")).toHaveFocus());
  shows("Effort", "Medium");
  await userEvent.keyboard("{ArrowDown}");
  expect(row("Provider")).toHaveFocus();
  await userEvent.keyboard("{ArrowUp}");
  await userEvent.tab();
  expect(button("Cancel")).toHaveFocus();
  await userEvent.tab();
  await userEvent.keyboard("{Enter}");
  expect(save).toHaveBeenCalledExactlyOnceWith({ vendor: "codex", model: "sol", effort: "medium" });
  await waitFor(() => expect(button("Opus")).toHaveFocus());
});

it("goes back to the default effort", async () => {
  const { save } = await opened();
  await pick("Effort", "Default");
  shows("Effort", "Default");
  await pointerClick(button("Save"));
  expect(save).toHaveBeenCalledWith({ ...NOW, effort: null });
});

it("accepts typing as soon as Custom closes the menu, including when selected again", async () => {
  await opened();
  for (const text of ["my", "-model"]) {
    await pointerClick(row("Model"));
    fireEvent.click(choice("Custom…"));
    expect(screen.queryByRole("menuitemradio")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Model name" })).toHaveFocus();
    await userEvent.keyboard(text);
  }
  expect(screen.getByRole("textbox", { name: "Model name" })).toHaveValue("my-model");
});

it("checks a name you write before it can be saved", async () => {
  const { save } = await opened();
  await pick("Model", "Custom…");
  const field = screen.getByRole("textbox", { name: "Model name" });
  await waitFor(() => expect(field).toHaveFocus());
  await userEvent.keyboard("my model{Enter}");
  expect(screen.getByText("A model name has no spaces")).toBeInTheDocument();
  expect(button("Save")).toHaveAttribute("aria-disabled", "true");
  expect(save).not.toHaveBeenCalled();
  await userEvent.clear(field);
  await pointerType(field, "my-model{Enter}");
  expect(save).toHaveBeenCalledExactlyOnceWith({ vendor: "claude", model: "my-model", effort: "low" });
});

it("offers to sign in and cannot save a provider that is signed out", async () => {
  const signIn = vi.fn();
  const { save } = await opened({ onSignIn: signIn });
  await pick("Provider", /Kimi Code/);
  await pointerClick(button("Save"));
  expect(save).not.toHaveBeenCalled();
  await pointerClick(button("Sign in"));
  expect(signIn).toHaveBeenCalledExactlyOnceWith("kimi");
});

it("does not offer a provider that is out of quota, and says until when", async () => {
  await opened({ unavailable: { codex: "Until 15:05" } });
  await pointerClick(row("Provider"));
  expect(choice(/Codex/)).toHaveTextContent("Until 15:05");
  await pointerClick(choice(/Codex/));
  expect(choice("Claude Code")).toBeInTheDocument();
});

describe("a provider that becomes unavailable while the picker is open", () => {
  const LIMIT = { claude: "Until 15:05" };
  const submit = {
    "the button": async () => {
      await pick("Model", "sonnet");
      return () => pointerClick(button("Save"));
    },
    Enter: async () => {
      await pick("Model", "Custom…");
      const field = screen.getByRole("textbox", { name: "Model name" });
      await pointerType(field, "sonnet");
      return () => pointerType(field, "{Enter}");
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
    shows("Model", "opus");
    await pointerClick(row("Provider"));
    expect(choice(/Claude Code/)).toHaveTextContent("Until 15:05");
    await pointerClick(choice("Codex"));
    expect(screen.queryByText("Until 15:05")).not.toBeInTheDocument();
    await pointerClick(button("Save"));
    expect(save).toHaveBeenLastCalledWith({ vendor: "codex", model: null, effort: null });
    view.unmount();
    const auto = await opened({ auto: true, unavailable: LIMIT });
    await pick("Provider", "Auto");
    await pointerClick(button("Save"));
    expect(auto.save).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("keeps the way to sign in", async () => {
    const signIn = vi.fn();
    await opened({ onSignIn: signIn, value: { vendor: "kimi", model: null, effort: null }, unavailable: { kimi: "Until 15:05" } });
    expect(screen.getByText("Until 15:05")).toBeVisible();
    await pointerClick(button("Sign in"));
    expect(signIn).toHaveBeenCalledExactlyOnceWith("kimi");
  });
});

it("stays open while it saves and keeps your choice when that fails", async () => {
  let fail = (_reason: Error) => {};
  const save = vi.fn<ModelPickerProps["onSave"]>(() => new Promise((_, reject) => {
    fail = reject;
  }));
  await opened({ onSave: save });
  await pick("Model", "sonnet");
  await pointerClick(button("Save"));
  await pointerClick(button(/Save/));
  await pointerClick(row("Model"));
  expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  expect(save).toHaveBeenCalledTimes(1);
  shows("Model", "sonnet");
  fail(new Error("Could not save the model"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the model");
  shows("Model", "sonnet");
  await pointerClick(button("Save"));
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
    await pick("Model", "sonnet");
    await waitFor(() => expect(row("Model")).toHaveFocus());
    view.rerender(<Page id="w2" value={{ vendor: "codex", model: "sol", effort: null }} onSave={save} />);
    shows("Model", "sol");
    nothingToSave();
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Change model" })).toHaveFocus());
    await userEvent.keyboard("{Enter}");
    expect(save).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(button("Opus")).toHaveFocus());
  });

  it("keeps the draft and the focus when the same one is only rendered again", async () => {
    const { view } = await opened();
    await pick("Model", "Custom…");
    await pointerType(screen.getByRole("textbox"), "my-");
    const save = vi.fn<ModelPickerProps["onSave"]>(async () => {});
    view.rerender(<Page onSave={save} />);
    await userEvent.keyboard("model{Enter}");
    expect(save).toHaveBeenCalledExactlyOnceWith({ vendor: "claude", model: "my-model", effort: "low" });
  });

  it("leaves a save on its way with the last one, whichever ends first", async () => {
    const { calls, end, props } = slow();
    const { view } = await opened(props("w1"));
    await pick("Model", "sonnet");
    await pointerClick(button("Save"));
    view.rerender(<Page {...props("w2")} />);
    await pick("Model", "sonnet");
    await pointerClick(button("Save"));
    expect(calls).toEqual([["w1", "sonnet"], ["w2", "sonnet"]]);
    await end("w1");
    expect(button(/Save/)).toHaveAttribute("aria-busy", "true");
    await end("w2");
    await waitFor(() => expect(button("Opus")).toHaveFocus());
  });

  it("does not show why the last one was not saved, and is locked again only where a save is on its way", async () => {
    const { end, props } = slow();
    const { view } = await opened(props("w1"));
    await pick("Model", "sonnet");
    await pointerClick(button("Save"));
    view.rerender(<Page {...props("w2")} />);
    await pick("Effort", "High");
    view.rerender(<Page {...props("w1")} />);
    expect(button(/Save/)).toHaveAttribute("aria-busy", "true");
    view.rerender(<Page {...props("w2")} />);
    await pick("Effort", "High");
    await end("w1", "Could not save the model");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    shows("Effort", "High");
    expect(button("Save")).not.toHaveAttribute("aria-disabled");
  });

  it("starts on the first row when it opens for another one", async () => {
    const page = (id: string, open: boolean) => <ModelPicker id={id} open={open} trigger={<Chip>Opus</Chip>} onOpenChange={() => {}} value={NOW} catalogs={CATALOGS} onSave={async () => {}} />;
    const { rerender } = render(page("w1", false));
    rerender(page("w2", true));
    await waitFor(() => expect(row("Provider")).toHaveFocus());
  });
});

describe("a value that changes while the picker is open", () => {
  const set = (model: string | null, effort: string | null = "low", vendor: AgentVendor = "claude"): AgentSetting => ({ vendor, model, effort });
  const LISTED = [
    catalog("claude", "Claude Code", ["opus", "sonnet", "haiku"], { customModelExample: "opus-next" }),
    catalog("codex", "Codex", ["sol", "astra"]),
  ];
  /** Sonnet has no High here. */
  const LIMITED = LISTED.map((entry) => ({ ...entry, models: entry.models.map((model) => (model.id === "sonnet" ? { ...model, efforts: ["low", "medium"] } : model)) }));
  const start = async (props: Partial<ModelPickerProps> = {}) => {
    const { save, view } = await opened({ catalogs: LISTED, ...props });
    return { save, show: (value: AgentSetting | null, more: Partial<ModelPickerProps> = {}) => view.rerender(<Page onSave={save} catalogs={LISTED} {...props} value={value} {...more} />) };
  };
  const uses = (name: string) => shows("Model", name);
  const cannotSave = async (save: ReturnType<typeof vi.fn>, times = 0) => {
    nothingToSave();
    const button = screen.queryByRole("button", { name: "Save" });
    if (button) await pointerClick(button);
    expect(save).toHaveBeenCalledTimes(times);
  };

  it("is shown when you changed nothing, and leaves nothing to save", async () => {
    const { save, show } = await start();
    show(set("sonnet", "high"));
    uses("sonnet");
    shows("Effort", "High");
    await cannotSave(save);
    show(set("sol", null, "codex"));
    uses("sol");
    await cannotSave(save);
  });

  it.each(["the save ends first", "the value arrives first"])("does not offer the old model after you went away during a save and came back, when %s", async (first) => {
    let done = () => {};
    const save = vi.fn<ModelPickerProps["onSave"]>(() => new Promise<void>((resolve) => {
      done = resolve;
    }));
    const { show } = await start({ onSave: save });
    await pick("Model", "sonnet");
    await pointerClick(button("Save"));
    show(set("sol", "low", "codex"), { id: "w2" });
    show(NOW);
    const steps = [() => act(async () => done()), async () => show(set("sonnet"))];
    for (const step of first === "the save ends first" ? steps : steps.reverse()) await step();
    uses("sonnet");
    await cannotSave(save, 1);
  });

  it("does not replace what you chose", async () => {
    const { save, show } = await start();
    await pick("Model", "sonnet");
    show(set("haiku"));
    uses("sonnet");
    await pointerClick(button("Save"));
    expect(save).toHaveBeenCalledExactlyOnceWith(set("sonnet"));
  });

  it("does not replace a name you are writing, not even an empty one or one that is in use", async () => {
    const { save, show } = await start();
    await pick("Model", "Custom…");
    const field = screen.getByRole("textbox", { name: "Model name" });
    show(set("haiku"));
    expect(field).toBeInTheDocument();
    await cannotSave(save);
    await pointerType(field, "sonnet");
    show(set("sonnet"));
    expect(field).toHaveValue("sonnet");
    await cannotSave(save);
    await pointerType(field, "-next{Enter}");
    expect(save).toHaveBeenCalledExactlyOnceWith(set("sonnet-next"));
  });

  it("does not replace Auto, and Auto in use follows as well", async () => {
    const { save, show } = await start({ auto: true });
    await pick("Provider", "Auto");
    show(set("sonnet"));
    shows("Provider", "Auto");
    show(null);
    await cannotSave(save);
    show(set("haiku"));
    uses("haiku");
    await cannotSave(save);
  });

  it("is shown after you went back to what was in use", async () => {
    const { save, show } = await start();
    await pick("Model", "sonnet");
    await pick("Model", "opus");
    show(set("haiku"));
    uses("haiku");
    await cannotSave(save);
  });

  it("is shown once it has been what you chose, whatever comes next", async () => {
    const { save, show } = await start();
    await pick("Model", "sonnet");
    show(set("sonnet"));
    await cannotSave(save);
    show(set("haiku"));
    uses("haiku");
    await cannotSave(save);
  });

  it("saves only the part you changed over the newest value", async () => {
    const { save, show } = await start();
    await pick("Effort", "High");
    show(set("sonnet"));
    uses("sonnet");
    shows("Effort", "High");
    await pointerClick(button("Save"));
    expect(save).toHaveBeenLastCalledWith(set("sonnet", "high"));
    await pointerClick(button("Opus"));
    await pick("Model", "haiku");
    show(set("sonnet", "medium"));
    await pointerClick(button("Save"));
    expect(save).toHaveBeenLastCalledWith(set("haiku", "medium"));
  });

  it("does not use an effort that the new model or provider does not have", async () => {
    const { save, show } = await start({ catalogs: LIMITED });
    await pick("Effort", "High");
    show(set("sonnet"));
    shows("Effort", "Low");
    await cannotSave(save);
    show(NOW);
    await pick("Effort", "Medium");
    show(set("sol", "low", "codex"));
    uses("sol");
    await cannotSave(save);
    show(NOW);
    await cannotSave(save);
  });

  const model = (name: string) => () => pick("Model", name);
  const effort = (name: string) => () => pick("Effort", name);
  const provider = (name: string) => () => pick("Provider", name);
  const type = (name: string) => async () => {
    await pick("Model", "Custom…");
    await pointerType(screen.getByRole("textbox"), name);
  };
  const HIGH = set("opus", "high");
  const MEDIUM = set("opus", "medium");

  it.each([
    { did: "only the model", steps: [model("sonnet")], then: MEDIUM, saved: set("sonnet", "medium") },
    { did: "only the model, and nothing arrives", steps: [model("sonnet")], then: HIGH, saved: set("sonnet", null) },
    { did: "the default effort and then the model", steps: [effort("Default"), model("sonnet")], then: MEDIUM, saved: set("sonnet", null) },
    { did: "the model and then the default effort", steps: [model("sonnet"), effort("Low"), effort("Default")], then: MEDIUM, saved: set("sonnet", null) },
    { did: "the model and an effort", steps: [model("sonnet"), effort("Low")], then: MEDIUM, saved: set("sonnet", "low") },
    { did: "an effort the next model does not have", from: set("opus"), steps: [effort("High"), model("sonnet")], then: MEDIUM, saved: set("sonnet", null) },
    { did: "that effort, and the first model again", from: set("opus"), steps: [effort("High"), model("sonnet"), model("opus")], then: MEDIUM, saved: HIGH },
    { did: "only a name, past one without the effort", steps: [type("sonnet-next")], then: HIGH, saved: set("sonnet-next", "high") },
    { did: "only a name without the effort", steps: [type("sonnet")], then: MEDIUM, saved: set("sonnet", "medium") },
    { did: "only the provider", steps: [provider("Codex")], then: MEDIUM, saved: set(null, null, "codex") },
    { did: "the provider and an effort", steps: [provider("Codex"), effort("Medium")], then: set("haiku"), saved: set(null, "medium", "codex") },
    { did: "the provider and an effort, and another model of it arrives", steps: [provider("Codex"), effort("Medium")], then: set("sol", "low", "codex"), saved: set("sol", "medium", "codex") },
  ])("saves what you chose and nothing that only followed from it: $did", async ({ from = HIGH, steps, then, saved }) => {
    const { save, show } = await start({ catalogs: LIMITED, value: from });
    for (const step of steps) await step();
    show(then);
    await pointerClick(button("Save"));
    expect(save).toHaveBeenCalledExactlyOnceWith(saved);
  });

  it.each([
    { did: "the model", steps: [model("sonnet"), model("opus")] },
    { did: "the provider", steps: [provider("Codex"), provider("Claude Code")] },
    { did: "Auto", steps: [provider("Auto"), provider("Claude Code")] },
  ])("has nothing to save once you took $did back", async ({ steps }) => {
    const { save, show } = await start({ auto: true, catalogs: LIMITED, value: HIGH });
    for (const step of steps) await step();
    for (const value of [HIGH, MEDIUM]) {
      show(value);
      uses("opus");
      shows("Effort", value === HIGH ? "High" : "Medium");
      await cannotSave(save);
    }
  });

  it("follows the provider you chose once it is in use", async () => {
    const { save, show } = await start();
    await provider("Codex")();
    show(set("sol", "high", "codex"));
    uses("sol");
    shows("Effort", "High");
    await cannotSave(save);
  });

  it("goes by the models it has while they are read again, and by the new ones after that", async () => {
    const { save, show } = await start({ catalogs: LIMITED, value: HIGH });
    const effort = (name: string) => shows("Effort", name);
    await model("sonnet")();
    show(HIGH, { catalogs: LIMITED.map((entry) => ({ ...entry, source: "bundled", probing: true })) });
    effort("Default");
    show(HIGH, { catalogs: LISTED });
    effort("High");
    show(HIGH);
    effort("Default");
    await pointerClick(button("Save"));
    expect(save).toHaveBeenCalledExactlyOnceWith(set("sonnet", null));
  });

  it("keeps only what you chose for the next try when a save fails", async () => {
    const save = vi.fn<ModelPickerProps["onSave"]>().mockRejectedValueOnce(new Error("Could not save the model")).mockResolvedValue();
    const { show } = await start({ onSave: save, catalogs: LIMITED, value: HIGH });
    await model("sonnet")();
    await pointerClick(button("Save"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the model");
    show(MEDIUM);
    await pointerClick(button("Save"));
    expect(save.mock.calls).toEqual([[set("sonnet", null)], [set("sonnet", "medium")]]);
  });

  it("keeps your choice when the models are read again, and when the save fails after a change", async () => {
    let fail = (_reason: Error) => {};
    const save = vi.fn<ModelPickerProps["onSave"]>(() => new Promise((_, reject) => {
      fail = reject;
    }));
    const { show } = await start({ onSave: save });
    await pick("Model", "sonnet");
    show(NOW, { catalogs: LISTED.map((entry) => ({ ...entry, models: [...entry.models] })) });
    uses("sonnet");
    await pointerClick(button("Save"));
    show(set("haiku"));
    await act(async () => fail(new Error("Could not save the model")));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save the model");
    uses("sonnet");
    await pointerClick(button("Save"));
    expect(save.mock.calls).toEqual([[set("sonnet")], [set("sonnet")]]);
  });
});

describe("a name that carries an effort", () => {
  const AGY: ModelCatalog = { ...bundledModelCatalog("agy"), source: "vendor", availability: "available" };
  const agy = (model: string, effort: string | null = null): AgentSetting => ({ vendor: "agy", model, effort });
  const CARBON = "gemini-4-carbon";
  const CONFLICT = "The name already sets High. Remove -high or set Effort to Default";
  const effortTo = (name: string) => pick("Effort", name);
  const field = () => screen.getByRole("textbox", { name: "Model name" });
  const write = async (name: string) => {
    if (screen.queryByRole("textbox") === null) await pick("Model", "Custom…");
    await userEvent.clear(field());
    await userEvent.paste(name);
  };
  const start = async (props: Partial<ModelPickerProps> = {}) => {
    const { save, view } = await opened({ catalogs: [AGY, ...CATALOGS], value: agy("gemini-4-neon"), ...props });
    return { save, show: (more: Partial<ModelPickerProps>) => view.rerender(<Page onSave={save} catalogs={[AGY, ...CATALOGS]} value={agy("gemini-4-neon")} {...props} {...more} />) };
  };
  const submits = { Save: () => pointerClick(button("Save")), Enter: () => pointerType(field(), "{Enter}") };
  const refuses = async (save: ReturnType<typeof vi.fn>, why: string) => {
    expect(screen.getByText(why)).toBeVisible();
    expect(field()).toHaveAccessibleDescription(why);
    expect(button("Save")).toHaveAttribute("aria-disabled", "true");
    for (const submit of Object.values(submits)) await submit();
    expect(save).not.toHaveBeenCalled();
  };

  it.each([
    { name: `${CARBON}-high`, effort: "Low", why: CONFLICT },
    { name: `${CARBON}-xhigh`, effort: null, why: "This model has no XHigh effort. Remove -xhigh from the name" },
    { name: `${CARBON}-high-low`, effort: null, why: "Keep only one effort in the model name" },
  ])("is not saved as something else than is shown: $name with $effort", async ({ name, effort, why }) => {
    const { save } = await start();
    await write(name);
    if (effort !== null) await effortTo(effort);
    await refuses(save, why);
  });

  it.each(["Save", "Enter"] as const)("is refused when the effort came first, and can be saved with %s after either way out", async (by) => {
    for (const { fix, saved } of [
      { fix: () => write(CARBON), saved: agy(CARBON, "low") },
      { fix: () => effortTo("Default"), saved: agy(CARBON, "high") },
    ]) {
      const { save } = await start();
      await effortTo("Low");
      await write(`${CARBON}-high`);
      await refuses(save, CONFLICT);
      await fix();
      expect(screen.queryByText(CONFLICT)).not.toBeInTheDocument();
      await submits[by]();
      expect(save).toHaveBeenCalledExactlyOnceWith(saved);
      cleanup();
    }
  });

  it.each([
    { name: `${CARBON}-high`, effort: null, saved: agy(CARBON, "high") },
    { name: `${CARBON}-high`, effort: "High", saved: agy(CARBON, "high") },
    { name: CARBON, effort: "Low", saved: agy(CARBON, "low") },
    { name: `${CARBON}-test`, effort: "Low", saved: agy(`${CARBON}-test`, "low") },
    { name: "gemini-4-neon-xhigh", effort: null, saved: agy("gemini-4-neon", "xhigh") },
    { name: "opus-high", effort: "Medium", value: NOW, saved: { vendor: "claude", model: "opus-high", effort: "medium" } },
  ])("is saved when nothing contradicts it: $name with $effort", async ({ name, effort, saved, value = agy("gemini-4-neon") }) => {
    for (const submit of Object.values(submits)) {
      const { save } = await start({ value: value as AgentSetting });
      await write(name);
      if (effort !== null) await effortTo(effort);
      await submit();
      expect(save).toHaveBeenCalledExactlyOnceWith(saved);
      cleanup();
    }
  });

  it("goes by the effort in use as well, for as long as that is what is shown", async () => {
    const { save, show } = await start({ value: agy("gemini-4-neon", "low") });
    await write(`${CARBON}-high`);
    await refuses(save, CONFLICT);
    show({ value: agy("gemini-4-neon", "high") });
    expect(screen.queryByText(CONFLICT)).not.toBeInTheDocument();
    await submits.Save();
    expect(save).toHaveBeenCalledExactlyOnceWith(agy(CARBON, "high"));
  });

  it("goes by the models that are listed now", async () => {
    const { save, show } = await start();
    await write(`${CARBON}-xhigh`);
    await refuses(save, "This model has no XHigh effort. Remove -xhigh from the name");
    show({ catalogs: [{ ...AGY, models: AGY.models.map((model) => ({ ...model, efforts: AGY.efforts })) }] });
    await submits.Enter();
    expect(save).toHaveBeenCalledExactlyOnceWith(agy(CARBON, "xhigh"));
  });

  it("says over the buttons what is wrong with a model you did not write", async () => {
    const { save } = await start({ value: agy(CARBON, "low"), catalogs: [{ ...AGY, models: AGY.models.filter((model) => model.id !== CARBON) }] });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await effortTo("XHigh");
    expect(screen.getByRole("alert")).toHaveTextContent("This model has no XHigh effort. Choose another effort");
    await submits.Save();
    expect(save).not.toHaveBeenCalled();
    await effortTo("Medium");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await submits.Save();
    expect(save).toHaveBeenCalledExactlyOnceWith(agy(CARBON, "medium"));
  });
});

it("waits for the turn to end before another provider change", async () => {
  const { save } = await opened({ switchingTo: "codex" });
  expect(screen.getByText("Switching to Codex after this turn")).toBeInTheDocument();
  for (const name of ["Provider", "Model", "Effort"] as const) {
    await pointerClick(row(name));
    expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
  }
  shows("Model", "opus");
  nothingToSave();
  expect(save).not.toHaveBeenCalled();
});

it("keeps its three rows while models load and for a model without efforts, and says so only where you look", async () => {
  const loading = CATALOGS.map((entry) => ({ ...entry, source: "bundled" as const, probing: true }));
  const { view } = await opened({ catalogs: loading });
  shows("Model", "opus");
  await pointerClick(row("Model"));
  expect(screen.getByRole("img", { name: "Loading models" })).toBeInTheDocument();
  view.rerender(<Page />);
  expect(screen.queryByRole("img", { name: "Loading models" })).not.toBeInTheDocument();
  expect(choice("opus")).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}");
  view.rerender(<Page catalogs={CATALOGS.map((entry) => ({ ...entry, efforts: [] }))} value={{ ...NOW, effort: null }} />);
  shows("Effort", "Default");
  expect(row("Effort")).toBeDisabled();
  expect(screen.getAllByRole("menuitem")).toHaveLength(3);
});

it("opens the choices of another row with one press, and Manage providers leaves the picker", async () => {
  const manage = vi.fn();
  await opened({ onManageProviders: manage });
  await pointerClick(row("Model"));
  await pointerClick(row("Effort"));
  expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["Default", "Low", "Medium", "High"]);
  await pointerClick(row("Provider"));
  await pointerClick(screen.getByRole("menuitem", { name: "Manage providers" }));
  expect(manage).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("saves Auto as null, only where it is offered", async () => {
  const { save, view } = await opened({ auto: true });
  await pick("Provider", "Auto");
  expect([row("Model"), row("Effort")].map((item) => [item.getAttribute("aria-label"), item.hasAttribute("disabled")])).toEqual([["Model", true], ["Effort", true]]);
  await pointerClick(button("Save"));
  expect(save).toHaveBeenCalledExactlyOnceWith(null);
  view.unmount();
  await opened();
  await pointerClick(row("Provider"));
  expect(screen.queryByRole("menuitemradio", { name: "Auto" })).not.toBeInTheDocument();
});

it("is a window on a phone and still gives the focus back", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  const { save } = await opened();
  expect(screen.getByRole("dialog", { name: "Change model" })).toHaveClass("t-window");
  await pointerClick(row("Provider"));
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(row("Provider")).toHaveFocus());
  await pick("Model", "sonnet");
  await pointerClick(button("Save"));
  expect(save).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(button("Opus")).toHaveFocus());
});
