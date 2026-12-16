# 0019. LLM gateway: fair queueing on tokens, adaptive upstream limits, failover and budgets

- Status: Accepted
- Date: 2026-12-15

## Context

0018 made the fleet fair: one tenant's burst can't starve another tenant's turns of sandbox slots.
The model API behind those slots is still unmanaged. Every worker builds its own provider per run
(`apps/worker/src/execute.ts`, `withRetry(deps.createLLM(config))`) and calls Anthropic, OpenAI,
Gemini or OpenRouter directly with keys from its own env. The API does the same for its own calls
(`apps/api/src/server.ts`). That leaves four problems:

- **Noisy neighbour, one layer down.** Provider limits (requests and tokens per minute) are per
  key, and every tenant shares the keys. A tenant whose agent loops burn the TPM 429s everyone, and
  the 429'd runs sit on fleet slots doing nothing.
- **Retry storms.** On a 503 storm every worker's `withRetry` backs off on its own, with no shared
  view of the provider's health, so the fleet keeps hammering a provider that's down.
- **No failover.** When a provider is out, every turn on it stalls until it comes back.
- **Keys on untrusted hosts.** Fleet hosts run untrusted repo code; gVisor (0017) is the only wall
  between that code and the provider keys in the worker env.
- **No cost per tenant.** `Usage` is recorded per call in the trace, never priced or summed.

The seam is clean: everything above `LLMProvider` (`packages/llm/src/types.ts`) is
provider-agnostic, and foreign opaque blocks are already dropped on replay
(`toAnthropicMessages`), so a conversation can move between providers mechanically.

The Codex engine (`codex exec`) does not use `LLMProvider` and is out of scope.

## Decision

Eight decisions, signed off one at a time on 2026-12-15.

1. **A separate service, `apps/gateway`.** Workers and the API call it through a `gateway` provider
   in `packages/llm`. Only the gateway holds provider keys; they leave the worker and fleet host
   env. Mock stays available as a gateway lane, so load tests go through the gateway too.
2. **Weighted fair queueing on tokens, with per-tenant daily budgets as a separate quota.**
   Start-time fair queueing as in 0018, over tokens instead of slot-seconds: charge the estimated
   tokens over the tenant's weight at dispatch, settle to actual usage when the call ends. Budgets
   are a hard quota, distinct from fairness, like `max_running` vs SFQ.
3. **Upstream capacity: a static ceiling plus AIMD concurrency per lane.** A lane is one provider
   key. The gateway caps calls in flight per lane; the cap rises additively on clean responses and
   cuts by a factor β = 0.8 on 429/503, never above the configured ceiling. `Retry-After` pauses the whole lane.
   Dispatch is counted in concurrent calls (what the provider chokes on); fairness is charged in
   tokens (what a tenant consumes).
4. **Per-request failover along a configured same-class chain.** When a lane's breaker is open or a
   call exhausts its retries on a lane, it moves to the next model in its chain, mid-turn if need
   be. Each response records the model that served it.
5. **N independent replicas, no shared hot-path state.** Each replica runs its own fair queue and
   AIMD loops, with the ceiling split ceiling/N. AIMD converges without coordination, the way
   independent TCP flows share a bottleneck. Fairness is approximate and measured (experiment 4).
6. **A Postgres usage ledger with atomic reservations.** The only global state. Reserve the
   estimated cost at dispatch in one conditional update, settle to actual on completion, write one
   `llm_calls` row per call. Expired reservations are swept. Out of budget is a typed
   `budget_exhausted` error; the worker fails the run with that reason and does not retry.
7. **Prompt caching: measure only.** Gemini and OpenAI cache prefixes on their own and
   `cached_tokens` is already read back. The gateway does not place Anthropic `cache_control`
   breakpoints; Anthropic cache reads stay at 0. The ledger records cache tokens per call so the hit
   rate per provider is reported. No response cache: agent turns are unique conversations.
8. **The experiment** below, with pass bars fixed before any run.

### Wire protocol

`POST /v1/complete`, `Authorization: Bearer $GATEWAY_TOKEN` (one internal token shared by workers
and the API), `traceparent` propagated.

```ts
type GatewayRequest = {
  tenantId: string;
  runId?: string; // absent for API-side calls
  attempt?: number;
  provider: ProviderName; // the requested (primary) model
  model: string;
  request: {
    system: string;
    messages: Message[];
    tools?: ToolSpec[];
    maxTokens?: number;
  };
};
```

