import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useCallback, useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountStatusView, DeviceId, MeshApprovalView } from "../../../shared/index.ts";
import type { DeviceStatus, DeviceView } from "../../devices.ts";
import { holdsLeaving } from "../../leave-checks.ts";
import { SETTLE_MS } from "../../limits.ts";
import type { NotifySettings } from "../../notify.ts";
import { invalidateAccount, queryClient } from "../../query-client.ts";
import { useComputersDrafts } from "../../settings-drafts.ts";
import type { HubState } from "../../state.ts";
import { pointerClick } from "../../test-pointer.ts";
import type { SettingsDialogSection } from "../../workbench-nav.ts";
import { SettingsWindow } from "./index.tsx";

const NOTIFY: NotifySettings = { permission: "granted", enabled: true, setEnabled: async () => {} };
const login = { provider: "github", userId: "1", login: "alice" } as const;
const signedOut = (lastError: string | null = null): AccountStatusView => ({ state: "signed_out", lastError });
const signingIn = (): AccountStatusView => ({ state: "signing_in", userCode: "ABCD-EFGH", verificationUri: "https://example.test/device", expiresAt: Date.now() + 60_000 });
const awaiting = (approval: MeshApprovalView | null = null): AccountStatusView => ({ state: "awaiting_approval", login, relay: "connected", approval });
const signedIn = (over: Partial<Extract<AccountStatusView, { state: "signed_in" }>> = {}): AccountStatusView =>
  ({ state: "signed_in", login, accountId: "github:1", relayUrl: "https://relay.example.test", relay: "connected", devices: [], approvals: [], centerPriority: [], feishuHolder: null, ...over }) as AccountStatusView;
const joins = (over: Partial<MeshApprovalView> = {}): MeshApprovalView =>
  ({ requestId: "imac", device: { id: "imac" as DeviceId, name: "Office iMac", platform: "darwin", fingerprint: "f" }, requestedAt: 0, expiresAt: 1, sas: null, ...over }) as MeshApprovalView;
const device = (name: string, status: DeviceStatus = "online", self = false): DeviceView => ({
  key: (self ? "" : name) as DeviceView["key"],
  info: { id: name as DeviceId, name, platform: "darwin", self, online: status === "online", link: self ? "local" : "lan", fingerprint: null },
  state: {} as HubState,
  status,
  lastOnlineAt: null,
});
const MAC = device("mac", "online", true);
const STUDIO = device("studio");
const TOKYO = device("tokyo", "offline");

type Answer = Response | Error;
const refused = () => Response.json({ error: "not now, please" }, { status: 500 });
/** A made-up daemon. What is in `held` waits for the test to answer it. */
const daemon = { account: signedOut() as AccountStatusView, sent: [] as string[], replies: {} as Record<string, () => Answer | Promise<Answer>>, broken: false };
const settle = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 5); }));
/** Questions, strips and answers take no press that began in their first half second. */
const stoodStill = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, SETTLE_MS); }));

beforeEach(() => {
  Object.assign(daemon, { account: signedOut(), sent: [], replies: {}, broken: false });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input), location.origin);
    const method = init?.method ?? "GET";
    if (method === "GET") {
      if (pathname !== "/api/account") return Response.json({ error: "not found" }, { status: 404 });
      return daemon.broken ? refused() : Response.json(daemon.account);
    }
    const call = `${method} ${pathname}`;
    daemon.sent.push(typeof init?.body === "string" && init.body !== "{}" ? `${call} ${init.body}` : call);
    const answer = await (daemon.replies[call]?.() ?? Response.json(pathname.startsWith("/api/account") ? daemon.account : {}));
    if (answer instanceof Error) throw answer;
    return answer;
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tell = async (next: AccountStatusView) => {
  daemon.account = next;
  void invalidateAccount(queryClient);
  await settle();
};
/** Lets the test say when the request is answered. */
function hold(call: string) {
  let answer!: (reply: Answer) => void;
  daemon.replies[call] = () => new Promise<Answer>((resolve) => { answer = resolve; });
  return async (reply: Answer) => {
    answer(reply);
    await settle();
  };
}

