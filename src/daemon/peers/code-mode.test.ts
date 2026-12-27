import { expect, it } from "vitest";
import { approveNode, loginNode, waitFor } from "../mesh/test-helpers.ts";
import { startTestAccount, startTestDevice } from "./test-helpers.ts";

it("checks the receiving instance even after the sender has checked the target", async () => {
  const { devices } = await startTestAccount(2);
  const entry = devices[0]!;
  const peer = devices[1]!;
  const route = `/d/${peer.id}/api`;
  const state = await (await entry.browser(`${route}/state`)).json() as { bootId: string };
  const body = { name: "Example", persona: "", vendor: "claude", claudeCodeModeBootId: state.bootId };
  const target = entry.peers.target(peer.id);
  expect(target).not.toBeNull();
  await peer.stop();
  await waitFor(() => !entry.mesh.isOnline(peer.id));
  await peer.restart();
  await waitFor(() => entry.mesh.isOnline(peer.id) && peer.mesh.isOnline(entry.id));
  expect((await entry.browser(`${route}/pms`, { method: "POST", body })).status).toBe(409);
  expect(peer.ledger.createdPms).toEqual([]);
});

it("rejects an earlier Code Mode request after a same-ID re-pair before the browser refreshes", async () => {
  const { devices, relay } = await startTestAccount(2);
  const entry = devices[0]!;
  const old = devices[1]!;
  const route = `/d/${old.id}/api`;
  const snapshot = async () => {
    const res = await entry.browser(`${route}/state`);
    expect(res.status).toBe(200);
    return await res.json() as { bootId: string };
  };
  const previous = await snapshot();
  const fingerprint = entry.mesh.trust.get(old.id)!.fingerprint;
  const plain = { name: "Sample", persona: "", vendor: "claude" };
  const pending = { ...plain, claudeCodeModeBootId: previous.bootId };
  await old.stop();
  await waitFor(() => !entry.mesh.isOnline(old.id));
  const next = await startTestDevice({ relay, id: old.id });
  await loginNode(next);
  await approveNode(entry, next);
  await waitFor(() => entry.mesh.isOnline(next.id) && next.mesh.isOnline(entry.id));
  expect(entry.mesh.trust.get(old.id)!.fingerprint).not.toBe(fingerprint);
  const post = (body: unknown) => entry.browser(`${route}/pms`, { method: "POST", body });
  const stale = await post(pending);
  expect(stale.status).toBe(409);
  expect(await stale.text()).toContain("confirm Code Mode again");
  expect((await post({ ...plain, claudeCodeMode: true })).status).toBe(400);
  expect(next.ledger.createdPms).toEqual([]);
  const current = await snapshot();
  expect(current.bootId).not.toBe(previous.bootId);
  expect((await post(plain)).status).toBe(201);
  expect((await post({ ...plain, claudeCodeModeBootId: current.bootId })).status).toBe(201);
  expect(next.ledger.createdPms).toEqual([plain, { ...plain, claudeCodeMode: true }]);
  expect(old.ledger.createdPms).toEqual([]);
});
