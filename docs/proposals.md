# pullo: usage, deployment, demo sandbox, roadmap

Diagrams live in [`diagrams/`](diagrams). Open the `.excalidraw` files at excalidraw.com (drag
and drop) or with the VS Code Excalidraw extension. The `.svg` next to each one is a plain preview.

| file                  | shows                                                      |
| --------------------- | ---------------------------------------------------------- |
| `01-system`           | web, api, Postgres, Redis, worker, sandboxes, LLM, GitHub  |
| `02-turn-lifecycle`   | message to PR, the 9 steps of a turn and the publish path  |
| `03-sandbox-boundary` | host vs sandbox, limits, and the two opt-in network phases |
| `04-demo-deployment`  | the proposed demo setup on one VM                          |

## 1. how people would use it

Pullo is strongest where "done" is checkable by a test command. Everything below leans on that.

1. **Fix a known bug.** Pick a repo where the GitHub App is installed, write "the roman numeral
   parser breaks on IV", set the test command. Pullo finds it, edits, reruns the tests in a clean
   box, you commit and click Create PR. This is the core loop and it already works.
2. **Ask about a codebase.** Ask mode is read-only: "where do we retry failed webhooks". Cheap,
   no verify step, no commit. Good first touch for a new user since nothing can go wrong.
3. **Iterate in a chat.** Follow-up turns reuse the kept sandbox, so "now add a test for the
   empty case" is fast. The changes panel shows the cumulative diff.
4. **Issue to PR (unbuilt).** Label a GitHub issue `pullo`, a webhook opens a chat with the issue
   body as the first message and the repo's test command from a `.pullo.yml`. The PR links back
   to the issue. This is the feature that makes it feel like a teammate instead of a tool.
5. **Watch a replay (unbuilt, for the demo).** Anyone can open a stored run and watch it play
   back step by step with the real timings. No compute, no LLM spend, no abuse surface.

## 2. deployment options

The hard constraint: the worker needs a Docker daemon it controls. That rules out Vercel,
Railway, Render and most PaaS for the worker, since none give you a Docker socket.

| option                                 | what runs where                                                            | good                                        | bad                                                                      |
| -------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------ |
| **A. one VM** (current plan, ADR 0012) | Caddy, web, api, worker, Redis on one box. Postgres on Neon.               | already documented in `deploy.md`, cheapest | one box is the ceiling, sandboxes share CPU with the API                 |
| **B. web on Vercel, rest on a VM**     | Next on Vercel, api+worker+Redis on the VM                                 | fast global web, preview deploys per branch | two places to deploy, SSE has to cross to the VM, CORS and cookies       |
| **C. managed sandboxes**               | web+api+worker anywhere (Fly, Railway), sandboxes on E2B / Daytona / Modal | worker gets stateless, scales sideways      | new `Sandbox` backend to write, per-second billing, verify needs 2 boxes |
| **D. self-host only**                  | `docker compose up` on the user's machine with their own keys              | zero cost to me, zero abuse                 | nobody tries a thing they have to install                                |

My pick: **A for the demo**, with the sandbox package kept behind its interface so C is a later
swap and not a rewrite. Hetzner gives more dedicated CPU per dollar than EC2; EC2 is fine if
credits cover it. B only matters if the landing needs to be fast worldwide, and the landing
could go to Vercel on its own (static) while `/chat` stays on the VM.

## 3. sandbox at demo scale

Per box today: 1 CPU, 1 GB RAM (no swap), 256 pids, tmpfs `/tmp`, no network, uid 1000, all caps
dropped. A code turn uses the kept agent box plus a fresh verify box while tests rerun, so a busy
turn briefly holds two.

On an 8 GB / 2 vCPU VM: OS, web, api, Redis and the worker take roughly 2 GB, which leaves room
for about 4 boxes. That means `WORKER_CONCURRENCY=2` and `SESSION_SANDBOXES_MAX=2`. Two people
working at once, everyone else queued. On a 4 vCPU / 16 GB box, 4 and 4.

What the demo needs before strangers touch it:

1. **Repo allowlist.** Only repos with prebuilt dependency images (the playground and a couple
   more). This removes the install phase, the only phase that opens network for repo code.
2. **No Codex engine in public.** It runs on my ChatGPT login with network on. Keep it behind an
   env flag that defaults off.
3. **Real sign-in.** ADR 0011 is a single password. Swap to GitHub OAuth, which also gives the
   identity for quotas and for "install the app on your repo".
4. **Quotas.** Turns per user per day, a global LLM spend cap per day, and a kill switch env var
   that turns the composer into "demo is paused".
5. **Queue position in the UI.** When both slots are busy, the turn says "2nd in line" instead
   of sitting in queued.
6. **Janitor timings.** Kept boxes die after 10 idle minutes or 45 total. Already there.
7. **Replay mode as the default demo.** Most visitors (recruiters) should land on a replay of a
   great run, with "try it live" as the second button.

## 4. improvements

### done in this pass (2026-12-04)

- **Verify results are stored and shown.** New `runs.verify` jsonb (migration `0009_run_verify`):
  command, exit code, duration, whether it ran in a clean box, and pass/fail/skip counts parsed
  from vitest, jest, node --test, pytest or mocha output (`apps/worker/src/test-summary.ts`).
  Each code turn now shows an egg carton plus "13 of 13 tests pass · npm test · rerun in a
  clean box with only this diff · 700ms". Older runs fall back to a plain line.
- **Chat header uses the status chick** (pose + dot + a lowercase status word) instead of the
  yolk "Working" pill. `StatusChick` moved to `components/status-chick.tsx`, shared with the
  sidebar. Branch chip hides under `sm` so the repo name survives on phones.
- **Live work log shows the egg chick** during clone, sandbox and install, the work chick during
  the agent and verify phases.
- **Failure outcome uses the wait sprite** instead of a stock alert icon.
- **New chat suggestions use props that mean things** (nest = repo, worm = bug, carton = tests),
  solid cards, no backdrop blur (DESIGN.md allows blur only on the nav pill).
- **Codex traces are readable.** `/bin/bash -lc '...'` is unwrapped and file paths are made
  repo-relative at the source (`codexEvents`), so stored traces match the pullo engine's.
- **Bug: a new chat didn't show in the sidebar until its first turn ended.** Root cause:
  `createSessionAction` redirected without `refresh()`, so the persistent `(app)` layout never
  re-rendered. Fixed.

### known UI gaps found while auditing

- The sidebar status dot only updates when you're on that chat (it refreshes on the run's
  `end` event). A chat running in the background keeps a stale dot until navigation.
- "Worked for 1m · 6 steps" counts tool calls; the footer "7 steps" counts model calls. Pick one
  word for each.
- The agent's own `run_tests` steps in the work log could reuse `testCounts` and show eggs too.

### product, next

- **Per-test verify results.** The worker keeps only pass/fail plus a failure tail. Parse the
  test runner summary (vitest, jest, pytest, go test) into counts and store them on the run, so
  the egg carton shows real eggs.
- **Replay page** for stored runs (above).
- **GitHub OAuth + quotas** (above).
- **Issue to PR** via webhook and `.pullo.yml`.
- **PR status sync.** After the PR opens, show merged / closed / checks state in the chat header
  from the app's webhook.
- **Cost per turn.** Tokens are recorded; multiply by a price table per model and show it next to
  the token count. People care about cents.
- **Rerun the evals on the current agent** and replace the old numbers on the landing.
- **Self-host fonts and fix the landing image double download** (handoff issues 6 and the meadow).