const onChanged = vi.fn();
/** The window as the entry of the new desktop connects it. */
function Desktop({ devices }: { devices: readonly DeviceView[] }) {
  const [open, setOpen] = useState(true);
  const [section, setSection] = useState<SettingsDialogSection>("computers");
  const changed = useCallback(() => onChanged(), []);
  const settings = useMemo(() => ({ devices, onChanged: changed }), [devices, changed]);
  const { rename, relayDraft } = useComputersDrafts(open ? settings : null);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Open Settings</button>
      <SettingsWindow open={open} section={section} onSectionChange={setSection} onClose={() => setOpen(false)} notify={NOTIFY} devices={settings} rename={rename} relayDraft={relayDraft} />
    </>
  );
}

async function show(account: AccountStatusView = signedOut(), devices: readonly DeviceView[] = [MAC, STUDIO, TOKYO]) {
  onChanged.mockClear();
  daemon.account = account;
  const view = render(<Desktop devices={devices} />);
  await settle();
  return { fleet: (next: readonly DeviceView[]) => view.rerender(<Desktop devices={next} />) };
}
const settingsWindow = () => screen.getByRole("dialog", { name: "Settings" });
const page = () => within(within(settingsWindow()).getByRole("region", { name: "Computers" }));
const row = (name: string) => page().getByRole("group", { name });
const press = (name: string) => userEvent.click(page().getByRole("button", { name }));
/** For what takes no press right after it came up. */
const answer = async (name: string) => {
  await stoodStill();
  await pointerClick(page().getByRole("button", { name }));
};
const goTo = (name: string) => userEvent.click(within(settingsWindow()).getByRole("button", { name }));
const pick = async (menu: string, item: string) => {
  await press(`More for ${menu}`);
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
};
const picks = async (menu: string) => {
  await press(`More for ${menu}`);
  const names = (await screen.findAllByRole("menuitem")).map((item) => item.textContent);
  await userEvent.keyboard("{Escape}");
  return names;
};

