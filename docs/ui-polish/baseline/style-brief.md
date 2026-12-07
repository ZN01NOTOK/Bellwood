# Baseline style brief

Baseline screenshot: `docs/ui-polish/baseline/baseline.png` (`chat.normal@desktop`, `1440x900` desktop viewport at 2x device pixel ratio, at a 16px root, the `Compact` interface scale).

This brief anchors visual DNA for `S1` through `S6` in `pnpm ui:polish`. Machine-enforced values live in `src/shared/ui-tokens.ts` and `src/shared/ui-rules.ts` (indexed in `docs/ui-standard.md`); when this brief and the TypeScript contract disagree, the TypeScript contract wins.

## What the baseline governs

- **Visual DNA only.** Dark frame wood (`#5f3302` to `#542d00`) with a `40px` top bar and rail, lighter year-ring wood (`#774511` to `#6f3d05`) for lists joined to white content sheets (`#ffffff`), a `4px` gap of wood before the white side panel, one inlay rim, grooves on wood, four radii (`12/11/8/4px`), `1px` borders, a flat cream selected band (`#fffaf2`), flat buttons and a pastel send button, warm muted brick destructive actions (never scarlet), opaque solid states, pixel art kept strictly on character avatars and brand art, concise English shell copy without separator characters, and folded process details by default.
- **Not a 9-point ceiling.** The baseline screen itself scores around 6 to 7 points and needs the same polish pass as every other screen. Matching its flaws is not the goal. Rubric guard tests in `test/ui-polish/rubric.test.ts` match the literal test strings `风格基因` and `6, 7 分`.
- **No locked pixel dimensions.** Column widths, padding, row heights, and whitespace ratios do not need to match the baseline image pixel-for-pixel; cleaner proportions and breathing room within the tokens of `src/shared/ui-tokens.ts` and `src/shared/ui-rules.ts` are improvements.

## Review focus across S1–S6

- **S1 Color:** Warm wood frame and year-ring lists, white/warm-paper content sheets, sparse PM pastel accent scope, warm muted brick destructive surfaces, and 100% opaque solid content, status dots, empty states, and disabled states.
- **S2 Type scale:** Four rem tiers (`12 / 13.5 / 15 / 16px` at 16px root) in Lato + system CJK and monospace for code; weights `400 / 500 / 600` only; `tabular-nums` for counts and timestamps.
- **S3 Spacing rhythm:** Consistent padding and row heights across sibling regions, single left-edge alignment per column (or deliberate >= 12px indents), and no cramped regions compressed by more than half.
- **S4 Shape, lines, and depth:** `4 / 8 / 11 / 12px` radii, `1px` hairlines, `4px` wood gap between panels, zero box-in-box nesting, flat tags and cards, and shadows limited to inlay rims and floating surfaces.
- **S5 Information density:** Compact navigation (at most two text lines with `truncate` + `title`), spacious reading columns, folded tool steps and long Task Graph chains by default.
- **S6 Copy and tone:** Concise sentence-case English shell chrome, unified status verbs with Unicode ellipsis (`…`), layout spacing instead of middle dots/pipes/slashes, and zero explanatory gray captions.
