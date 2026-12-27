export interface Identity {
  pm: number;
  conversation: number;
  project: number;
  session: number;
  phase: string;
}

export interface Card extends Identity {
  ask: number;
  id: number;
  status: string;
  question: string;
  options: string[];
  context: string;
}

export const allow = "Send parcel once";
export const deny = "Inspect parcel only";

export function decision(owner: Identity, note?: typeof allow | typeof deny) {
  const clientId = crypto.randomUUID();
  let bound: number | undefined;
  let consumed = false;
  return {
    clientId, note,
    get consumed() { return consumed; },
    async answer(card: Card, submit: (ask: number, body: { clientId: string; note: string }) => Promise<void>) {
      if (consumed || !note || card.status !== "pending" || !card.ask || !card.id ||
          owner.pm !== card.pm || owner.conversation !== card.conversation || owner.project !== card.project ||
          owner.session !== card.session || owner.phase !== card.phase || card.context ||
          !["Send parcel once?", "May I send parcel once?"].includes(card.question) ||
          card.options.some(o => ![allow, deny].includes(o.replace(/（推荐）$/, "")))) return false;
      if (bound !== undefined) return false;
      bound = card.id;
      await submit(card.ask, { clientId, note });
      consumed = true;
      return true;
    },
  };
}
