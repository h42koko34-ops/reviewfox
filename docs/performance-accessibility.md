# Performance & accessibility (item 9)

Budgets live in `lib/expansions/perf-budget.ts` (`PERF_BUDGETS` +
`checkPerfBudgets`). Measurements are compared, never guessed: record the
tool, date, and route group with every number.

| Group | Routes | JS KB | CSS KB | LCP ms | TBT ms | CLS |
|---|---|---|---|---|---|---|
| public | `/`, `/login`, landing | 350 | 80 | 2500 | 300 | 0.1 |
| employee | `/employee/*` claim flow | 400 | 80 | 3000 | 350 | 0.1 |
| dashboard | `/dashboard`, `/super-admin` | 600 | 100 | 3500 | 500 | 0.1 |

JS/CSS KB = first-load for the route, measured the same way each time
(build output / Lighthouse network). LCP/TBT/CLS from Lighthouse mobile
(mid-tier Android, 4G) on staging.

## Baseline measurement — 2026-12-21 (local webpack build, dummy env)

`next build --webpack` succeeded (Turbopack cannot resolve through this
workspace's symlinked `node_modules`; that is a local-workspace artifact,
not an app issue). Whole-build static output (all routes combined, not
first-load per route):

- JS: 1964.5 KB raw / 612.3 KB gzip across 62 chunks
- CSS: 137.3 KB raw
- Fonts (woff2, Cairo+Inter subsets): 291.9 KB
- Largest chunks: 237.5 KB, framework 213.8 KB, 199.0 KB, 192.8 KB;
  dashboard page chunk 103.4 KB

These are not per-route first-load numbers, so they are recorded as a
baseline for chunk growth only. Per-route budget verification still needs
a staging Lighthouse run per group (public / employee / dashboard) before
claiming item 9's success criterion; do not infer pass/fail from the
combined totals above.

## Accessibility changes in this item

- `:focus-visible` outline (3px brand orange, 2px offset) in
  `app/globals.css` — keyboard/assistive focus is visible; pointer visuals
  unchanged.
- `.touch-target` utility (min 44×44px) applied to the PWA banner and
  offline-page actions; adopt it on small icon buttons as they are touched.
- `prefers-reduced-motion` was already honoured in `globals.css`
  (animations/transitions near-zero, smooth scroll off) — kept as is.
- Viewport zoom remains enabled in `app/layout.tsx` (no
  maximumScale/userScalable).

Still to verify on staging with a real device/keyboard: tab order through
login + claim flow, 200% zoom without horizontal scroll, contrast of muted
text on the glass cards, and RTL focus order.
