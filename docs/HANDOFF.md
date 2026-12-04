# handoff

Read this first if you're picking pullo up in a new session. Last updated 2026-12-04.

## what pullo is

A cloud coding agent: point it at a GitHub repo, it works in a sealed Docker sandbox, reruns the
repo's tests with only its diff applied, and opens the PR. Forked from
[weft](https://github.com/avichal-08/weft) by avichal-08, with his permission. The core design
(sandbox, verify step, GitHub App publishing, evals) is his. Pullo is the rebrand plus everything
after it.

## status right now

- **Nothing is committed yet.** The repo was `git init`-ed fresh on `main`. The plan is one initial
  commit after the rebrand, crediting weft. Everything below is uncommitted work in the tree.
- **Rename is done.** weft to pullo everywhere: `@pullo/*` packages, `PULLO_*` env vars,
  `pullo-sandbox` images, branch prefix `pullo/`, cookie and labels. The only weft names left on
  purpose are `avichal-08/weft-playground` and `weft-fixture`, because tests and evals clone them,
  and the credit lines.
- **Brand is locked: Pixel Coop.** Spec in [`DESIGN.md`](../DESIGN.md). It's built into
  `apps/web` as real components.
- **Checks:** `pnpm check` passes (29/29: lint, typecheck, unit tests), prettier is clean, and
  `next build` passes. Web was checked by eye at 1440px and 375px, light and dark: landing, login,
  404 and the OG image.
- **Not exercised:** anything that needs Docker (integration tests, sandbox build) or Redis/Neon
  (the real chat flow). The `/chat` and session pages were restyled but not seen running with
  data, since that needs a password hash, session secret and the API up.

## current changes (uncommitted)

### rebrand and repo hygiene

- 171 files renamed weft to pullo.
- `.gitattributes` forces LF. Repo `core.autocrlf=false`.
- `apps/worker/src/{clone,publish,install-cache}.ts` force `core.autocrlf=false` on host git
  calls. That was the root cause of two failing worker tests on Windows (CRLF in cloned files
  and in hashes).
- README rewritten in Abhilash's voice with honest credit. Eval numbers are labelled as weft's
  runs before the fork.
- Removed weft brand PNGs and the old brand explorations. `docs/brand/pixel-coop-v3.html` stays
  as the static reference.

### design system in apps/web

- `lib/pixel/sprites.ts`: the palette, 16×16 hinted sprites (`S16`), props (`PROPS`), test eggs
  (`EGGS`), a pixel font, and `toRects`, which merges runs so SVGs stay small.
- `lib/pixel/chick.ts`: the procedural 24×24 chick, 7 poses, plus frame timing (`ANIM`).
- `lib/pixel/scenes.ts`: the Bayer-dithered canvas scene kit and every scene: hero day/night,
  dusk, sunrise, minis, and the meadow strips used under app pages.
- `lib/pixel/svg.ts`: a grid to SVG string helper, for the OG image.
- `components/pixel/`:
  - `Chick`, `Sprite`, `Prop`, `Egg`, `EggCarton` (server SVG)
  - `AnimatedChick` (client)
  - `Scene` (client canvas with parallax, theme-aware, honours reduced motion)
- Theme:
  - `lib/theme-script.ts` is a no-flash inline script in the root layout. Light is the default.
    It writes `data-theme` on `<html>` and saves to `localStorage['pullo-theme']`.
  - `lib/theme.ts` has `useTheme`, `setTheme` and `useReducedMotion`.
  - `components/theme-toggle.tsx`.
- `app/globals.css` holds tokens for `[data-theme=light|dark]` (no more prefers-color-scheme),
  pixel, grain and animation utilities. The accent is now the yolk text colour.
- Fonts:
  - General Sans from the Fontshare stylesheet (external link, not self-hosted).
  - Geist Mono and Pixelify Sans through next/font.
- Landing (`app/page.tsx` + `components/landing/*`):
  - hero with a parallax scene and a clickable demo app
  - scroll-reveal statement
  - fence walk
  - bento with live animations
  - evals with a pixel 94%
  - "run it" plans
  - sunrise CTA and footer
- App chrome:
  - pixel logo
  - sidebar rows with a status chick plus a status dot
  - login on the hero scene
  - new chat on a meadow strip
  - 404 with the empty-shell prop
  - commit button is `bg-fg`
  - gradient borders and glows removed
  - new `icon.svg` and `opengraph-image.tsx`
- Deleted `components/landing/pixel-field.tsx` and `turn-demo.tsx`.

## known issues and loose ends

1. **Next.js 16.4.1 has a published security advisory.** `next dev` and `next build` print an
   upgrade notice and stop once, then go through on a retry. The upgrade has not been run. Decide
   whether to bump Next before deploying.
2. `docs/media/architecture.png` still says "weft - high level design". Redraw it as pullo, or
   swap it for a mermaid block in the README.
3. No LICENSE. weft has none, so get written permission or an MIT license from avichal-08
   before making the repo public.
4. `github.com/abhilash2429/pullo` and `ghcr.io/abhilash2429/pullo` are assumed locations. Create
   the repo there or update the links (landing `REPO` constant, README, CI, deploy docs).
5. `SITE_URL` defaults to `https://pullo.example.com`.
6. General Sans loads from api.fontshare.com at runtime. If that matters (privacy, offline,
   CSP), self-host the woff2 files with `next/font/local`.
7. Inner app screens (chat view, work log, changes panel, diff, commit dialog) only got token
   and colour fixes, not a full Pixel Coop pass. The status chicks and egg cartons in the landing
   demo aren't wired into the real run UI yet.
8. The landing demo, numbers and PR are samples, and the footer says so.

## roadmap

### now (before the first commit)

- Decide on the Next upgrade (issue 1).
- Fix the architecture image (issue 2).
- `git status` review, then one initial commit: "pullo: rebrand of weft by avichal-08".

### next (make the product match the landing)

- Real run UI uses the system:
  - `EggCarton` for verify results
  - pose per run status in the chat header
  - `Scene` strip on empty chat
- Toasts with the done chick when a PR opens.
- Run the full stack locally (Docker, Redis, Neon, Gemini key). Do one real chat end to end,
  then screenshot the app screens.
- Rerun the eval suite under the pullo name and replace weft's numbers on the landing and in the
  README.

### later

- Deploy to one VM per `docs/deploy.md`, with a real domain and SITE_URL.
- License sorted, then the repo goes public.
- "pullo cloud" is a placeholder on the landing and is unbuilt. Decide whether it's real.
