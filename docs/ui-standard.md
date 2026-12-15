# Bellwood UI standard

Bellwood's UI standard is a typed, machine-checked contract in TypeScript covering spatial rhythm, typography roles, concentric geometry, controls, and cross-view status consistency.

## Single source of truth

- [`../src/shared/ui-tokens.ts`](../src/shared/ui-tokens.ts): Interface scales (`UI_SCALES`, `UI_SCALE_ROOT_PX`), 4px rem spatial grid (`SPACE_REM`, `SEMANTIC_SPACING_REM`, `PHYSICAL_PX_ALLOWLIST`), rem type scale (`TYPE_SCALE_REM`), semantic type roles (`TYPE_ROLES`, `ALLOWED_LINE_HEIGHTS`, `FONT_STACKS`, five Lato `FONT_WEIGHTS`: 400/500/600/700/900), three harmonic border radii (`RADII_PX`: 4/8/12px, `CONCENTRIC_RADIUS_TOLERANCE_PX`, `ALLOWED_TAILWIND_RADII`), control/icon/avatar ladders (`CONTROL_HEIGHT_REM`, `ICON_SIZE_REM`, `AVATAR_SIZE_REM`), stroke widths (`STROKE_PX`), shell geometry (`SHELL_GEOMETRY_PX`), motion tokens (`MOTION_MS`, `MOTION_EASING`), solid opaque color tokens (`SOLID_COLOR_TOKENS` including Settings neutral surface/card tokens, cobalt/emerald/plum control and tag accents, and the solid wood top-bar and list search fields, `CONTRAST_PAIRS`), banned scarlet hexes (`FORBIDDEN_SCARLET_HEXES`), and the exhaustive optical-only alpha allowlist (`OPTICAL_ALPHA_ALLOWLIST`).
- [`../src/shared/ui-rules.ts`](../src/shared/ui-rules.ts): Structured `ui:*` invariants (`UI_RULES`, `UI_RULE_IDS`) including spatial grid, semantic type roles, concentric radii, unified controls/icons, keyline and rem bleed, and single-source work status, plus `CONTAINMENT_MATRIX`, `ACTION_HIERARCHY`, `INTERACTION_STATES`, and `CONFIRMATION_TIERS`.
- [`../src/web/ui/panel.tsx`](../src/web/ui/panel.tsx) and [`../src/web/work-status.ts`](../src/web/work-status.ts): Shared panel layout primitives (`PanelHeader`, `PanelBody`, `PanelSection`, `PanelSectionHeader`, `PanelRow`, `PanelState`) and single-source status resolution (`resolveWorkerHeaderStatus`, `findBoundTaskNode`).

## Automated enforcement

- [`../src/web/ui-contract.test.ts`](../src/web/ui-contract.test.ts) and [`../test/ui-hig-guard.ts`](../test/ui-hig-guard.ts): Bidirectional `:root` / `@theme` / `@utility type-*` / scale / `limits.ts` / macOS `MainWindowController.swift` sync, WCAG contrast checks, zero-tolerance bare hex / off-scale radius / off-scale font / raw `cubic-bezier` / non-allowlisted alpha / `--text-body` hijack bans (the document `body` carries the single reading size that chat, Router, and portaled Settings inherit), and zero-slack monotonic baselines for layout physical px and raw motion durations.
- [`../src/web/web-guard.test.ts`](../src/web/web-guard.test.ts): Harmonic radius allowlist, 1px hairline borders, banned colored left or right accent bars, banned scarlet literals and solid red buttons, compositor-safe infinite animations, Tailwind 4 focus-outline conflict checks, `button.tsx` icon defaults, and zero-slack off-grid spacing guards.
- [`../src/web/lib/palette.test.ts`](../src/web/lib/palette.test.ts): 24-hue PM accent palette, Router honey send colors, lightest-pixel wood texture contrast, Task Graph Overview fills and status pills on the Settings emerald/cobalt/plum/amber/brick/neutral palette, and WCAG contrast verification.
- [`../src/web/ui-scale.test.tsx`](../src/web/ui-scale.test.tsx), [`../src/web/ui/ui-standard.test.tsx`](../src/web/ui/ui-standard.test.tsx), [`../src/web/ui/panel.test.tsx`](../src/web/ui/panel.test.tsx), and [`../src/web/work-status.test.ts`](../src/web/work-status.test.ts): Scale persistence, shared primitives, desktop top bar, scrim boundaries, touch/safe-area non-regression baselines, and cross-view status consistency.
- [`../src/code-hygiene.test.ts`](../src/code-hygiene.test.ts) and [`../scripts/middle-dot-guard.ts`](../scripts/middle-dot-guard.ts): Repository-wide `U+00B7` middle-dot separator ban across production code, living documentation, and SVG diagrams.

## Themes and activity

**Settings → General → Theme** stores Original, Bay Blue or Carbon locally. Missing or unrecognized preferences fall back to Original. Retain the stored value across upgrades. Check theme changes with portaled controls, file previews, code, charts and terminals already open.

Keep the Carbon project list compact. At Default the row measures 31px, with an 18px avatar and an 8px gap before the 14px name. A working selection shimmers on its text alone. The 48px rail bell cycles through 40 frames at 80ms per frame. The 5 by 5 loading indicator uses 36 frames at 90ms per frame. Both use fixed viewports and show the first frame with reduced motion. Keep graph Overview nodes static and expose step status through the leading icon, tooltip and accessible name. Verify that reduced motion leaves all feedback legible.

For managed images, check fast and slow loads, retry after a network failure, and a confirmed missing stored copy. A failed retry must stay in the current view. Project files and external URLs never receive a stored-copy probe.

## Visual review

- Run `pnpm ui:polish` for automated Playwright measurements (`concentric-radius`, `header-keyline-sync`, `header-button-uniformity`, `type-role-combo`, `status-icon-sync`, `ragged-edge` 1.5–12px, and layout checks) and blind visual scoring driven directly by `src/shared/ui-tokens.ts` and `src/shared/ui-rules.ts` (`test/ui-polish/rubric.ts`, `test/ui-polish/judge-prompt.ts`, and [style-brief.md](ui-polish/baseline/style-brief.md)).
- Verify desktop changes on a real browser render across `1440x900` and `960x560` at both `Default` and `XL` interface scales, side by side with the main conversation view: the standard is the floor, and the screen must also look right against it.

## Update rule

- Change tokens or cross-screen rules in `src/shared/ui-tokens.ts` or `src/shared/ui-rules.ts` first, then update `src/web/styles.css` and components to match.
- Keep this index concise (under 50 lines); put behavioral contracts in source modules and tests rather than per-page prose.
