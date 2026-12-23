import { expect, it } from "vitest";
import { chartTitleOf } from "./chart-title.ts";

it.each([
  ["pie title Quota\n \"a\" : 1", "Quota"],
  ["pie showData\n title Quota\n \"a\" : 1", "Quota"],
  ["%%{init: {}}%%\n%% title Not this\ngantt\n title Plan\n section S", "Plan"],
  ['xychart-beta\n title "Sent and done"\n line [1]', "Sent and done"],
  ["---\ntitle: 'Flow'\n---\nflowchart TD\n title --> B", "Flow"],
  ["flowchart TD\n title --> B", "mermaid"],
  ["erDiagram\n title ||--o{ B : has", "mermaid"],
  ["mindmap\n root\n  title page", "mermaid"],
])("names a drawing by its title and never by a node: %s", (source, title) => {
  expect(chartTitleOf("mermaid", source)).toBe(title);
});

it.each([
  [{ title: "Quota" }, "Quota"],
  [{ title: { text: ["Quota", "by month"], subtitle: "x" } }, "Quota by month"],
  [{ title: " " }, "vega-lite"],
  [{ hconcat: [{ title: "Left" }] }, "vega-lite"],
])("reads the title of a specification: %j", (spec, title) => {
  expect(chartTitleOf("vega-lite", JSON.stringify(spec))).toBe(title);
});
