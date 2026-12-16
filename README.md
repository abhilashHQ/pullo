# vouch

A coding agent that lives in the cloud. Point it at a GitHub repo, ask for a fix, a feature, a
review or just an explanation, watch it work in its own locked-down sandbox, and get the result
back as a pull request.

**Live site:** [pullo-agent.vercel.app](https://pullo-agent.vercel.app)

![vouch working through a chat and opening a pull request](docs/media/vouch-demo.gif)

```mermaid
flowchart LR
  web["web<br/>Next.js chat UI"] -- HTTP --> api["api<br/>Express"]
  api -- "SSE (live steps)" --> web
  api -- "runs, publish jobs" --> redis[("Redis<br/>BullMQ + streams")]
  api <--> pg[("Postgres<br/>Neon")]
  redis --> worker["worker"]
  worker -- "live events" --> redis
  worker <--> pg
  worker -- "exec" --> sandbox["Docker sandbox<br/>per chat"]
  worker -- "tool calls" --> llm["LLM provider"]
  worker -- "push, open PR" --> gh["GitHub<br/>(as a GitHub App)"]
```

## What it does

- **Chat with a repo.** Every message is a turn that picks up from the last one's changes, so
  questions, edits, corrections and follow-ups all live in one conversation. The agent finds code
  the way Claude Code does, with `grep`, `glob` and reading files, no embedding index. Runs on
  Anthropic, OpenAI, Gemini or OpenRouter models.
- **Ship it as a PR.** Commit when the work looks right (vouch drafts the message, you edit it),
  then hit Create PR. A GitHub App pushes the branch as its own bot, with short-lived tokens
  scoped to that one repo that never enter the sandbox. Later commits land on the same PR.
- **Tests have the final say.** The tests are rerun in a fresh sandbox with only the agent's
  diff applied. Nothing can be committed or published while they fail.
- **One locked-down sandbox per chat.** Dependencies install with network, then the network is
  cut and the agent works offline, as an unprivileged user with capped memory, processes and disk.
- **Fast follow-ups.** Installed dependencies become copy-on-write image layers and a chat keeps
  its sandbox between messages, so on a repo with 639 MB of `node_modules` a follow-up starts in
  about 1 s instead of 55 s.
- **Live and replayable.** The reply streams as the model writes it, every model call and tool
  call shows up as it happens, and each turn is stored as a trace.

## How it works

The web app talks to an API, which stores each message as a run in Postgres and queues it in
Redis. A worker picks the run up, prepares a sandbox, runs the agent loop against the model,
collects the change as a git diff, verifies it in a clean sandbox and records the result,
streaming every step back through Redis. Publishing is a separate job that pushes commits to a
branch and opens the PR.

- [`docs/architecture.md`](docs/architecture.md): one-page map of the system and of a turn.
- [`docs/decisions`](docs/decisions): why each piece works the way it does, with the numbers and
  the alternatives that lost.

## Evals

Every change to the agent gets measured. The suite in
[`packages/agent/eval`](packages/agent/eval) runs 17 tasks in the real sandbox: questions, bug
fixes, features, follow-ups, and traps where the right move is to change nothing. Grading is done
by code: hidden tests the agent never saw, the original tests restored and rerun, no edits when
only a question was asked, and no replies claiming changes that never happened. Per-task results
with cost and time are in [`REPORT.md`](packages/agent/eval/REPORT.md), and the reasoning is in
[ADR 0007](docs/decisions/0007-agent-evals.md).

Last measured before the permission-mode changes, on `gemini-3.1-flash-lite`, two runs per task. A rerun on the current agent is pending:

- **94% of runs pass** (32/34), at about $0.005 per task and a 23 s median. Bug fixes, features
  and traps pass every run.
- **What the eval caught:** asked a question in a follow-up, the agent edited a test file to
  answer it, in every Code-mode run. **Ask mode** ([ADR 0008](docs/decisions/0008-ask-mode.md))
  makes those turns read-only: 16/16 on the 8 question-style tasks, against 12 to 14 of 16 in
  Code mode, at about half the tokens.

## Stack

TypeScript in a pnpm + Turborepo monorepo. Next.js 16 and React 19 for the web app, Express 5 for
the API, BullMQ and Redis for queues and live streams, Postgres on Neon with Drizzle, Docker for
sandboxes, Vitest for tests.

## Layout

```
apps/
  api/           http api: sessions, messages, runs, cancel, live sse stream
  site/          static landing page (next.js export), deployed to vercel
  web/           chat ui: conversations, live work log, changes panel (next.js)
  worker/        runs turns: clone → sandbox → install → agent → verify → diff
docs/
  architecture.md one-page map of the system
  deploy.md      runbook: launch an instance, configure and run vouch
  decisions/     architecture decision records: what was chosen, and why
  media/         architecture diagram
infra/
  compose.yml    redis for development (queue + live streams)
  deploy/        production stack: caddy, web, api, worker, redis (docker compose)
  sandbox/       image every agent run executes in
packages/
  agent/         the coding agent: tools, loop and eval suite
  sandbox/       docker sandbox lifecycle (dockerode)
  checks/        diff checks before commit and publish: secrets, workflows, tests
  llm/           provider-agnostic llm client (anthropic, openai, gemini, openrouter, mock)
  queue/         bullmq queues and redis live streams shared by api and worker
  db/            postgres schema and migrations (drizzle, neon)
  github/        github app auth: app jwt, installation tokens, pull requests
  tsconfig/      shared TypeScript config
  eslint-config/ shared ESLint flat config
```

Every app and package has its own README with the details.

## Running it locally

You need Node 22+ (`.nvmrc`), pnpm (via corepack) and Docker Engine. Linux, macOS or WSL for the
full stack. Lint, typecheck and unit tests also pass on native Windows.

It runs for free with a [Neon](https://neon.tech) database and a Gemini key from
[Google AI Studio](https://aistudio.google.com/apikey). In `.env`, set the two Neon urls,
`LLM_PROVIDER=gemini`, `LLM_MODEL=gemini-3.1-flash-lite` and `GEMINI_API_KEY`.

```bash
pnpm install
cp .env.example .env        # fill in the Neon urls and an LLM key
pnpm infra:up               # redis
pnpm db:migrate             # create tables on neon
pnpm sandbox:build && pnpm sandbox:smoke
pnpm check                  # lint, typecheck and unit tests
```

The web app needs a sign-in password: copy `apps/web/.env.example` to `apps/web/.env.local` and
fill it in (`pnpm --filter @vouch/web auth:hash` makes the hash). Then run the three services and
open http://localhost:3000:

```bash
pnpm --filter @vouch/api dev
pnpm --filter @vouch/worker dev
pnpm --filter @vouch/web dev
```

Or start a chat straight from the terminal:

```bash
curl -X POST localhost:3001/sessions -H 'content-type: application/json' \
  -d '{"repoUrl":"https://github.com/you/repo","message":"What does this repo do?"}'
```

`DATABASE_URL` is the pooled Neon connection the services use; `DATABASE_URL_UNPOOLED` is the
direct one, for migrations. Publishing needs a GitHub App installed on the repo with contents and
pull requests write access: `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY_PATH` (see
[`packages/github`](packages/github/README.md)). Without it, everything except publishing works.

Run the evals with any model:

```bash
pnpm --filter @vouch/agent eval --provider gemini --model gemini-3.1-flash-lite --label run
pnpm --filter @vouch/agent eval:report
```

## Deploying

Vouch is built to run on a single VM with Docker Compose: Caddy terminates TLS and is the only
thing exposed, with web, api, worker and Redis behind it and Postgres on Neon. CI builds and
publishes the images on every push to `main`, and a deploy pulls them on the server. The reasoning
is in [ADR 0012](docs/decisions/0012-single-vm-deployment.md) and
[ADR 0013](docs/decisions/0013-hosting-on-aws-ec2.md), and the step-by-step runbook is in
[`docs/deploy.md`](docs/deploy.md).