The response is NDJSON, one event per line, ending with exactly one `response` or `error`:

```ts
type GatewayEvent =
  | { type: 'queued'; lane: string }
  | { type: 'text'; text: string }
  | { type: 'reset' }
  | { type: 'retry'; n: number; of: number; kind: LLMErrorKind; status?: number; delayMs: number }
  | { type: 'failover'; from: string; to: string; reason: 'breaker_open' | 'retries_exhausted' }
  | { type: 'response'; response: CompletionResponse; servedBy: string; queueMs: number }
  | {
      type: 'error';
      kind: LLMErrorKind | 'budget_exhausted';
      status?: number;
      message: string;
      retryable: boolean;
    };
```

`text` and `reset` map onto `onText`; `retry` drives the worker's existing "retrying, try 2 of 4"
live message. A client abort closes the request: the gateway drops it from its queue or aborts the
upstream call, and settles whatever was spent. A stream that dies without a final event is a
transient `network` error to the worker, which takes the existing abandon path (0015).

The gateway is switched on by setting `GATEWAY_URLS`; without it, workers and the API call
providers directly as before. The client (`createGatewayProvider` in `packages/llm`) takes `GATEWAY_URLS` (comma-separated),
round-robins per call, and tries the next replica only on a connect failure before any byte
arrived. `withRetry` is not applied on top of the gateway provider: retries live in the gateway.

### Inside a replica

- **Lanes.** `GATEWAY_LANES` config: per lane the provider, key env var, base URL, and ceiling
  (max concurrent). Each replica uses `floor(ceiling / GATEWAY_REPLICAS)`, at least 1.
- **Fair queue per lane.** A call enters its primary model's lane. Per tenant, a FIFO of calls and
  a vtime. Dispatch, while the lane has a free slot and isn't paused: the backlogged tenant with the
  lowest vtime; charge `estimate / weight` at dispatch.
  - Estimate = input tokens (serialized request chars / 4) + the lane's EWMA of output tokens per
    call (starts at `maxTokens / 4`). Settled at completion by `(actual - estimate) / weight`.
  - Floor = the minimum vtime over backlogged tenants, nondecreasing. A tenant is clamped up to the
    floor only when it **re-enters** the backlog (empty queue to non-empty). A continuously
    backlogged tenant keeps its settlement credits. This is the bug the 0018 review found in the
    run queue (credits discarded by an unconditional clamp); the gateway does not repeat it.
  - Tenant weights come from the `tenants` table, cached 10 s.
- **AIMD per lane.** `limit` starts at `min(4, ceiling)`. On a successful call while
  `inflight >= limit - 1`: `limit += min(1 / limit, α)` with α = 0.05, so a window of calls
  raises the limit by `min(1, α · limit)`: one call from a limit of 20 up, 5% of the limit below
  it (changed from a flat `1 / limit` on 2026-12-16, see Results, experiment 3). On 429/503:
  `limit = max(1, limit * 0.8)`, at most once per `lastLatency` (a burst of errors from one window
  cuts once). β = 0.8, not halving: an AIMD lane that keeps probing past the true limit runs a
  sawtooth between β·L and L, so its mean is about (1 + β) / 2 of L. Halving holds ~75%; 0.8 holds
  ~90% (TCP CUBIC uses 0.7). Changed from halving on 2026-12-15, before any gateway run, once the
  bench made the sawtooth arithmetic obvious against the 90% bar. `Retry-After` pauses dispatch on the lane until it passes.
- **Retries.** A 429/503/timeout/network error requeues the call at the head of its tenant's queue
  in the same lane, keeping its charge (no double charge), up to 4 tries on that lane. A retry
  waits before requeueing: the upstream's `Retry-After`, else 500 ms doubling up to 10 s.
- **Breaker per lane.** Opens after 5 consecutive failures or > 50% failures over the last 20 calls
  within 30 s. Open lanes take no dispatch; after 15 s one probe call goes through (half-open).
- **Failover.** `FAILOVER_CHAINS` maps `provider/model` to an ordered list of same-class
  `provider/model`. A call whose lane breaker is open, or which has used its tries on that lane,
  moves to the next entry's lane, keeping its tenant and charge, and emits `failover`. With no next
  entry it fails with the last error. Anthropic was checked before building: only manual
  thinking (`type: "enabled"`) requires the last assistant turn to start with a thinking block;
  adaptive thinking (the default from Claude 4.7 on, which rejects `enabled`) has no such rule, and
  vouch sends no `thinking` param. So no special case for failing over into Anthropic
  (platform.claude.com/docs/en/build-with-claude/thinking).
