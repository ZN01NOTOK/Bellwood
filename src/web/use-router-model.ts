import { useCallback, useEffect, useRef, useState } from "react";
import { compareCausalStamp, type RouterSettings, type UpdateRouterSettingsRequest } from "../shared/index.ts";
import { useClient } from "./device-scope.tsx";

interface OptimisticSettings {
  settings: RouterSettings;
  confirmed: boolean;
}

function settingsCaughtUp(live: RouterSettings, saved: RouterSettings): boolean {
  if (live.rev !== undefined && saved.rev !== undefined) {
    return (
      compareCausalStamp(
        { rev: live.rev, writer: live.writer ?? "" },
        { rev: saved.rev, writer: saved.writer ?? "" },
      ) >= 0
    );
  }
  return live.vendor === saved.vendor && live.model === saved.model && live.effort === saved.effort;
}

/** The model that Router uses, with a choice shown at once. Saving rejects only for the latest choice, which is then taken back. */
export function useRouterModel(live: RouterSettings): { settings: RouterSettings; save: (next: UpdateRouterSettingsRequest) => Promise<void> } {
  const client = useClient();
  const [optimistic, setOptimistic] = useState<OptimisticSettings | null>(null);
  const seqRef = useRef(0);
  const aliveRef = useRef(true);
  const clientRef = useRef(client);
  clientRef.current = client;
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);
  useEffect(() => {
    seqRef.current += 1;
    setOptimistic(null);
  }, [client]);

  // Keep the last local choice until the snapshot's causal stamp (or legacy fields) catches up, so a stale echo cannot flip the picker back.
  const fresh = optimistic !== null && !(optimistic.confirmed && settingsCaughtUp(live, optimistic.settings));
  if (optimistic !== null && !fresh) setOptimistic(null);

  const save = useCallback(
    async (next: UpdateRouterSettingsRequest) => {
      const mine = ++seqRef.current;
      const isLatest = () => aliveRef.current && mine === seqRef.current && clientRef.current === client;
      setOptimistic({ settings: { ...next, updatedAt: live.updatedAt }, confirmed: false });
      try {
        const { settings } = await client.putRouterSettings(next);
        if (isLatest()) setOptimistic({ settings, confirmed: true });
      } catch (err) {
        if (!isLatest()) return;
        setOptimistic(null);
        throw err;
      }
    },
    [client, live.updatedAt],
  );
  return { settings: fresh ? optimistic.settings : live, save };
}