describe("the page", () => {
  it("shows every computer at once, this one first, and waits only for the account", async () => {
    let answerAccount!: () => void;
    const once = new Promise<void>((resolve) => { answerAccount = resolve; });
    const { fetch } = globalThis;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => { await once; return fetch(...args); });
    await show(signedIn(), [STUDIO, TOKYO, MAC]);
    expect(page().getAllByRole("group").map((item) => item.textContent)).toEqual(["GitHub", "macThis computer", "studio", "tokyoOffline"]);
    expect(page().getAllByRole("img", { name: "Loading" })).toHaveLength(1);
    expect(within(row("GitHub")).getByRole("img", { name: "Loading" })).toBeInTheDocument();
    expect(within(row("GitHub")).queryByRole("button")).toBeNull();
    answerAccount();
    await settle();
    expect(row("GitHub")).toHaveTextContent(/^GitHubalice$/);
    expect(page().getAllByRole("group").map((item) => item.textContent)).toEqual(["GitHubalice", "macThis computer", "studio", "tokyoOffline"]);
    expect(page().queryByText("Not ready yet")).toBeNull();
  });

  it("offers a new name for this computer, both for a peer, and only the way out for one that is offline", async () => {
    await show(signedIn());
    expect([await picks("mac"), await picks("studio"), await picks("tokyo")]).toEqual([["Rename"], ["Rename", "Remove"], ["Remove"]]);
  });

  it("says that the account could not load, keeps the computers and reads both again", async () => {
    daemon.broken = true;
    await show(signedIn());
    expect(page().getByRole("alert")).toHaveTextContent("Couldn’t load your account");
    expect(row("mac")).toBeInTheDocument();
    daemon.broken = false;
    await answer("Try again");
    await settle();
    expect(page().queryByRole("alert")).toBeNull();
    expect(row("GitHub")).toHaveTextContent("alice");
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("says when no other computer can be seen, until it is dismissed, and says so again the next time", async () => {
    const cut = signedIn({ relay: "unreachable" });
    const { fleet } = await show(cut);
    expect(page().queryByRole("alert")).toBeNull();
    fleet([MAC, TOKYO]);
    expect(page().getByRole("alert")).toHaveTextContent("Can’t see your other computers right now");
    expect(row("mac")).toBeInTheDocument();
    await answer("Dismiss");
    expect(page().queryByRole("alert")).toBeNull();
    await tell(signedIn());
    await tell(cut);
    expect(page().getByRole("alert")).toBeInTheDocument();
  });

  it("changes nothing while this computer is out of reach", async () => {
    const { fleet } = await show(signedIn({ approvals: [joins()] }));
    fleet([{ ...MAC, status: "offline" }, STUDIO]);
    expect(page().getByRole("button", { name: "Verify Office iMac" })).toHaveAttribute("aria-disabled", "true");
    for (const name of ["GitHub", "mac", "studio"]) expect(page().getByRole("button", { name: `More for ${name}` })).toBeDisabled();
  });
});

describe("signing in", () => {
  it("goes from the button to the code, opens the page of GitHub and can be cancelled", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    await show();
    daemon.replies["POST /api/account/login"] = () => Response.json(daemon.account = signingIn());
    await press("Sign in with GitHub");
    await settle();
    expect(row("Enter ABCD-EFGH on GitHub")).toBeInTheDocument();
    expect(page().getByRole("button", { name: "Open page" })).toHaveFocus();
    await answer("Open page");
    expect(opened).toHaveBeenCalledExactlyOnceWith("https://example.test/device", "_blank", "noopener");
    daemon.replies["DELETE /api/account/login"] = () => Response.json(daemon.account = signedOut());
    await answer("Cancel");
    await settle();
    expect(page().getByRole("button", { name: "Sign in with GitHub" })).toHaveFocus();
    expect(daemon.sent).toEqual(["POST /api/account/login", "DELETE /api/account/login"]);
  });

  it("takes no second press of the first button for an answer", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    await show();
    daemon.replies["POST /api/account/login"] = () => Response.json(daemon.account = signingIn());
    await press("Sign in with GitHub");
    await settle();
    await pointerClick(page().getByRole("button", { name: "Open page" }));
    expect(opened).not.toHaveBeenCalled();
  });

  it("says why it failed, and Try again sends it once more", async () => {
    await show();
    daemon.replies["POST /api/account/login"] = refused;
    await press("Sign in with GitHub");
    await settle();
    expect(page().getByRole("alert")).toHaveTextContent("Couldn’t sign in: not now, please");
    daemon.replies["POST /api/account/login"] = () => Response.json(daemon.account = signingIn());
    await answer("Try again");
    await settle();
    expect(page().queryByRole("alert")).toBeNull();
    expect(row("Enter ABCD-EFGH on GitHub")).toBeInTheDocument();
    expect(daemon.sent).toHaveLength(2);
  });

  it("shows how the last one ended, without sending it again by itself", async () => {
    await show(signedOut("The code has expired"));
    expect(page().getByRole("alert")).toHaveTextContent("The code has expired");
    expect(page().queryByRole("button", { name: "Try again" })).toBeNull();
    await answer("Dismiss");
    expect(page().queryByRole("alert")).toBeNull();
  });

  it("goes on after the page and the window are closed, and stays guarded until it has ended", async () => {
    await show();
    const reply = hold("POST /api/account/login");
    await press("Sign in with GitHub");
    await goTo("General");
    await goTo("Computers");
    expect(page().getByRole("button", { name: "Sign in with GitHub" })).toHaveAttribute("aria-busy", "true");
    await press("Sign in with GitHub");
    expect(daemon.sent).toHaveLength(1);
    await press("Close");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(holdsLeaving("sign-in")).toBe(true);
    daemon.account = signingIn();
    await reply(Response.json(daemon.account));
    expect(holdsLeaving("sign-in")).toBe(true);
    await tell(signedOut());
    expect(holdsLeaving("sign-in")).toBe(false);
  });

  it("tells that it failed on the way back to the page", async () => {
    await show();
    const reply = hold("POST /api/account/login");
    await press("Sign in with GitHub");
    await goTo("General");
    await reply(refused());
    await goTo("Computers");
    expect(page().getByRole("alert")).toHaveTextContent("Couldn’t sign in: not now, please");
  });
});