- **Streaming.** The upstream call streams through `onText`; text and resets are forwarded as they
  arrive.

### Ledger and budgets

- `tenants.daily_budget_micro_usd` (nullable bigint, null = unlimited).
- `tenant_usage (tenant_id, day, spent_micro_usd, reserved_micro_usd)`, day in UTC.
- `llm_reservations (id, tenant_id, day, amount_micro_usd, expires_at)`.
- `llm_calls`: id, tenant_id, run_id, attempt, replica, lane, requested `provider/model`, served
  `provider/model`, failed_over, input / output / cache read / cache write tokens, cost_micro_usd,
  price_version, queue_ms, upstream_ms, tries, status, created_at.
- Reserve at dispatch: `UPDATE tenant_usage SET reserved = reserved + $est WHERE ... AND
spent + reserved + $est <= budget` (insert the day row first if missing); no row updated means
  `budget_exhausted`. Settle in one transaction: release the reservation, add the actual cost to
  `spent`, insert the `llm_calls` row. A sweep releases reservations past `expires_at` (10 min); each replica renews
  its live calls' reservations every 200 s, so only a dead replica's reservations expire.
- Prices: `packages/llm/prices.json`, `{ version, models: { "provider/model": { input, output,
cacheRead, cacheWrite } } }` in USD per million tokens. Each ledger row stores the version.
- Every call reserves, unbudgeted tenants included: the reservation reads the budget in the same
  statement, so a budget set while the tenant sits in the 10 s cache as unlimited applies at once.
  The cost lands on the reservation's UTC day, so a call that settles after midnight is charged to
  the day that admitted it.

### Telemetry

OTel metrics: `vouch.gateway.queue_wait{lane,tenant}`, `vouch.gateway.lane_limit{lane}`,
`vouch.gateway.inflight{lane}`, `vouch.gateway.upstream_errors{lane,kind}`,
`vouch.gateway.failovers{from,to}`, `vouch.gateway.cost_micro_usd{tenant}`,
`vouch.gateway.breaker_state{lane}` (0 closed, 1 half-open, 2 open). One span per call under the
turn's trace. The ledger adds `vouch.gateway.tokens{tenant,direction}` (a counter, at settle) and
`vouch.gateway.budget_remaining_micro_usd{tenant}` (a gauge over today's `tenant_usage`, budgeted
tenants only); the Grafana dashboard already has their panels.

### Deployment

- **Placement: the control box.** The API, Postgres and the collector are there, so the ledger's
  two writes per call stay on the box. It is on-demand, not spot, and its private address survives
  a stop and start, so hosts can be pointed at it once. Putting the gateway on the fleet hosts would
  put the keys back next to untrusted code, which is the thing it exists to remove; a separate
  instance costs money for no availability gain while the control box is itself a single box.
  One replica (`GATEWAY_REPLICAS=1`), named `control`.
- **Keys.** SecureString parameters under `/pullo/provider-keys/`, put by hand. Only the control
  role can read that path; `deploy.sh` writes them on the box into the env file only the gateway
  container loads. The host role carries an explicit deny on the path, because
  `AmazonSSMManagedInstanceCore` (attached for Session Manager) allows `ssm:GetParameter` on every
  parameter. Hosts get `GATEWAY_URLS` and `GATEWAY_TOKEN` from Parameter Store. Containers on
  the control box can still reach its instance role (hop limit 2, for the fleet controller), so
  the API could read the keys in principle; it runs only our code, never a repository's.
- **Network.** Port 3002 on the control box, opened to the hosts' security group only; the API
  uses the compose network. The token is a bearer secret shared by every caller: a sandbox escape
  that reached the worker env could spend tenants' budgets through the gateway, but could not read
  or exfiltrate a provider key.
- **Lanes.** `infra/aws/control/gateway.env`: mock (load tests), gemini, anthropic and openrouter,
  ceilings 8 per key until real limits are known. Chains go to the same model through OpenRouter
  first (a different key and upstream), then the other small model. Every model a lane or chain
  names must be in `prices.json` or the gateway refuses to start; the OpenRouter routes are priced
  from OpenRouter's models API, at the direct providers' rates.
- **Image.** `pullo-gateway` in ECR (AWS identifiers keep the original name), built arm64 on the
  control box by `build-fleet.sh` like the API and controller. The image health check polls `/healthz`; compose restarts it unless stopped
  and gives in-flight streams 2 minutes on shutdown.

