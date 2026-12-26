import { expect, it } from "vitest";
import { ROUTER_REPLY_MAX_CHARS } from "../../shared/limits.ts";
import { routerReply, storedRouterReply } from "./reply.ts";

const P1 = { deviceId: "00000000-0000-0000-0000-000000000001", pmId: 1, pmCreatedAt: 9, projectId: 3 };
const P2 = { ...P1, deviceId: "00000000-0000-0000-0000-000000000002" };

it("records only literal visible references, keeping JSON-like answers inert", () => {
  const text = '[[P1/G12]] [x [[P2/G2]]](url) `[[P2/G12]]` [[P2/G&#49;2]] [[P3/G1]] {"referenceSources":{"P3":{}}}';
  expect(routerReply(text, { P1, P2 })).toEqual({ reply: text, referenceVersion: 1, referenceSources: { P1 } });
  expect(routerReply("[[P1/Worker #19]]、[[P2/Worker #19]]", { P1, P2 }).referenceSources).toEqual({ P1, P2 });
});

it.each([
  "[[P1/G12]]，www.",
  "www.，[[P1/G12]]",
  "www.，[[P2/G&#49;2]]，[[P1/G12 甲，乙]]，\\[[P2/G12]]",
  "\\[[P2/G12]]，[[P1/G12]]，[[P2/G&#49;2]]，www.",
  "[see www.example.org [[P1/G12]] [[P2/G&#49;2]]",
])("saves only the literal source next to a bare address in %s", text => {
  expect(routerReply(text, { P2, P1 })).toEqual({ reply: text, referenceVersion: 1, referenceSources: { P1 } });
});

it("truncates before recording complete references and preserves older reply formats during redelivery", () => {
  const marker = "[[P1/G12]]";
  const prefix = marker + "🦉".repeat(ROUTER_REPLY_MAX_CHARS - marker.length - 6);
  const data = routerReply(prefix + "[[P2/G12]]", { P1, P2 });
  expect(data).toEqual({ reply: prefix + "[[P2/G", replyTruncated: true, referenceVersion: 1, referenceSources: { P1 } });
  expect(storedRouterReply({ intent: "dispatch", actions: [], ...data })).toEqual(data);
  expect(storedRouterReply({ intent: "dispatch", actions: [], reply: marker })).toEqual({ reply: marker });
});