describe("a relay of one's own", () => {
  const relay = () => page().getByRole("textbox", { name: "Relay URL" });

  it("signs in through it with Enter and forgets it once that has begun", async () => {
    await show();
    await press("Use my own relay");
    expect(relay()).toHaveFocus();
    await userEvent.keyboard("https://relay.example.com");
    expect(holdsLeaving("unsaved")).toBe(true);
    daemon.replies["POST /api/account/login"] = () => Response.json(daemon.account = signingIn());
    await userEvent.keyboard("{Enter}");
    await settle();
    expect(daemon.sent).toEqual([`POST /api/account/login ${JSON.stringify({ relayUrl: "https://relay.example.com" })}`]);
    expect(holdsLeaving("unsaved")).toBe(false);
    await tell(signedOut());
    expect(page().getByRole("button", { name: "Use my own relay" })).toBeInTheDocument();
  });

  it("keeps the address and says at the field why it was refused", async () => {
    await show();
    await press("Use my own relay");
    await userEvent.type(relay(), "https://nowhere.example.com");
    daemon.replies["POST /api/account/login"] = refused;
    await press("Sign in with GitHub");
    await settle();
    expect(relay()).toHaveValue("https://nowhere.example.com");
    expect(relay()).toHaveAccessibleDescription("Couldn’t sign in: not now, please");
    expect(page().getAllByRole("alert")).toHaveLength(1);
  });

  it("uses the default again after the cross, keeps the address for later, and drops it with the window", async () => {
    await show();
    await press("Use my own relay");
    await userEvent.type(relay(), "https://relay.example.com");
    await press("Use default");
    expect(page().getByRole("button", { name: "Sign in with GitHub" })).toHaveFocus();
    expect(holdsLeaving("unsaved")).toBe(true);
    await goTo("General");
    await goTo("Computers");
    await press("Use my own relay");
    expect(relay()).toHaveValue("https://relay.example.com");
    await press("Use default");
    await press("Sign in with GitHub");
    expect(daemon.sent).toEqual(["POST /api/account/login"]);
    await settle();
    await press("Close");
    await userEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    await press("Use my own relay");
    expect(relay()).toHaveValue("");
  });
});

describe("signing out", () => {
  const QUESTION = "Sign out? Your other computers disappear from here.";

  it("asks in the row first, and Escape or Cancel sends nothing", async () => {
    await show(signedIn());
    for (const way of ["Escape", "Cancel"]) {
      await pick("GitHub", "Sign out");
      expect(row(QUESTION)).toBeInTheDocument();
      if (way === "Escape") await userEvent.keyboard("{Escape}");
      else await answer("Cancel");
      expect(row("GitHub")).toHaveTextContent("alice");
    }
    expect(settingsWindow()).toBeInTheDocument();
    expect(daemon.sent).toEqual([]);
  });

  it("signs out, and the next account is not asked about", async () => {
    await show(signedIn());
    await pick("GitHub", "Sign out");
    const reply = hold("POST /api/account/logout");
    await answer("Sign out");
    expect(within(row(QUESTION)).getByRole("button", { name: "Sign out" })).toHaveAttribute("aria-busy", "true");
    daemon.account = signedOut();
    await reply(Response.json(daemon.account));
    expect(page().getByRole("button", { name: "Sign in with GitHub" })).toBeInTheDocument();
    await tell(signedIn());
    expect(row("GitHub")).toHaveTextContent("alice");
  });

  it("goes back to the row when it fails, and Try again sends it once more", async () => {
    await show(signedIn());
    await pick("GitHub", "Sign out");
    daemon.replies["POST /api/account/logout"] = refused;
    await answer("Sign out");
    await settle();
    expect(row("GitHub")).toHaveTextContent("alice");
    expect(page().getByRole("alert")).toHaveTextContent("Couldn’t sign out: not now, please");
    await answer("Try again");
    await settle();
    expect(daemon.sent).toHaveLength(2);
  });
});

