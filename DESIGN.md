# pullo design

Direction: **Pixel Coop**. A pixel chick does the work, the chrome stays out of its way. Every
frontend change reads this file first.

## The idea in one line

Chrome is ink and gray. Color is spent on the chick, its props and the scenes behind them. If a
screen needs color to explain state, it uses a dot and a line of text, never a colored chick.

## Tokens

Light is the default. Dark is the alternate, toggled in the nav and saved in `localStorage`
(`pullo-theme`). The theme lives on `<html data-theme="light|dark">`, set before first paint.

| token         | light     | dark      | use                             |
| ------------- | --------- | --------- | ------------------------------- |
| `bg`          | `#fbfaf7` | `#0b0b0d` | page                            |
| `surface`     | `#ffffff` | `#131316` | cards, app window               |
| `surface-2`   | `#f3f2ee` | `#1a1a1e` | messages, chips, active rows    |
| `surface-3`   | `#ebe9e3` | `#232328` | avatars, wells                  |
| `surface-4`   | `#dedcd5` | `#2c2c33` | active segmented control        |
| `fg`          | `#141417` | `#eeeef1` | text, primary buttons (`bg-fg`) |
| `muted`       | `#5b5b64` | `#9b9ba6` | secondary text                  |
| `faint`       | `#9a9aa3` | `#5f5f6a` | labels, timestamps              |
| `ok` (live)   | `#10a760` | `#3ddc84` | verified, passing               |
| `warn` (wait) | `#d97706` | `#ff9f1a` | needs you                       |
| `bad`         | `#dc2626` | `#ff5d5d` | failed                          |
| `yolk-text`   | `#b97800` | `#ffc531` | the rare yellow word, readable  |
| `tray`        | `#ecdcbc` | `#2a241b` | egg carton                      |
| `foot`        | `#eef4e4` | `#10140d` | footer band                     |

Brand swatches (same in both themes, art only): yolk-hi `#ffe08a`, yolk `#ffc531`, yolk-d
`#e89b0c`, yolk-dd `#c97a00`, beak `#ff7a1a`, beak-d `#d9560b`, shell `#fff3d6`, shell-d `#e6d6b0`,
blush `#ff9d7a`, worm `#ff6fa0`.

Yolk is never a button fill. Primary buttons are `bg-fg text-bg`. Secondary buttons are ghost
pills with `border-line-strong`.

## Type

- **General Sans** (Fontshare) for everything readable. Display 104px, weight 500, tracking
  -0.058em, line-height 0.96. Section heads 60px / -0.05em. Body 17px / 1.75.
- **Geist Mono** for logs, labels, ids, branch names, the install line, timings.
- **Pixelify Sans** as an accent only: scene labels, the 404, big pixel numbers. Never body copy.

## Shape

- Radii: `999px` pills, `24–28px` cards, `12–16px` inner wells.
- One shadow: `0 18px 40px -16px` (alpha .22 light, .6 dark).
- No glow, no gradient text, no glassmorphism, no stock icons where a sprite fits. The nav pill
  may blur its backdrop, that is the only blur.

## The chick

Two grids, never mixed at the same size:

- **24×24 procedural** for anything 40px and up. Ellipse body (cx 12, cy 13, rx 9.3, ry 8.7)
  shaded with 4 yolk tones, lit from the top-left: `v = nx*.5 + ny*.82 (+.18 on the rim)`.
  Tuft on top, wing creases, blush, 2×3 eyes with a white glint, 2-row beak, orange feet.
- **16×16 hand-hinted** for 32px and below (favicon, sidebar avatars, inline in text). Pixels are
  placed by hand so the eyes and beak survive at 16px.

Poses, and what each one means:

| pose    | eyes         | extra                       | means                           |
| ------- | ------------ | --------------------------- | ------------------------------- |
| `idle`  | open, blinks | none                        | ready                           |
| `work`  | looking down | laptop, logo flickers       | running                         |
| `wait`  | open, brows  | sweat drop                  | needs you                       |
| `done`  | happy `^ ^`  | sparkles                    | verified, PR opened             |
| `sleep` | closed       | `z` floats up               | idle chat, empty state          |
| `eat`   | happy        | open beak, wiggling worm    | found and fixed a bug, ask mode |
| `egg`   | open         | lower body in cracked shell | loading, cloning, first boot    |

The chick never changes color. State colour goes on the status dot next to it.

## Props

Props mean things. Do not use them decoratively.

| prop    | means                     |
| ------- | ------------------------- |
| worm    | a bug                     |
| nest    | the repo                  |
| crate   | the sandbox               |
| egg     | one test (pass/fail/wait) |
| carton  | a test run                |
| mailbox | the pull request          |
| shell   | nothing hatched (404)     |

Test results render as an egg carton: one egg per test, green tick for pass, red crack for fail,
plain for pending.

## Scenes

Backgrounds are pixel scenes drawn on canvas at low resolution (300×160, 300×110 for strips,
120×60 for small headers) and scaled up with `image-rendering: pixelated`.

- Sky and fades use a **Bayer 4×4 dither** between palette stops. No smooth CSS gradients.
- 3 or 4 layers per scene: sky, far hills, near hills with the coop, foreground fence and grass.
  Layers move with scroll: `translateY((top - vh/2) * k) scale(1 + k)`, k = 0, .06, .14, .24.
- A film grain overlay (`feTurbulence`, overlay blend, 16%) on every scene band.
- Every layer fades into the page color at its edges, so a scene never has a hard top or bottom.

| scene                       | where                         | light / dark                         |
| --------------------------- | ----------------------------- | ------------------------------------ |
| `hero`                      | login (landing uses painted)  | day meadow + red barn / night + moon |
| `dusk`                      | the fence walk                | same in both                         |
| `sunrise`                   | closing CTA                   | same in both                         |
| `night`, `dusk`, `day` mini | plan headers, login, new chat | fixed per use                        |

The landing hero is the one exception: a painted meadow, not a pixel scene.
`components/landing/meadow-backdrop.tsx` renders `assets/bg/meadow-day.webp` (light) and
`meadow-night.webp` (dark) through next/image, swapped by CSS on `data-theme`
(`.only-light` / `.only-dark`). It fades into the page at the top and bottom with a mask and has
no parallax. Pixel scenes stay everywhere else. Don't add more painted backgrounds without
updating this section. The license on the source images (a Figma community file) is unconfirmed,
so check it before the repo goes public.

Respect `prefers-reduced-motion`: no parallax, no sprite animation, no twinkle.

## Voice

Lowercase, dry, specific. Name the real thing ("rerunning tests in a clean box", "2 tests fail on
node 18"). Honest about limits ("this part is unbuilt"). No exclamation marks, no emojis, no em
dashes, no "it's not X, it's Y" contrasts. Status lines are one line.

## Where it lives in code

- `apps/web/lib/pixel/` sprite data, the procedural chick, scene painters. Pure TS, no React, so
  server components, client animation and the OG image share one source.
- `apps/web/components/pixel/` `Chick`, `Sprite`, `Prop`, `EggCarton` (server SVG),
  `AnimatedChick` (client), `Scene` (client canvas with parallax).
- `apps/web/components/landing/` landing sections.
- `docs/brand/pixel-coop-v3.html` the original static reference.
