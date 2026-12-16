# vouch design

Direction: **Atlas neutral, one builder cloud**. A quiet monochrome desktop-app shell adapted from
Atlas (MIT, see `THIRD_PARTY_NOTICES.md`), with one mascot used sparingly. Every frontend change
reads this file first.

## The idea in one line

Chrome is gray, the work surface is a white (or near-black) sheet, and color only shows up as a
status dot, a diff count or the mascot. If a screen needs color to explain state, it uses a dot and
a line of text.

## Tokens

Light is the default. Dark is the alternate, toggled with the sun/moon switch and saved in
`localStorage` (`vouch-theme`). The theme lives on `<html data-theme="light|dark">`, set before
first paint by `lib/theme-script.ts`. Tailwind's `dark:` variant is bound to `data-theme`, not to the
OS setting.

| token         | light        | dark          | use                                    |
| ------------- | ------------ | ------------- | -------------------------------------- |
| `chrome`      | `#f5f5f5`    | `#202020`     | sidebar, nav bars, Changes panel frame |
| `bg`          | `#ffffff`    | `#181818`     | the work sheet, inputs                 |
| `surface`     | `#ffffff`    | `#242424`     | cards, menus, dialogs                  |
| `surface-2`   | `#f4f4f5`    | `#2b2b2b`     | user bubble, inline code               |
| `surface-3`   | `#ebebec`    | `#303030`     | avatar and mascot tiles                |
| `line`        | `#e5e5e5`    | `white / .10` | borders                                |
| `line-strong` | `#d4d4d4`    | `white / .15` | focus rings, emphasised borders        |
| `fg`          | `#171717`    | `#f2f2f2`     | text, primary buttons (`bg-fg`)        |
| `muted`       | `#737373`    | `#a6a6a6`     | secondary text, trace rows             |
| `faint`       | `#a3a3a3`    | `#6e6e6e`     | labels, timestamps                     |
| `hover`       | `black/.04`  | `white/.06`   | row and button hover                   |
| `active`      | `black/.055` | `white/.08`   | the current sidebar row                |
| `ok`          | `#059669`    | `#34d399`     | verified, passing, additions           |
| `warn`        | `#d97706`    | `#fbbf24`     | needs you, approvals                   |
| `bad`         | `#dc2626`    | `#f87171`     | failed, deletions                      |
| `info`        | `#2563eb`    | `#60a5fa`     | a run in progress (pulsing dot)        |

`*-soft` variants are the same hue at 7–10% for tinted panels. There is no brand accent color.
Links are `fg` with an underline. Primary buttons are `bg-fg text-bg`, never colored.

## Type

- **Switzer** (variable, self-hosted from Fontshare through `next/font/local`) for everything
  readable. Empty-state and page heads 28px weight 400, `tracking-tight`. Landing display 72px
  weight 500, `-0.04em`. Body 15px / 1.75 in chat, 13–14px in chrome.
- **Geist Mono** for code, diffs, repo and branch names, ids, timings.

## Shape

- `--radius: 0.625rem`. `rounded-lg` (10px) for buttons, rows and inputs, `rounded-xl` (14px) for
  cards and the Changes panel body, `rounded-2xl` for menus, dialogs, bubbles and approvals.
- The prompt box is two shells: outer `rounded-[21px]`, 3px padding, `ring-1 ring-line`, a soft
  `shadow-input`; inner `rounded-[18px]` `bg-bg` with `shadow-sm`. Send and stop are 32px round
  `bg-fg` buttons.
- One card shadow (`shadow-card`: `0 12px 40px -12px`, alpha .14 light, .6 dark) for menus, dialogs
  and the landing preview. No glow, no gradient text, no glassmorphism. The landing nav may blur.
- Button helpers live in `lib/ui.ts`: `button('primary' | 'outline' | 'ghost', 'sm' | 'md' | 'lg')`,
  `tool` (28px icon button), `field`, `prompt.*`.

## Layout

- The app is `bg-chrome`. The sidebar (256px, no border) sits on chrome; the work area is a `bg-bg`
  sheet with `rounded-tl-xl`. Collapsed, the sidebar is a 52px rail (Ctrl+B). Under `md` it becomes
  a drawer behind a 48px chrome bar.