describe("a computer that waits to join", () => {
  const begin = "POST /api/account/approvals/imac/begin";
  const match = "POST /api/account/approvals/imac/answer";
  const compared = joins({ sas: "482913" });

  it("is verified, compared and confirmed, and no double press answers for the user", async () => {
    await show(signedIn({ approvals: [joins()] }));
    daemon.replies[begin] = () => Response.json(daemon.account = signedIn({ approvals: [compared] }));
    await press("Verify Office iMac");
    await settle();
    expect(row("Is Office iMac showing 482 913?")).toBeInTheDocument();
    expect(page().getByRole("button", { name: "No" })).toHaveFocus();
    await pointerClick(page().getByRole("button", { name: "Yes" }));
    expect(daemon.sent).toEqual([begin]);
    daemon.replies[match] = () => Response.json(daemon.account = signedIn({ approvals: [{ ...compared, localConfirmed: true }] }));
    await answer("Yes");
    await settle();
    expect(row("Confirm 482 913 on Office iMac")).toBeInTheDocument();
    await pointerClick(page().getByRole("button", { name: "Cancel" }));
    expect(daemon.sent).toEqual([begin, `${match} {"match":true}`]);
    await tell(signedIn());
    expect(page().queryByText("Waiting to join")).toBeNull();
  });

  it.each([["No", compared], ["Cancel", { ...compared, localConfirmed: true }]])("is turned away with %s", async (name, approval) => {
    await show(signedIn({ approvals: [approval] }));
    daemon.replies[match] = () => Response.json(daemon.account = signedIn());
    await answer(name);
    await settle();
    expect(daemon.sent).toEqual([`${match} {"match":false}`]);
    expect(page().queryByText("Waiting to join")).toBeNull();
  });

  it("can be tried again when it fails, and says nothing more once it is gone", async () => {
    await show(signedIn({ approvals: [joins()] }));
    daemon.replies[begin] = refused;
    await press("Verify Office iMac");
    await settle();
    expect(page().getByRole("alert")).toHaveTextContent("Couldn’t verify Office iMac: not now, please");
    await answer("Try again");
    await settle();
    expect(daemon.sent).toEqual([begin, begin]);
    await tell(signedIn());
    expect(page().queryByRole("alert")).toBeNull();
  });

  it("has the one blue button only while it is the first that needs an answer", async () => {
    const other = joins({ requestId: "mini", device: { ...joins().device, name: "Mini" } });
    await show(signedIn({ approvals: [{ ...compared, localConfirmed: true }, other, joins({ requestId: "air", device: { ...joins().device, name: "Air" } })] }));
    const blue = page().getAllByRole("button").filter((button) => button.dataset.kind === "main").map((button) => button.getAttribute("aria-label"));
    expect(blue).toEqual(["Verify Mini"]);
  });

  it("is this one: it waits, compares and can still sign out", async () => {
    await show(awaiting());
    expect(row("Waiting for approval")).toBeInTheDocument();
    await tell(awaiting(joins({ device: { ...joins().device, name: "studio" } })));
    expect(row("Approve on studio")).toBeInTheDocument();
    await tell(awaiting(compared));
    expect(row("Is Office iMac showing 482 913?")).toBeInTheDocument();
    expect(await picks("GitHub")).toEqual(["Sign out"]);
  });
});

