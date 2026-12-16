# 0016. Observability: one trace per turn, and an open-loop load test

- Status: Accepted
- Date: 2026-12-13

## Context

After durable turns (0015), a turn can span several attempts on several workers, park on an
approval for minutes, and be taken over after a crash. What we could see about one turn was a log
line per attempt and the `timings` column on its run row. That left questions we could not answer:

- Where does the latency of a slow turn go: waiting in the queue, the model, the sandbox, verify?
- How long does a takeover take in production, not in a chaos script?
- At what arrival rate does the system stop keeping up, and what does that look like first?

## Decision

**OpenTelemetry, exported over OTLP to a Collector, with Tempo for traces and Prometheus for
metrics, read in Grafana.** Vendor-neutral on the wire: the api and workers speak OTLP and nothing
else, so moving to a hosted backend means changing one endpoint. With no
`OTEL_EXPORTER_OTLP_ENDPOINT` set, telemetry is off and costs nothing.

**One trace per turn, across processes and attempts.** The API opens a server span per request.
When a request creates a turn, the span's W3C context is stored on the run (`runs.trace_context`).
Every attempt at that turn, on any worker, starts its `turn.attempt` span from that stored
context. A turn that was taken over twice and parked once on approval reads as one trace: the
request, then each attempt with its queue wait, phases, model calls and tool calls.

The carrier lives on the row and not in the BullMQ job because the row is what survives. A job is
one attempt; a run is the turn. A resumed or rescued run gets a fresh job, and the trace has to
follow the run.

**Spans are manual.** No auto-instrumentation. On ESM it needs a loader hook registered before
anything imports, and it would bury the dozen spans that matter under hundreds of `pg.query` and
`redis.get` spans. The spans are: `<METHOD> <route>`, `turn.attempt`, `queue.wait`,
`phase.<name>`, `llm.call` (retries included, counted in `llm.retries`) and `tool.<name>`.

**Queue wait is measured from the right moment.** `runs.queued_at` is set when a run enters the
queue: on creation and again when a parked run resumes. A takeover waits from the dead worker's
last heartbeat, not from when the turn was first queued, so the histogram's `reason` label
(`new`, `resume`, `takeover`) separates congestion from recovery time.

**Metrics are histograms in seconds,** with buckets from 5ms to 10 minutes: queue wait, turn and
attempt duration, phase, model call, tool call, journal append and approval wait. Counters cover
finished turns, tokens, retries, takeovers and suspensions. Gauges cover busy and total worker
slots and the queue depth.

**The load test is open loop.** `scripts/load.ts` sends turns to the real API as a Poisson
process at stepped rates, against real workers, Postgres, Redis and sandboxes, with a scripted
model at a fixed latency. Arrivals do not wait for earlier turns to finish. A closed-loop test
(N clients, each sending its next request when the last one returns) slows down with the system
and hides the queueing it is supposed to measure: coordinated omission. For each step the test
reports throughput, utilization (rate x service time / slots), and queue wait and turn latency at
p50, p95 and p99.

## Results

Measured 2026-12-13 on one laptop (i5-13450HX, 16 cores, 16 GB, Windows 11, Docker Desktop 29):
2 workers x 2 slots, real Postgres, Redis and Docker sandboxes, the scripted model at 1.5 s a
call, 7 model calls and 6 tool calls per turn. Each step offers Poisson arrivals for 300 s, back
to back, then the queue drains.

| asked/s | arrived/s | turns | ok  | throughput/s | util | wait p50 / p95 / p99 | turn p50 / p95 / p99   |
| ------- | --------- | ----- | --- | ------------ | ---- | -------------------- | ---------------------- |
| 0.10    | 0.103     | 31    | 31  | 0.109        | 0.32 | 0.0 / 4.5 / 7.0 s    | 11.9 / 19.1 / 21.7 s   |
| 0.20    | 0.200     | 60    | 60  | 0.195        | 0.66 | 0.0 / 8.5 / 15.0 s   | 14.4 / 22.6 / 27.3 s   |
| 0.25    | 0.220     | 66    | 65  | 0.216        | 0.74 | 0.0 / 11.9 / 16.4 s  | 14.6 / 24.0 / 35.8 s   |
| 0.30    | 0.300     | 90    | 90  | 0.281        | 0.97 | 14.7 / 37.4 / 41.3 s | 27.8 / 51.2 / 53.5 s   |
| 0.35    | 0.387     | 116   | 116 | 0.286        | 1.26 | 46.5 / 88.3 / 96.4 s | 58.7 / 102.9 / 108.3 s |

