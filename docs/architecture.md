# Architecture

vouch runs a coding agent against a GitHub repository in a locked-down sandbox. A chat is a
sequence of turns; each turn is a run that a worker claims from Postgres, runs to completion and
records. This page is the map; the package READMEs have the detail, and
[`decisions/`](decisions) records why each piece works the way it does.

```mermaid
flowchart LR
  web["web<br/>Next.js chat UI"] -- HTTP --> api["api<br/>Express"]
  api -- "SSE (live steps)" --> web
  api <--> pg[("Postgres<br/>runs, leases, ledger")]
  api -- "publish jobs" --> redis[("Redis<br/>publish queue + live streams")]
  pg -- "NOTIFY, fair claim" --> worker["worker"]
  redis --> worker
  worker -- "live events" --> redis
  worker <--> pg
  worker -- "exec" --> sandbox["Docker sandbox<br/>per chat"]
  worker -- "model calls" --> gateway["gateway<br/>queue, budget, failover"]
  gateway --> llm["LLM providers"]
  gateway <--> pg
  worker -- "push, open PR" --> gh["GitHub<br/>(as a GitHub App)"]
  fleet["fleet<br/>autoscaler"] -- "demand" --> pg
  fleet -- "desired hosts" --> asg["EC2 sandbox hosts"]
```

## Components

| Part                    | Responsibility                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| `apps/web`              | Chat UI: conversations, the live work log, the changes panel, commit and Create PR dialogs.    |
| `apps/api`              | Sessions, messages, commits, cancel, publish requests; relays a run's live stream as SSE.      |
| `apps/worker`           | Claims and executes turns, runs publish jobs. Stateless apart from a pool of kept sandboxes.   |
| `apps/gateway`          | Every model call: fair queue per tenant, adaptive concurrency, failover, budgets, cost ledger. |
| `apps/fleet`            | Sizes the sandbox host group from queued and running work, and drains hosts before removal.    |
| `packages/agent`        | The agent: tools and loop, independent of where it runs. Also the eval suite.                  |
| `packages/sandbox`      | Docker containers with no network, no capabilities, uid 1000 and resource limits.              |
| `packages/llm`          | One interface over Anthropic, OpenAI-compatible APIs, the gateway, and a mock.                 |
| `packages/gateway-core` | The gateway's scheduling: token fair queueing, AIMD limits, circuit breakers, failover chains. |
| `packages/db`           | Schema and queries (Drizzle), including the fair claim. Postgres is the source of truth.       |
| `packages/queue`        | The `publish` queue, the per-run Redis live stream, worker liveness and drain flags.           |
| `packages/checks`       | Checks on a diff before commit and publish: secrets, workflow files, rewritten tests.          |
| `packages/github`       | GitHub App auth: app JWT, repo-scoped installation tokens, pull request calls.                 |

## A turn, end to end

1. **Message.** The API stores the message as the session's next run (`turn` = 1, 2, …) and
   notifies the workers. A unique index allows one active turn per session.
2. **Claim.** A worker claims a run straight from Postgres. The claim picks the tenant furthest
   behind its fair share (start-time fair queueing over measured service time, ADR
   [0018](decisions/0018-tenancy-and-fair-queueing.md)), so one tenant's backlog can't starve
   another. The worker gets an `attempt` number, a fencing token: every later write is conditional
   on it, so a cancelled or taken-over run can't overwrite a newer result. The claim is a lease
   the worker renews every 2 s; another worker can only take the run over once it lapses
   ([ADR 0015](decisions/0015-durable-turns.md)).
3. **Sandbox.** A follow-up reuses the sandbox its chat kept from the previous turn, after
   checking it still matches. Otherwise the worker clones on the host and starts a sandbox from
   the repo's dependency image (dependencies as copy-on-write layers), or installs dependencies
   with network, then cuts the network. Earlier turns' work is restored by applying the latest
   cumulative diff.
4. **Agent.** The loop sends the conversation and a short repository overview to the model,
   through the gateway when one is configured, and runs its tool calls in the sandbox (`grep`, `glob`, `view_file`, exact-string edits,
   commands, tests) until it replies without calling a tool. It searches the code itself; there
   is no embedding index. Every completed step is appended to the run's journal before the loop
   moves on, with the workspace diff after any call that changed files, and streamed live, the
   reply as it is written. A worker that dies mid-turn loses only the step in flight: the next one
   rebuilds the box from the last journaled diff and replays the journal instead of redoing it. A
   call that needs approval parks the run as `waiting` and frees the worker; the decision puts it
   back in the queue and any worker resumes it.
5. **Diff and verify.** The worker collects the change as a binary-safe git diff against the
   base branch, then reruns the test command itself in a fresh sandbox with only that diff
   applied, so nothing the agent left outside the diff affects the verdict.
6. **Record.** Status, diff, tokens, timings and failure detail are written (fenced); the
   sandbox is kept for the next turn or destroyed.

## Publishing

The user commits when work is ready, with a message drafted by the model and edited in a
dialog. Create PR queues a publish job: the worker pushes one git commit per saved commit to a
`vouch/<title>-<id>` branch, as the app's bot, and opens the pull request with a generated title
and description. Pushes only move the branch forward. The installation token is scoped to one
repository, lives about an hour, reaches git only as an environment-provided header, and never
enters a sandbox.

## Design principles

- **Postgres is the truth; Redis is transport.** Runs are claimed from Postgres, so there is no
  queue to drift from it. Publish jobs carry only ids and live streams expire; losing either never
  loses a result.
- **Fair under contention.** Tenants share workers and model capacity by fair queueing, at the
  claim and again at the gateway, and each tenant has a daily spend budget enforced before a call
  goes out ([ADR 0019](decisions/0019-llm-gateway.md)).
- **A turn outlives its worker.** The journal, not the process, holds a turn's progress; the
  sandbox is derived from it.
- **Untrusted code only runs in the sandbox.** Install scripts and tests included; the host only
  clones, copies and pushes.
- **Verify, don't trust.** Tests are rerun outside the agent's sandbox, and nothing is committed
  or published while they fail.
- **Provider-agnostic agent.** The loop never knows which model it talks to, and each chat picks
  its own.
- **Bounded turns.** Steps, a token budget ([ADR 0010](decisions/0010-token-budget.md)), and
  sandbox CPU, memory, disk and time limits cap what one turn can cost.
- **Measured changes.** Phase timings on every run, and an eval suite
  ([ADR 0007](decisions/0007-agent-evals.md)) for agent changes.

## Known limits

One worker's sandbox pool is in memory, so a follow-up or a resumed turn on another worker
rebuilds its box. The Codex engine is not journaled and restarts its phase after a crash. Incremental
installs are npm only. Only public repositories with the app installed can be published. The
sandbox is Docker with no network, not a VM or gVisor. The web app has a single-user sign-in
([ADR 0011](decisions/0011-single-user-sign-in.md)) and the API takes per-tenant keys; there is no
self-serve signup. The gateway's AIMD probe always overshoots by one call, so at very small
concurrency limits (about 4 and under) its 429 rate sits close to ADR 0019's 5% bar.