## Plan

1. `packages/gateway-core`: pure, no I/O. The lane fair queue, AIMD limiter, breaker, failover
   chain resolution, token estimator, price table. Deterministic unit tests with a fake clock.
2. `apps/gateway`: the HTTP service, lanes over real providers from `packages/llm`, the NDJSON
   protocol, auth, telemetry, replica config.
3. `packages/llm`: `createGatewayProvider` (client, round robin), `gateway` as a provider name.
   Workers and the API switch to it; provider keys leave the worker and API env.
4. `packages/db`: migration for budgets, usage, reservations and the ledger; reserve, settle and
   sweep functions with real-Postgres contention tests.
5. The bench: a fake OpenAI-compatible upstream (enforced TPM with 429 + `Retry-After`, scheduled
   503 storms and outages, latency model) and a harness that drives the gateway with synthetic turns
   (sequences of calls shaped like agent loops) per tenant. Runs on GitHub Actions, no Docker.
6. Compose, deploy docs, Grafana panels. One end-to-end smoke through real workers.

## Experiment

The fake upstream and the synthetic-turn harness, 3 seeds per arm. Pass bars fixed 2026-12-15,
before any run:

1. **Noisy neighbour at the model layer.** Tenant A floods, tenant B trickles. Gateway SFQ vs no
   gateway (direct calls with `withRetry`). Pass: B's model-call wait p95 <= one call service time
   under SFQ, and >= 5x that without the gateway.
2. **Outage.** Primary lane 503s for 120 s, then is fully down for 120 s. Arms: direct with
   `withRetry`, gateway without failover, gateway with failover. Pass: turn success >= 99% with
   failover. Reported: retry amplification (upstream requests per logical call) during the storm
   for each arm.
3. **AIMD tracking.** The upstream's true concurrency limit steps down mid-run, then back up. Pass:
   steady-state throughput >= 90% of the true limit with a 429 rate <= 5%. Plot: lane limit over
   time against the true limit.
4. **Replicas.** 1 vs 2 replicas on the same load. Pass: each tenant's share within ±5 percentage
   points of the single-replica run.

Budgets get correctness tests, not an experiment: a tenant at its budget is refused exactly, with
no overshoot, across 2 replicas racing.

## Results

Run on GitHub Actions against the fake upstream, full scale, seeds 1-3, 2026-12-16
(run 49726395665, the merged gateway on main). 15 of 21 checks passed. Every missed check is listed
with what it means; the bars are kept as registered.

**1. Noisy neighbour.** Gateway SFQ passes, the direct-call control misses its bar.

| Seed | Service time | B wait p95, SFQ | B wait p95, direct |
| ---- | ------------ | --------------- | ------------------ |
| 1    | 2.04 s       | 0.99 s (0.49x)  | 3.09 s (1.50x)     |
| 2    | 2.09 s       | 1.01 s (0.48x)  | 3.09 s (1.50x)     |
| 3    | 2.07 s       | 0.79 s (0.38x)  | 3.09 s (1.51x)     |

Under SFQ, B's calls wait under half a service time while A floods. The ">= 5x without the gateway"
bar fails at 1.5x on every seed: with no queue in front of the provider, B's calls are not held
behind A's, they are refused alongside them and retried. The cost shows up as 429s and retries
instead of queue wait, and the direct arm's wait p95 sits at about one refused attempt plus the upstream's 1 s
Retry-After (3.09 s on every seed). The bar measured the wrong symptom for an arm with no queue.

**2. Outage. Pass.**

| Seed | Turn success: direct / gateway, no failover / gateway, failover | Upstream requests per call in the storm |
| ---- | --------------------------------------------------------------- | --------------------------------------- |
| 1    | 32.2% / 27.2% / 100%                                            | 2.82 / 0.47 / 1.07                      |
| 2    | 29.8% / 25.1% / 100%                                            | 3.05 / 0.43 / 1.02                      |
| 3    | 29.1% / 25.1% / 100%                                            | 3.24 / 0.28 / 1.04                      |

Failover kept every turn alive through 120 s of 503s and 120 s fully down. Retry amplification
fell from about 3 upstream requests per call with `withRetry` to about 1 with failover. Without
failover the breaker sheds load (under 0.5 requests per call), so the dead provider is not hammered,
but turns fail.

**3. AIMD tracking.** Passes at a limit of 16, misses the 429 bar at a limit of 6.