describe("a new name", () => {
  const field = () => page().getByRole("textbox", { name: "Computer name" });
  const call = "PATCH /api/devices/studio";

  it("is typed in the row, saved with Enter and gives the focus back", async () => {
    await show(signedIn());
    await pick("studio", "Rename");
    expect(field()).toHaveFocus();
    expect(field()).toHaveValue("studio");
    await userEvent.clear(field());
    expect(page().getByRole("button", { name: "Save" })).toHaveAttribute("aria-disabled", "true");
    await userEvent.type(field(), "Studio Mac{Enter}");
    await settle();
    expect(daemon.sent).toEqual([`${call} {"name":"Studio Mac"}`]);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(page().getByRole("button", { name: "More for studio" })).toHaveFocus();
  });

  it.each(["Escape", "Cancel", "Save"])("is left with %s, without a request and without closing the window", async (way) => {
    await show(signedIn());
    await pick("studio", "Rename");
    if (way !== "Save") await userEvent.type(field(), " 2");
    if (way === "Escape") await userEvent.keyboard("{Escape}");
    else await press(way);
    await settle();
    expect(row("studio")).toBeInTheDocument();
    expect(page().queryByRole("textbox")).toBeNull();
    expect([daemon.sent, holdsLeaving("unsaved")]).toEqual([[], false]);
  });

  it("stays with its reason when it is refused, and can be saved again", async () => {
    await show(signedIn());
    await pick("studio", "Rename");
    await userEvent.type(field(), " 2");
    daemon.replies[call] = refused;
    await press("Save");
    await settle();
    expect(field()).toHaveValue("studio 2");
    expect(field()).toHaveAccessibleDescription("Couldn’t rename studio: not now, please");
    delete daemon.replies[call];
    await press("Save");
    await settle();
    expect(page().queryByRole("textbox")).toBeNull();
    expect(daemon.sent).toHaveLength(2);
  });

  it("outlasts another page and a computer that goes offline, which only stops saving", async () => {
    const { fleet } = await show(signedIn());
    await pick("studio", "Rename");
    await userEvent.type(field(), " 2");
    await goTo("General");
    expect(holdsLeaving("unsaved")).toBe(true);
    await goTo("Computers");
    fleet([MAC, { ...STUDIO, status: "offline" }]);
    expect(field()).toHaveValue("studio 2");
    await userEvent.type(field(), "{Enter}");
    expect(daemon.sent).toEqual([]);
    fleet([MAC, STUDIO]);
    await press("Save");
    await settle();
    expect(daemon.sent).toHaveLength(1);
  });

  it("is not closed by the answer to an earlier one", async () => {
    await show(signedIn());
    await pick("studio", "Rename");
    await userEvent.type(field(), " 2");
    const reply = hold(call);
    await press("Save");
    await userEvent.keyboard("{Escape}");
    await pick("mac", "Rename");
    await userEvent.type(field(), " mini");
    await reply(Response.json({}));
    expect(field()).toHaveValue("mac mini");
  });
});

describe("removing", () => {
  const call = "DELETE /api/devices/tokyo";

  it("asks in the row, sends one request and reads the computers again", async () => {
    await show(signedIn());
    await pick("tokyo", "Remove");
    expect(page().getByRole("button", { name: "Cancel" })).toHaveFocus();
    const reply = hold(call);
    await answer("Remove");
    await answer("Remove");
    expect(daemon.sent).toEqual([call]);
    await reply(new Response(null, { status: 204 }));
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(page().queryByRole("group", { name: "Remove tokyo?" })).toBeNull();
  });

  it("forgets the question when the page is left", async () => {
    await show(signedIn());
    await pick("tokyo", "Remove");
    await goTo("General");
    await goTo("Computers");
    expect(row("tokyo")).toHaveTextContent("Offline");
    expect(daemon.sent).toEqual([]);
  });

  it("tells that it failed, also on the way back to the page, and Try again removes the same computer", async () => {
    await show(signedIn());
    await pick("tokyo", "Remove");
    const reply = hold(call);
    await answer("Remove");
    await goTo("General");
    await reply(refused());
    await goTo("Computers");
    expect(page().getByRole("alert")).toHaveTextContent("Couldn’t remove tokyo: not now, please");
    expect(row("tokyo")).toBeInTheDocument();
    daemon.replies[call] = () => new Response(null, { status: 204 });
    await answer("Try again");
    await waitFor(() => expect(page().queryByRole("alert")).toBeNull());
    expect(daemon.sent).toEqual([call, call]);
  });
});
