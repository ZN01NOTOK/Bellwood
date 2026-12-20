# Bellwood UI standard

Bellwood's UI standard is a typed, machine-checked contract in TypeScript covering spatial rhythm, typography roles, concentric geometry, controls, and cross-view status consistency.

## Single source of truth

- [`../src/shared/ui-tokens.ts`](../src/shared/ui-tokens.ts): Interface scales (`UI_SCALES`, `UI_SCALE_ROOT_PX`), 4px rem spatial grid (`SPACE_REM`, `SEMANTIC_SPACING_REM`, `PHYSICAL_PX_ALLOWLIST`), rem type scale (`TYPE_SCALE_REM`), semantic type roles (`TYPE_ROLES`, `ALLOWED_LINE_HEIGHTS`, `FONT_STACKS`, native `FONT_WEIGHTS` of 400/500/600/700), corner radii (`RADII_PX`: 4/8/12/16/20/24/28/9999px, `CONCENTRIC_RADIUS_TOLERANCE_PX`, `ALLOWED_TAILWIND_RADII`), control/icon ladders (`CONTROL_HEIGHT_REM`, `ICON_SIZE_REM`), stroke widths (`STROKE_PX`), shell geometry (`SHELL_GEOMETRY_PX`), motion tokens (`MOTION_MS`, `MOTION_EASING`), solid opaque color tokens (`SOLID_COLOR_TOKENS`, `DARK_COLORS`, `CONTRAST_PAIRS`), banned scarlet hexes (`FORBIDDEN_SCARLET_HEXES`), and the exhaustive optical-only alpha allowlist (`OPTICAL_ALPHA_ALLOWLIST`).
- [`../src/shared/ui-rules.ts`](../src/shared/ui-rules.ts): Structured `ui:*` invariants (`UI_RULES`, `UI_RULE_IDS`) including spatial grid, semantic type roles, concentric radii, unified controls/icons, keyline and rem bleed, and single-source work status, plus `CONTAINMENT_MATRIX`, `ACTION_HIERARCHY`, `INTERACTION_STATES`, and `CONFIRMATION_TIERS`.
- [`../src/web/ui/panel.tsx`](../src/web/ui/panel.tsx) and [`../src/web/work-status.ts`](../src/web/work-status.ts): Shared panel layout primitives (`PanelHeader`, `PanelBody`, `PanelSection`, `PanelSectionHeader`, `PanelRow`, `PanelState`) and single-source status resolution (`resolveWorkerHeaderStatus`, `findBoundTaskNode`).

## Desktop workbench

The sidebar groups projects by computer on Router and conversation pages. At Default, 12px semibold headings use `--list-ink` for computer names and `--muted-foreground` for Pinned and Archived. Indent only the 13.5px regular project names by 0.5rem. The sidebar defaults to 16.25rem, with a 25rem work panel and a 1px divider. Compact windows open the same navigation in a drawer. The macOS shell reserves a 44px drag region above the sidebar and matches the resolved page theme.

The 16px Default root gives desktop chat, Router, Worker reports, and drafts 15px regular text, with 1.625 line height for bubbles and 1.65 for Markdown. Message code uses 14px, secondary labels 13.5px and metadata 12px. All scale with the root. Coarse pointers retain the 16px input floor.

The conversation header is 44px tall with 2rem circular icon controls. Single-line fields, buttons, tabs, sidebar rows, Settings categories and dropdown triggers are pills; icon-only buttons are circles; text and dividers have no shape. Multiline fields use 12px corners. Desktop Profile follows the sidebar from header to bottom. Profile and Settings group rows with spacing, use solid hover fills on interactive targets and blue tracks for enabled switches. Controls, chips and tags are separated by fill alone, never by a 1px outline; dividers, field focus rings and graph nodes keep their lines. Desktop composers use 28px corners and circular actions in every column. Composers and New PM text fields change fill on focus. Tab or Shift+Tab entry also shows a 2px neutral `--composer-line-focus` outline with a 2px offset until blur or pointer press. In New PM, selecting a menu option by keyboard also shows this outline on the field that receives focus. Automatic focus and typing alone leave the outline off. In forced colors, the focused text field shows an inset 2px system Highlight outline. Decision replies and mobile composers keep a 2px focus ring. Selected rows, tabs and categories fill their pill and carry `--shadow-selected`, the only shadow outside overlays. Message bubbles use 24px corners. Decision options wrap inside 16px corners with 1rem horizontal padding. Each card has its own pill reply field. The terminal shares the conversation background and has one top hairline.

The desktop New PM dialog uses the Settings surface with 20px corners, a scrolling body and fixed actions. Folder and select controls share a 16rem column and a 2rem height, with at least 44px touch targets. Memory keeps vertical resizing.

## Automated enforcement