| Window, true limit | Mean in flight (share of limit) | 429 rate       |
| ------------------ | ------------------------------- | -------------- |
| 60-120 s, 16       | 14.6-14.7 (90.4-92.0%)          | 1.6-1.9%, pass |
| 180-240 s, 6       | 5.55-5.65 (92.5-94.1%)          | 9.5-9.7%, fail |
| 300-360 s, 16      | 14.5-14.7 (90.4-91.6%)          | 1.6-1.9%, pass |

Throughput holds above 90% of the true limit in every window, including after both steps. The 429
rate at a limit of 6 is the additive step: each probe asks for one call more than the limit, which
is a 17% overshoot at 6 against 6% at 16, so a sawtooth with the same period spends a larger share
of its calls over the line. A fractional increase (a step proportional to the limit) would bring
the small-limit 429 rate down; it is left as a follow-up, not tuned to this run.

**Rerun with a capped probe (2026-12-16, run 49764050349).** The probe is now `min(1, α · limit)`
per window, α = 0.05 (see AIMD per lane above). The gate is `floor(limit)`, so every probe still
overshoots by one call; what sets the 429 rate is how often a probe comes round. A flat step makes
a sawtooth cycle `(1 - β) · L` windows, `(1 - β) · L²` calls, so the share of refused calls grows
as `1 / L²`. A unit simulation of the old rule gives 10.0% at 6 and 1.9% at 16, matching the run
above; the cap keeps a cycle at least `(1 - β) / α` = 4 windows at any limit and predicts 3.4% at 6. α was set from that arithmetic, not from the bench, and the whole registered experiment was
rerun unchanged, seeds 1-3:

| Window, true limit | Mean in flight (share of limit) | 429 rate       |
| ------------------ | ------------------------------- | -------------- |
| 60-120 s, 16       | 14.5-14.6 (90.7-91.3%)          | 1.2-1.4%, pass |
| 180-240 s, 6       | 5.64-5.66 (94.1-94.3%)          | 3.4-3.5%, pass |
| 300-360 s, 16      | 14.4-14.7 (89.9-91.7%)          | 1.4-1.5%       |

The limit-6 window passes on every seed, with 429s down about 2.8x. Seed 3 misses the
throughput bar at 300-360 s by 0.12 points (89.88%): the lane was back at 16 by 277 s, so this is
the steady sawtooth, whose mean with β = 0.8 is about 90% by design and lands either side of the
bar. Recovery is slower in exchange: 6 to 16 took about 36 s instead of about 20 s. The other
experiments did not regress (noisy neighbour SFQ 0.35-0.58x, failover 99.5-100% of turns, replica
shares within 0.09 points); 17 of 21 checks passed, against 15 before.

**4. Replicas. Pass.** Shares moved at most 0.06 percentage points between 1 and 2 replicas
(A 25%, B 25%, C 50% in both).

Budgets were covered by correctness tests on real Postgres instead of an experiment: 64 concurrent
reservations against a budget for exactly 10 admit exactly 10, and spend equals the sum of
`llm_calls`.

## Alternatives considered

- **In-process middleware in each worker, state in Redis.** No new hop or service, but keys stay on
  the untrusted-code hosts and each worker only sees its slice of a provider's health.
- **Per-tenant token buckets, 429 on empty.** Admission control again (rejected in 0018), and a run
  backing off still holds its fleet slot.
- **A global concurrency cap plus budgets, no fairness.** A burst still starves others within the
  budget window.
- **Static upstream limits only.** Wrong in both directions and blind to a provider's bad hour.
- **No failover, or turn-sticky failover.** Simpler, but an outage stalls (or, mid-turn, kills)
  every turn on that provider.
- **Shared queue and limiter state in Redis, or a leader with a hot standby.** Exact fairness at
  the cost of a Redis round trip per dispatch and a new single point of failure, or a failover gap
  and one working box.
- **Async ledger with local counters.** Cheaper, but budgets leak by replicas x in-flight calls.
- **Gateway-placed Anthropic cache breakpoints.** Real savings on Claude turns; deferred, since the
  demo providers cache on their own.

## Consequences

- One more service in the path of every model call; replicas and the client's replica failover
  keep it off the single-point-of-failure list.
- Provider keys live in one place.
- Two Postgres writes per model call, small next to the call itself.
- Fairness across replicas is approximate by design, with the error measured.
- A call that fails over mid-turn loses the old provider's thinking blocks for the rest of that
  turn.