- Sidebar: logo row 56px, a "New chat" row, day groups with 11px faint labels, 32px chat rows that
  carry **a status dot only** (time shows on hover), the account row pinned at the bottom with a
  fade above it, holding the theme switch, settings and sign out.
- Chat header: 48px, the run-status mascot head, the title, then status · repo · branch in 12px
  muted, then Commit / Create PR / Changes as 32px outline buttons.
- The transcript is `max-w-3xl`. User turns are right-aligned `surface-2` bubbles. Assistant turns
  have no avatar column.
- The Changes panel is a chrome frame (`my-2 mr-2 rounded-2xl p-1.5`) around a `bg-bg` body.

## Components

- **Trace rows** (the work log): a 13px summary line (wrench icon, "Worked for 1m 48s · 6 steps",
  chevron). Expanded, one 14px muted line per step: 16px lucide icon, verb, mono target, `+n −n`,
  and a chevron that appears on hover and opens the output. Rows sit on a 1px `line` rail.
- **In progress**: the current step's text runs the grayscale `.shimmer-text` sweep (2s), with a
  ticking elapsed time. Reduced motion shows plain `fg` text.
- **Approval**: an amber-tinted `rounded-2xl` card (`warn-soft`, `warn/25` border), an uppercase
  11px "needs you" label, what vouch wants to do, then Approve (primary) / Allow for this turn /
  Deny (outline, small).
- **Theme switch**: a 28px icon button, sun in light, moon in dark, chosen by CSS so it never
  flashes.
- **Status dots** (6px): `info` pulsing = working, `warn` pulsing = waiting for you, `ok` = done,
  `warn` = needs you (tests still fail), `bad` = errored, `off` = idle, queued, cancelled.
- Motion: `message-in` (rise and unblur on a spring) for new turns, approvals and empty states.
  `drawer-in` for the mobile sidebar. Everything respects `prefers-reduced-motion`.

## The mascot: the builder cloud

A knitted cream cloud with an indigo scalloped underside, a yellow felt hard hat, a grey wrench and
an indigo `</>` sign. It is the only illustration in the product. Assets live in
`apps/web/assets/mascot/` and render through `components/mascot.tsx`.

Two crops, never swapped:

- **Full pose** (`Mascot`, 320px webp, hero 520px) for 40px and up.
- **Head and hat** (`MascotHead`, 96px webp in a rounded `surface-3` tile) for 34px and under.
  The full pose turns to mush that small.

| pose      | means                              |
| --------- | ---------------------------------- |
| `idle`    | ready, nothing running             |
| `working` | a run is in progress               |
| `waiting` | an approval or answer is needed    |
| `done`    | the turn finished and tests passed |
| `failed`  | tests fail, or the run errored     |
| `hero`    | landing and link previews only     |

Where it goes, and nowhere else:

- the logo mark, top-left (idle head, 28px) and the favicon (idle head)
- the new chat empty state (idle, full, ~148px), the sign-in page (idle, full) and the 404
  (failed, full)
- the chat header, as the head of the current run status (`poseFor(status)`)
- where the latest turn finished: done or failed, full pose at 52px, inside the test result or the
  failure line. Earlier turns get no mascot.
- approval prompts: the waiting head
- the landing hero and the OG image (hero pose)

Never: on sidebar rows (dot only), as a per-message avatar, in loading skeletons, as decoration, or
more than once per view outside the landing page. The mascot never changes color; state color
goes on the dot next to it.

## Voice

Lowercase, dry, specific. Name the real thing ("rerunning tests in a clean box", "2 tests fail on
node 18"). Honest about limits ("this part is unbuilt"). No exclamation marks, no emojis, no em
dashes, no "it's not X, it's Y" contrasts. Status lines are one line.

## Where it lives in code

- `apps/web/app/globals.css` tokens, the dark variant, shimmer, springs.
- `apps/web/lib/ui.ts` button, tool, field, menu and prompt class helpers.
- `apps/web/components/mascot.tsx`, `status.tsx`, `logo.tsx`, `theme-toggle.tsx`.
- `apps/web/components/landing/preview.tsx` the static app picture on the landing page.
- `apps/site` the marketing page: off-white, ink and one indigo accent (`#4b4bf0`), Switzer with an
  Instrument Serif italic accent, the hero pose on the hero stage and the five moods in a black
  section. Styles live in `apps/site/app/globals.css`, mascot webps in `apps/site/assets/mascot/`.