- [`../src/web/ui-contract.test.ts`](../src/web/ui-contract.test.ts) and [`../test/ui-hig-guard.ts`](../test/ui-hig-guard.ts): Bidirectional `:root` / `@theme` / `@utility type-*` / scale / `limits.ts` / macOS `MainWindowController.swift` sync, WCAG contrast checks, zero-tolerance bare hex / off-scale radius / off-scale font / raw `cubic-bezier` / non-allowlisted alpha / `--text-body` hijack bans (the document `body` carries the single reading size that chat, Router, and portaled Settings inherit), and zero-slack monotonic baselines for layout physical px and raw motion durations.
- [`../src/web/web-guard.test.ts`](../src/web/web-guard.test.ts): Harmonic radius allowlist, 1px hairline borders, banned colored left or right accent bars, banned scarlet literals and solid red buttons, compositor-safe infinite animations, Tailwind 4 focus-outline conflict checks, `button.tsx` icon defaults, and zero-slack off-grid spacing guards.
- [`../src/web/lib/palette.test.ts`](../src/web/lib/palette.test.ts): Chart category contrast, graph fills and status pills.
- [`../src/web/ui-scale.test.tsx`](../src/web/ui-scale.test.tsx), [`../src/web/ui/ui-standard.test.tsx`](../src/web/ui/ui-standard.test.tsx), [`../src/web/ui/panel.test.tsx`](../src/web/ui/panel.test.tsx), and [`../src/web/work-status.test.ts`](../src/web/work-status.test.ts): Scale persistence, shared primitives, desktop top bar, scrim boundaries, touch/safe-area non-regression baselines, and cross-view status consistency.
- [`../src/code-hygiene.test.ts`](../src/code-hygiene.test.ts) and [`../scripts/middle-dot-guard.ts`](../scripts/middle-dot-guard.ts): Repository-wide `U+00B7` middle-dot separator ban across production code, living documentation, and SVG diagrams.

## Themes and activity

App-level Settings uses a bounded dialog over the inactive workbench on roomy viewports, a full-window surface when space is tight, and the existing drill-down pages on phones. Categories and the current title stay accessible while the content scrolls.

**Settings → General → Theme** stores Dark, Light or System locally. System follows OS changes and is the default. The initial HTML resolves the preference synchronously before the application loads. Unknown values remain untouched. Verify changes with portaled controls, file previews, charts and terminals already open.

The four scale roots are 14.5, 16 (Default), 17.5 and 19px. Use system UI and monospace stacks. Use neutral pill buttons, 32px option rows inside a 20px menu with 4px padding, and a checkmark for selection. Use a 16px radius for wrapping options. Reserve color for status, data, vendor marks and link text, which is `--link` blue with a thin `currentColor` underline and no external-link icon.

Desktop notification dots for Router, projects, the work panel, Settings and Resources use `--attention` across themes, hover, focus and selection. Warnings, errors, connection and activity indicators keep their status colors. Use a thin vector ring for activity without text and a shimmer for progress labels. Respect reduced motion. Keep graph Overview nodes static and expose step status through the leading icon, tooltip and accessible name.

For managed images, check fast and slow loads, retry after a network failure, and a confirmed missing stored copy. A failed retry must stay in the current view. Project files and external URLs never receive a stored-copy probe.

## Visual review

- Run `pnpm ui:polish scan` to build and measure real controls in isolated Chromium. The quick pass pairs 1440x900 Default light with 960x560 XL dark and samples desktop touch. Use `--full` for both scales and themes at each size. Filter with `--only worker,new-pm` or any [scene IDs](../test/ui-polish/scan-spec.ts). Use `pnpm -s ui:polish scan --json` for automation. Violations and missing coverage exit nonzero with the operation, actual and expected values and a temporary screenshot when available.
- The [browser checks](../test/browser/hig-geometry.browser.ts) inject faults into real controls. The scanner distinguishes keyboard and pointer transfer from Model to Custom. It samples the stroke and gap at each side's midpoint for keyboard outlines on New PM fields and desktop composer frames. During a pending Trigger update it compares the switch with and without its loading ring. The Resources confirmation switch only needs to be disabled while waiting. Memory clipping uses line geometry and hit tests. Use `pnpm ui:polish shots` for general geometry and type combinations and the [visual review](ui-polish/baseline/style-brief.md) for optical judgment.
- Verify desktop changes on a real browser render across `1440x900` and `960x560` at both `Default` and `XL` interface scales, side by side with the main conversation view: the standard is the floor, and the screen must also look right against it.

## Update rule
- Change tokens or cross-screen rules in `src/shared/ui-tokens.ts` or `src/shared/ui-rules.ts` first, then update `src/web/styles.css` and components to match.
- Keep this index concise (under 50 lines); put behavioral contracts in source modules and tests rather than per-page prose.
