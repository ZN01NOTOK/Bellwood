import { describe, expect, it } from "vitest";
import { WORK_REFERENCE_NAME_MAX_CHARS } from "./limits.ts";
import { markdownParser } from "./markdown.ts";
import type { MdNode } from "./sent-files.ts";
import { messageReferenceVersion, processWorkReferences, type WorkReference, type WorkReferenceContext } from "./work-references.ts";

const source = { deviceId: "11111111-aaaa-bbbb-cccc-000000000001", pmId: 2, pmCreatedAt: 7, projectId: 3 };
const remote = { ...source, deviceId: "11111111-aaaa-bbbb-cccc-000000000002" };
const local = { referenceVersion: 1, source };

function collect(markdown: string, context: WorkReferenceContext = local) {
  const refs: WorkReference[] = [];
  processWorkReferences(markdownParser.parse(markdown) as MdNode, context, (ref) => { refs.push(ref); }, markdown);
  return refs;
}

describe("explicit work references", () => {
  it("requires a known version and a message that can carry an agent response", () => {
    const meta = { referenceVersion: 1 };
    expect(messageReferenceVersion({ sender: "agent", kind: "text", meta })).toBe(1);
    expect(messageReferenceVersion({ sender: "system", kind: "worker", meta: { ...meta, event: "report" } })).toBe(1);
    expect(messageReferenceVersion({ sender: "pm", kind: "text", meta })).toBeUndefined();
    expect(messageReferenceVersion({ sender: "user", kind: "text", meta })).toBeUndefined();
    expect(messageReferenceVersion({ sender: "system", kind: "text", meta })).toBeUndefined();
    expect(messageReferenceVersion({ sender: "agent", kind: "tool", meta })).toBeUndefined();
    expect(messageReferenceVersion({ sender: "agent", kind: "text", meta: null })).toBeUndefined();
    for (const referenceVersion of [undefined, 0, "1", 2]) expect(collect("[[G12]]", { source, referenceVersion })).toEqual([]);
  });

  it("replaces only complete markers, retaining the original text around them", () => {
    const markdown = "Worker #19、[[Worker #19 修复]]，[[G12]][[G1";
    const tree = markdownParser.parse(markdown) as MdNode;
    processWorkReferences(tree, local, ({ label }) => ({ type: "link", url: "", children: [{ type: "text", value: label }] }), markdown);
    expect(tree.children![0]!.children).toEqual([
      { type: "text", value: "Worker #19、" },
      { type: "link", url: "", children: [{ type: "text", value: "Worker #19 修复" }] },
      { type: "text", value: "，" },
      { type: "link", url: "", children: [{ type: "text", value: "G12" }] },
      { type: "text", value: "[[G1" },
    ]);
  });

  it("resolves project references in paragraphs, lists, quotes and tables", () => {
    expect(collect("[[Worker #19]]\n\n- [[G12 支付修复]]\n\n> [[Worker #21 review]]\n\n|Name|\n|---|\n|[[G1]]|")).toEqual([
      { kind: "worker", workerId: 19, source, label: "Worker #19" },
      { kind: "group", groupId: 12, source, label: "G12 支付修复" },
      { kind: "worker", workerId: 21, source, label: "Worker #21 review" },
      { kind: "group", groupId: 1, source, label: "G1" },
    ]);
  });

  it("keeps project and Router syntax separate, including when two devices have the same ids", () => {
    const text = "[[P1/Worker #19]] [[P2/Worker #19]] [[P2/G12 复核]] [[P3/G1]] [[G2]]";
    const referenceSources = { P1: source, P2: remote };
    expect(collect(text, { referenceVersion: 1, referenceSources })).toEqual([
      { kind: "worker", workerId: 19, source, code: "P1", label: "Worker #19" },
      { kind: "worker", workerId: 19, source: remote, code: "P2", label: "Worker #19" },
      { kind: "group", groupId: 12, source: remote, code: "P2", label: "G12 复核" },
    ]);
    expect(collect(text)).toEqual([{ kind: "group", groupId: 2, source, label: "G2" }]);
    expect(collect(text, { referenceVersion: 1, referenceSources: undefined })).toEqual([]);
    for (const invalid of [null, { ...source, pmCreatedAt: 0 }, { ...source, deviceId: "self" }, { ...source, projectId: -1 }]) {
      expect(collect(text, { referenceVersion: 1, source: invalid })).toEqual([]);
    }
  });

  it.each([
    "Worker #19 G12 PR #18", "[[worker #19]]", "[[G0]]", "[[Worker #01]]", "[[G-1]]", "[[G1.2]]", "[[G9007199254740992]]",
    "[[G1 name\ncontinued]]", "[[G1 [[Worker #19]]]]", "[[G1 **[[G2]]**]]", "[[G1 **name**]]",
    "[[G1 [x](https://example.com)]]", "[[G1 ![x](./x.png)]]", "[[G1 https://example.com]]",
    "`[[G1]]`", "```txt\n[[G1]]\n```", "    [[G1]]", "[[[G1]]](./a)", "![[[G1]]](./a)", "[[[G1]]][a]\n\n[a]: ./a",
    "[[Worker #1", "[[G1]", "[[G1 " + "a".repeat(WORK_REFERENCE_NAME_MAX_CHARS + 1) + "]]",
  ])("keeps %j inert", (text) => expect(collect(text)).toEqual([]));

  it("requires literal delimiters and digits even with identical rendered text next to the marker", () => {
    for (const raw of ["\\[\\[G12\\]\\]", "&#91;&#91;G12&#93;&#93;", "[[G&#49;2]]", "\\[[G12]]", "[[G12]\\]"]) {
      expect(collect(raw)).toEqual([]);
      const markdown = "> " + raw + " [[G12]] " + raw + "\n> [[G12]]";
      const tree = markdownParser.parse(markdown) as MdNode;
      processWorkReferences(tree, local, () => ({ type: "text", value: "ok" }), markdown);
      expect(tree.children![0]!.children![0]!.children!.map((node) => node.value).join("")).toBe("[[G12]] ok [[G12]]\nok");
    }
  });

  it("does not let decoded opening brackets hide the next real reference", () => {
    expect(collect("\\[\\[ example [[G12]]")).toEqual([{ kind: "group", groupId: 12, label: "G12", source }]);
  });

  it("counts name length in code points", () => {
    const label = "Worker #1 " + "🦉".repeat(WORK_REFERENCE_NAME_MAX_CHARS);
    expect(collect("[[" + label + "]]")[0]?.label).toBe(label);
  });
});