Service time is 13.2 s a turn (11.5 s of it the agent phase, which is model latency), so 4 slots
top out at 4 / 13.2 = 0.30 turns/s. Throughput flattens at 0.29 and past that every extra arrival
is queue wait: turn p95 goes from 24 s at 74% utilization to 103 s at 126%. Below the knee the
p50 queue wait is zero and the p95 is Poisson bunching, which is what an open-loop test exists to
show. Utilization is computed from the rate that arrived, not the one asked for: at these sample
sizes Poisson drifts (the 0.25 step got 0.22/s), and the first version of the harness reported
the asked rate and overstated utilization by up to a quarter.

The rerun of 0015's chaos test on the shared harness, with telemetry on: 12 of 12 turns correct,
8 kills, kill to next step p50 8.6 s, p95 15.9 s, no sandbox left behind.

Every turn that came in through the API reads as one trace in Tempo: `POST /sessions` in
vouch-api, then `turn.attempt` in a worker with its `queue.wait`, each `phase.*`, and the
`llm.call` and `tool.*` spans under `phase.agent`. Every dashboard panel had data where the run
could produce it; retries, approvals and takeovers stay empty under a load test that has none.
Histogram quantiles interpolate inside buckets, so the model p95 panel reads 1.95 s for calls that
all took 1.50 s; the table above comes from the database, not the histograms.

**What the load test found.**

- One turn of 363 failed: a Postgres connection reset (`read ECONNRESET`) during a journal append
  finished the turn as `error / internal`, even though its journal held every step and a takeover
  would have resumed it. A worker that survived an infrastructure error did worse than one that
  crashed. Fixed: transient connection errors now abandon the attempt (lease released, run left
  `running`) and the reconciler takes it over like a crash. That exposed a gap from 0015: nothing
  capped lost attempts, so a turn that deterministically kills its worker would loop. Takeovers
  now count `runs.lost_attempts`, every journal append resets it, and past 5 takeovers in a row
  without a new step the turn ends as `too_many_attempts`. The first version counted every
  takeover, and the chaos test failed a turn that was killed 6 times while still making progress:
  a crash loop is a turn that can't advance, not one that gets unlucky. The pg pool also lacked an
  `error` listener, so an idle connection dying could crash the process.
- Chaos after the fix: 12 of 12 with 8 kills, and 12 of 12 with 24 kills at one every 3 s (one turn
  took 13 attempts; no turn lost more than 2 in a row).
- Prometheus dropped the first value of every new counter series, and every worker process is a
  new series, so `increase()` saw about 1 of the 8 takeovers in a chaos run. The OTLP start
  timestamp is now ingested as a zero sample (`--enable-feature=created-timestamp-zero-ingestion`,
  experimental in 3.17), and the same check reads 14 for 13 takeovers, the extra from
  `increase()` extrapolation. Increments a worker records in the 10 s before it is `SIGKILL`ed are
  still lost; the database, not the counter, is the record of takeovers.
- The dashboard summed the queue depth that every worker reports, doubling it with two workers.
  It now takes the max.
- Model calls that failed after their retries recorded no latency and lost their retry count.
  The retry wrapper now hands its retries to the final error, and the latency histogram has an
  `outcome` label. Expired approvals now record their wait too.

## Alternatives considered

- **Logs only, with a run id on every line.** Cheap, and we already have them. It can't show a
  turn's critical path across workers, and percentiles from logs mean a query engine we don't run.
- **A hosted APM (Datadog, Honeycomb).** Less to run. It would lock the instrumentation to one
  vendor unless we used OTLP anyway, and with OTLP the self-hosted stack is the same code.
- **Jaeger instead of Tempo.** Both work. Tempo stores traces in object storage with no index to
  manage and links to Prometheus from the same Grafana.
- **The trace context in the job payload.** Lost the moment a run is resumed or rescued under a
  new job id, which is exactly when a trace is most useful.
- **k6 or autocannon for load.** They generate HTTP load well but know nothing about a turn's
  lifecycle. A turn's latency is from the POST to the run reaching a final status, minutes later,
  read from the database. The harness also has to start the workers with the scripted model.

## Consequences

- Every new turn carries a trace context, and every run has a `queued_at`. Migration 0013 adds both
  and backfills `queued_at` from `created_at`.
- `@vouch/telemetry` wraps the SDK. `memoryTelemetry()` gives tests in-memory spans and metrics, so
  trace shape and metrics are asserted in unit tests, not checked by eye in Grafana.
- `infra/observability` runs the stack locally. In production the collector is the only piece the
  app depends on.
- The chaos and load scripts share one harness and one throwaway Postgres (`vouch-bench-pg` on
  5433), separate databases, separate Redis dbs.
