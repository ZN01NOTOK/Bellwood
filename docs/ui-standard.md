# Bellwood UI standard

Bellwood's UI standard is defined as a typed, machine-checked contract in TypeScript rather than long-form prose.

## Single source of truth

- [`../src/shared/ui-tokens.ts`](../src/shared/ui-tokens.ts): Interface scales (`UI_SCALES`, `UI_SCALE_ROOT_PX`), four rem type tiers (`TYPE_SCALE_REM`), font stacks and weights, four border radii (`RADII_PX`, `ALLOWED_TAILWIND_RADII`), stroke widths (`STROKE_PX`), shell geometry (`SHELL_GEOMETRY_PX`), motion durations and easing (`MOTION_MS`, `MOTION_EASING`), solid opaque semantic color tokens (`SOLID_COLOR_TOKENS`), WCAG contrast pairs (`CONTRAST_PAIRS`), banned scarlet hexes (`FORBIDDEN_SCARLET_HEXES`), and the exhaustive optical-only alpha allowlist (`OPTICAL_ALPHA_ALLOWLIST`).
- [`../src/shared/ui-rules.ts`](../src/shared/ui-rules.ts): Structured `ui:*` aesthetic and interaction invariants (`UI_RULES`, `UI_RULE_IDS`), containment choice matrix (`CONTAINMENT_MATRIX`), action hierarchy (`ACTION_HIERARCHY`), eight solid interaction states (`INTERACTION_STATES`), and the four-tier confirmation ladder (`CONFIRMATION_TIERS`).

## Automated enforcement

- [`../src/web/ui-contract.test.ts`](../src/web/ui-contract.test.ts) and [`../src/web/ui-contract.baseline.json`](../src/web/ui-contract.baseline.json): Bidirectional CSS `:root` / `@theme` / scale / `limits.ts` / macOS `MainWindowController.swift` sync, WCAG contrast checks, and decreasing per-file caps for bare hex literals, off-scale radii, off-scale font sizes, raw `cubic-bezier(...)`, and non-allowlisted alpha/opacity.
- [`../src/web/web-guard.test.ts`](../src/web/web-guard.test.ts): Tailwind radius allowlist, 1px hairline borders, banned scarlet literals and solid red buttons, compositor-safe infinite animations, and Tailwind 4 focus-outline conflict checks.
- [`../src/web/lib/palette.test.ts`](../src/web/lib/palette.test.ts): 24-hue PM accent palette, Router honey send colors, lightest-pixel wood texture contrast, Task Graph opaque mineral fills, and WCAG contrast verification.
- [`../src/web/ui-scale.test.tsx`](../src/web/ui-scale.test.tsx) and [`../src/web/ui/ui-standard.test.tsx`](../src/web/ui/ui-standard.test.tsx): Interface scale persistence, rem sizing discipline, shared primitives, desktop top bar, dialog/drawer scrim boundaries, and touch/safe-area non-regression baselines.
- [`../src/code-hygiene.test.ts`](../src/code-hygiene.test.ts) and [`../scripts/middle-dot-guard.ts`](../scripts/middle-dot-guard.ts): Repository-wide `U+00B7` middle-dot separator ban across production code, living documentation, and SVG diagrams.

## Visual review

- Run `pnpm ui:polish` for automated Playwright measurements and blind visual scoring driven directly by `src/shared/ui-tokens.ts` and `src/shared/ui-rules.ts` (`test/ui-polish/rubric.ts`, `test/ui-polish/judge-prompt.ts`, and [style-brief.md](ui-polish/baseline/style-brief.md)).
- Verify desktop changes on a real browser render across `1440x900` and `960x560` at both `Default` and `XL` interface scales.

## Update rule

- Change tokens or cross-screen rules in `src/shared/ui-tokens.ts` or `src/shared/ui-rules.ts` first, then update `src/web/styles.css` and components to match.
- Do not add per-page feature specs, REST endpoints, SQLite tables, or status logs to this index; keep behavioral contracts in source modules and tests.
