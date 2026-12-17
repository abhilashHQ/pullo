# vouch

vouch is a cloud coding agent. It works on your GitHub repo in a sealed gVisor sandbox, asks
before it acts if you want it to, reruns the repo's own tests on a clean copy with only its diff
applied, and opens the pull request only when you hit Create PR.

**Live site:** [vouch-coding-agent.vercel.app](https://vouch-coding-agent.vercel.app) ·
**Decisions:** [docs/decisions](docs/decisions/README.md)

![vouch landing page: point it at a repo, get a PR it'll vouch for](docs/media/landing-hero.webp)

[![vouch picking a repo and branch, fixing a failing test, rerunning it in a clean box and opening the pull request](docs/media/vouch-demo.gif)](docs/media/vouch-demo.mp4)

One take, sped up while the agent works: [full-quality MP4](docs/media/vouch-demo.mp4).

![a finished turn with the clean-box test rerun and the diff in the Changes panel](docs/media/app-chat-changes.webp)

## What it does

- **Chat with a repo.** Every message is a turn that picks up from the last one's changes, so
  questions, fixes and follow-ups live in one conversation. The agent searches code with `grep`,
  `glob` and file reads, no embedding index.
- **Ask before acting.** Each turn runs in a mode: `plan` (read only), `confirm` (every edit and
  command waits for you), `edits` (edits go through, commands wait) or `auto`. A turn waiting on
  you holds no worker slot.
- **Tests have the final say.** The worker reruns the test command itself in a fresh sandbox with
  only the agent's diff applied. Nothing can be committed or published while that fails.
- **You open the PR.** You commit when the work looks right (vouch drafts the message, you edit
  it), then hit Create PR. A GitHub App pushes the branch with short-lived, repo-scoped tokens that
  never enter the sandbox.
- **Any provider.** Anthropic, OpenAI, Gemini or OpenRouter, picked per chat, through an LLM
  gateway that holds the keys.

![a finished turn: the agent's reply and 13 of 13 tests passing in a clean box](docs/media/app-chat-done.webp)

## How it works

A turn, end to end ([`docs/architecture.md`](docs/architecture.md) has the long version):

1. **Message.** The API stores the turn as a run in Postgres, tagged with the caller's tenant.
2. **Claim.** A worker claims it from the Postgres run queue through a fair scheduler, with a
   lease and an attempt number that fences every later write
   ([0015](docs/decisions/0015-durable-turns.md), [0018](docs/decisions/0018-tenancy-and-fair-queueing.md)).
3. **Sandbox.** The chat's kept sandbox is reused, or a new one starts from the repo's dependency
   image. Dependencies install with network, then the network is cut
   ([0001](docs/decisions/0001-dependency-images.md), [0002](docs/decisions/0002-session-sandboxes-and-clean-verification.md)).
4. **Agent.** The loop calls the model through the gateway and runs tools in the sandbox. Every
   step is journaled to Postgres before the loop moves on, so a dead worker loses only the step in
   flight. A call that needs approval parks the run until you answer.
5. **Verify.** The change is collected as a binary-safe git diff and checked for secrets, workflow
   edits and rewritten tests ([0009](docs/decisions/0009-diff-checks.md)). Then the tests rerun in a
   fresh box with only that diff applied.
6. **Publish.** On Create PR, a separate job pushes one commit per saved commit to a
   `vouch/<title>-<id>` branch and opens the PR
   ([0006](docs/decisions/0006-user-commits-with-generated-messages.md)).

**The sandbox boundary.** Untrusted code (install scripts, agent commands, tests) only runs in the
sandbox: no network after install, all capabilities dropped, uid 1000, memory, process and disk
limits. On the fleet it runs under gVisor's `runsc`, so an escape has to get through a user-space
kernel before it reaches the host's. The host only clones, copies files in and out, and pushes.
Provider keys live on the gateway, never on a sandbox host
([0017](docs/decisions/0017-sandbox-fleet.md), [0019](docs/decisions/0019-llm-gateway.md)).

## The systems work

Five phases on top of the agent. Each one has a decision record, pass bars fixed before running,
and measured results. All of them use a scripted mock model, so the numbers measure the system
alone.

### 1. Durable turns ([ADR 0015](docs/decisions/0015-durable-turns.md))

A turn used to live in one worker's memory, so a crash redid the whole turn. Now every model
response and tool result is appended to a Postgres step journal, fenced on the attempt. The
sandbox is derived state: a takeover rebuilds the box from the last journaled diff and replays the
journal without calling the model again. Leases (30 s, renewed every 2 s) replace job locks, and
approvals park the run instead of holding a slot.

**Result:** a chaos test `SIGKILL`s random busy workers. 12 of 12 turns correct with 33 kills in
187 s, every journal gapless with exactly one entry per step.

### 2. Observability and load ([ADR 0016](docs/decisions/0016-observability-and-load.md))

OpenTelemetry to a Collector, Tempo and Prometheus, read in Grafana. One trace per turn across
processes and attempts: the trace context lives on the run row, so a turn taken over twice still
reads as one trace. The load test is open loop (Poisson arrivals that don't wait), because a
closed loop hides the queueing it's supposed to measure.

**Result:** on 4 slots with a 13.2 s service time, throughput flattens at 0.29 turns/s. Turn p95
goes from 24 s at 74% utilization to 103 s at 126%. The load test also caught a turn that failed
on a Postgres connection reset even though its journal had every step; transient errors now take
the crash path and get resumed.

### 3. Sandbox fleet ([ADR 0017](docs/decisions/0017-sandbox-fleet.md))

Spot hosts in an Auto Scaling group in AWS ap-south-1 (mixed `.large` types, 2 slots each, 0 to 3
hosts), a controller that sizes the fleet from the queue (arrival rate x service time / 0.7
utilization), drain before scale-in, and gVisor on every host. A spot interruption notice makes
the worker abandon its turns at once so other hosts resume them from the journal. Terraform for
all of it.

**Result:** gVisor costs about 0.5 s on a 12 s turn (4%), and 339 of 339 turns succeeded across
`runc` and `runsc`. In a real AWS FIS interruption drill, 140 of 140 turns succeeded and the
interrupted turn finished on another host about 7 s late. A cold fleet adds 35.8 s of wait to the
first turn. The whole phase cost $0.41 for 621 turns, about $0.0003 a turn with no model spend.

### 4. Tenancy and fair queueing ([ADR 0018](docs/decisions/0018-tenancy-and-fair-queueing.md))

Tenants with API keys, isolation in every query, and quotas (`max_running`, `max_queued`). BullMQ
is gone for runs: Postgres is the run queue, with `LISTEN`/`NOTIFY` wake-ups, and the claim does
start-time fair queueing over slot-seconds, charging an estimate at claim and correcting to actual
service at settle.

**Result,** noisy neighbour on GitHub Actions (tenant A floods at about 2x capacity, tenant B
trickles), 3 seeds per arm:

- SFQ cut B's p95 wait 23 to 35x against FIFO on the same schedules. Under FIFO, B's p95 was 37
  to 42x a service time and about half of B's runs never started.
- A kept 99 to 102% of the capacity B left free, with utilization at 0.98 to 0.99, so fairness
  cost no throughput.
- Claims stayed at 7.5 to 11.9 ms p50 and under 30 ms p99.
- **Missed:** the bar was B's p95 wait at or under one service time. It came in at 1.25x, 1.80x
  and 1.25x. B's typical wait was 3 to 6 s; the tail is B's own Poisson bursts queueing behind
  each other, which the bar didn't account for. The bar stays as registered.

### 5. LLM gateway ([ADR 0019](docs/decisions/0019-llm-gateway.md))

A separate service that every model call goes through, and the only place provider keys live.
Per lane (one provider key): start-time fair queueing over tokens, AIMD concurrency that grows by
min(1, 5% of the limit) per window of calls and cuts by β = 0.8 on 429/503, a circuit breaker, and failover along a
same-class model chain, mid-turn if needed. Spend goes through a Postgres ledger with atomic
reservations against per-tenant daily budgets.

**Result,** against a fake upstream on GitHub Actions, 3 seeds: 15 of 21 checks passed.

- **Noisy neighbour:** under SFQ, B's model-call wait p95 was 0.38 to 0.49x a call's service time.
- **Outage** (120 s of 503s, then 120 s fully down): 100% of turns succeeded with failover,
  against 29 to 32% calling providers directly and 25 to 27% through the gateway without failover.
  Retry amplification dropped from about 3 upstream requests per call to about 1.
- **AIMD:** mean in flight held at 90.4 to 94.1% of the true limit in every window, through a step
  down and back up.
- **Replicas:** tenant shares moved at most 0.06 points between 1 and 2 replicas.
- **Budgets:** 64 concurrent reservations against a budget for exactly 10 admit exactly 10.
- **Missed, on all 3 seeds each:** the direct-call control was supposed to show B waiting 5x a
  service time and showed 1.5x. With no queue, B's calls get refused and retried instead of held,
  so that bar measured the wrong symptom. And the 429 rate was 1.6 to 1.9% at a limit of 16 but
  9.5 to 9.7% at a limit of 6, over the 5% bar: a flat +1 probe comes round so often at small
  limits that the refused share grows as 1/L². Capping the probe at 5% of the limit brought it to
  3.4 to 3.5% on the rerun (17 of 21 checks, from 15), at the cost of one seed holding 89.9%
  against the 90% throughput bar.

## Architecture

| Part                    | What it does                                                                             |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| `apps/web`              | Next.js 16 chat UI: conversations, live work log, Changes panel, commit and PR dialogs.  |
| `apps/api`              | Express API, keyed per tenant: sessions, messages, commits, publish, approvals, SSE.     |
| `apps/worker`           | Claims and runs turns and publish jobs, and owns the sandboxes on its host.              |
| `apps/fleet`            | Fleet controller: sizes the spot group from Postgres demand, drains on scale-in.         |
| `apps/gateway`          | LLM gateway: fair queue, AIMD lanes, breaker, failover, budget ledger.                   |
| `apps/gateway-bench`    | Fake upstream and synthetic-turn harness for the ADR 0019 experiments.                   |
| `apps/site`             | Static landing page, deployed to Vercel.                                                 |
| `packages/agent`        | The agent loop and tools, independent of where they run, plus the eval suite.            |
| `packages/sandbox`      | Docker sandbox lifecycle, on `runc` or `runsc`.                                          |
| `packages/db`           | Drizzle schema and migrations, the claim and scheduler, journal, tenants, ledger.        |
| `packages/llm`          | One interface over Anthropic, OpenAI-compatible APIs, a mock, and the gateway client.    |
| `packages/gateway-core` | Pure gateway logic: fair queue, AIMD limiter, breaker, failover chains, token estimator. |
| `packages/queue`        | Redis: the publish queue, per-run live streams, worker liveness.                         |
| `packages/checks`       | Diff checks before commit and publish: secrets, workflow files, rewritten tests.         |
| `packages/github`       | GitHub App auth: app JWT, repo-scoped installation tokens, pull requests.                |
| `packages/telemetry`    | OpenTelemetry wrapper, with in-memory telemetry for tests.                               |
| `packages/stats`        | Percentiles and Poisson arrivals for the load and chaos harnesses.                       |
| `infra/aws`             | Terraform: control box, spot group, ECR, the FIS drill, budget alarm.                    |
| `infra/observability`   | Collector, Tempo, Prometheus and Grafana for local runs.                                 |
| `infra/deploy`          | Single-VM production stack behind Caddy.                                                 |

Postgres is the source of truth: runs, journal, scheduler state, ledger. Redis is transport: live
streams, drain keys and the publish queue. TypeScript in a pnpm and Turborepo monorepo.

## Running it locally

You need Node 22+ (`.nvmrc`), corepack and Docker. The full stack needs Linux, macOS or WSL; lint,
typecheck and unit tests also pass on native Windows.

```bash
corepack pnpm install
cp .env.example .env
```

In `.env`, set:

- `DATABASE_URL` and `DATABASE_URL_UNPOOLED`: any Postgres. Neon works (pooled and direct URLs),
  or run the same container CI uses for the contention tests (below) and point both at it.
- `LLM_PROVIDER` and `LLM_MODEL`, plus that provider's key. `mock` needs no key.
- `DEFAULT_TENANT_API_KEY`: any random string. The API binds it to the `default` tenant on
  startup.

```bash
# optional local Postgres: postgresql://vouch:vouch@localhost:5433/vouch
docker run -d --name bench-pg -p 5433:5432 -e POSTGRES_USER=vouch \
  -e POSTGRES_PASSWORD=vouch -e POSTGRES_DB=vouch postgres:17-alpine

corepack pnpm infra:up                                       # redis
corepack pnpm db:migrate                                     # apply migrations
corepack pnpm sandbox:build && corepack pnpm sandbox:smoke   # build and check vouch-sandbox:dev
```

The web app reads its own env file. Copy `apps/web/.env.example` to `apps/web/.env.local`, fill in
`VOUCH_PASSWORD_HASH` (from `corepack pnpm --filter @vouch/web auth:hash`) and `SESSION_SECRET`,
and add the same `DEFAULT_TENANT_API_KEY`. Then run the services and open http://localhost:3000:

```bash
corepack pnpm --filter @vouch/api dev       # http://localhost:3001
corepack pnpm --filter @vouch/worker dev
corepack pnpm --filter @vouch/web dev
corepack pnpm --filter @vouch/gateway dev   # optional, used when GATEWAY_URLS is set
```

Or start a chat from the terminal:

```bash
curl -X POST localhost:3001/sessions -H "authorization: Bearer $DEFAULT_TENANT_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"repoUrl":"https://github.com/you/repo","message":"What does this repo do?"}'
```

A few more knobs:

- Locally the sandbox runs on Docker's default `runc`. Set `SANDBOX_RUNTIME=runsc` if gVisor is
  installed.
- Publishing needs a GitHub App on the repo (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`, see
  [`packages/github`](packages/github/README.md)), bound to a tenant. Everything else works
  without it.
- Tenants, keys and installation bindings, with `DATABASE_URL` exported:
  `corepack pnpm --filter @vouch/api exec node scripts/tenant.ts list` (also `create`, `key`,
  `bind`; see [`docs/deploy.md`](docs/deploy.md)).
- Traces and metrics: `docker compose -f infra/observability/compose.yml up -d`, then set
  `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`. Grafana is on http://localhost:3300.

Deploying: [`docs/deploy.md`](docs/deploy.md) for the single VM, [`infra/aws`](infra/aws) for the
fleet.

## Testing

- **`corepack pnpm check`** runs lint, typecheck and unit tests across the monorepo. Unit tests
  use PGlite for Postgres, a scripted model and in-memory fakes, so they need no Docker.
- **Integration suites** (`test:integration` in `packages/sandbox`, `packages/agent`,
  `apps/worker`, `packages/db`, `apps/gateway` and `packages/queue`) use real sandboxes, real Redis
  and real Postgres. The `packages/db` contention suite races claims, quotas, lock order and
  listener recovery over several connections, which PGlite can't do, against Postgres on port 5433. CI runs all of it on every push and PR ([`ci.yml`](.github/workflows/ci.yml)).
- **Agent evals:** 17 graded tasks in the real sandbox, scored by code (hidden tests, restored
  tests, no edits on questions). Results in [`REPORT.md`](packages/agent/eval/REPORT.md),
  reasoning in [ADR 0007](docs/decisions/0007-agent-evals.md).
- **Experiments on Actions:** the gateway bench runs from the
  [`gateway-experiment`](.github/workflows/gateway-experiment.yml) workflow (manual dispatch, an
  experiment x seed matrix, then a verdict job). The chaos and load harnesses live in
  [`apps/worker/scripts`](apps/worker/scripts); the ADR 0018 noisy-neighbour runs used
  `load.ts --tenants` on Actions.

## Decision records

Every non-trivial choice has an ADR with the context, the numbers, the alternatives that lost and
what it costs: [docs/decisions](docs/decisions/README.md). 0015 to 0019 are the five phases above.

## Status and limits

- **Mock-model experiments.** Every load, fleet, fairness and gateway number above uses a scripted
  model with fixed latency. Real model latency and cost aren't in them.
- **Run queue (ADR 0018).** One advisory lock serializes every claim. That's fine well under one
  claim a second; past that the next step is sharding the lock. Fairness runs on estimated service
  time, so a tenant can get extra starts until its corrections land. The 3:1 weights and mixed
  service time side tests weren't run on Actions.
- **Gateway (ADR 0019).** Fairness across replicas is approximate by design. At limits of about 4
  and under the 429 rate sits close to the 5% bar. A call that fails over mid-turn loses the old provider's thinking
  blocks. Anthropic cache breakpoints aren't placed. The Codex engine skips the gateway and isn't
  journaled.
- **One control box.** Postgres, Redis, the API, the gateway, the fleet controller and
  observability share a single t4g.medium. Sandbox hosts are disposable; the control box is a
  single point of failure.
- Incremental installs are npm only.

## License

MIT, see [LICENSE](LICENSE).
