# Baseline style brief

Baseline screenshot: `docs/ui-polish/baseline/baseline.png` (`chat.normal@desktop`, `1440x900` desktop viewport at 2x device pixel ratio, at a 16px root, the current `Default` interface scale).

This brief anchors visual DNA for `S1` through `S6` in `pnpm ui:polish`. Machine-enforced values live in `src/shared/ui-tokens.ts` and `src/shared/ui-rules.ts` (indexed in `docs/ui-standard.md`); when this brief and the TypeScript contract disagree, the TypeScript contract wins.

## What the baseline governs

- **Theme.** Review light and dark surfaces side by side. The archived screenshot predates the dual palette.
- **Not a 9-point ceiling.** The baseline screen itself scores around 6 to 7 points and needs the same polish pass as every other screen. Matching its flaws is not the goal. Rubric guard tests in `test/ui-polish/rubric.test.ts` match the literal test strings `风格基因` and `6, 7 分`.
- **No locked pixel dimensions.** Column widths, padding, row heights, and whitespace ratios do not need to match the baseline image pixel-for-pixel; cleaner proportions and breathing room within the tokens of `src/shared/ui-tokens.ts` and `src/shared/ui-rules.ts` are improvements.

## Review focus across S1–S6

- **S1 Color** Use solid neutral surfaces with blue desktop user bubbles and primary actions, red desktop destructive actions, and white text on both fills. Keep semantic colors for links, status, data and vendor marks.
- **S2 Type scale** Use the registered rem scale, native UI and monospace stacks, and weights 400, 500, 600 and 700.
- **S3 Spacing rhythm:** Consistent padding and row heights across sibling regions, single left-edge alignment per column (or deliberate >= 12px indents), and no cramped regions compressed by more than half.
- **S4 Shape, lines, and depth** Use pill controls, circular icon buttons, concentric menu corners, 1px hairlines, and soft shadows only on floating layers and selected pills.
- **S5 Information density:** Compact navigation (at most two text lines with `truncate` + `title`), spacious reading columns, folded tool steps and long Task Graph chains by default.
- **S6 Copy and tone:** Concise sentence-case English shell chrome, unified status verbs with Unicode ellipsis (`…`), layout spacing instead of middle dots/pipes/slashes, and zero explanatory gray captions.
