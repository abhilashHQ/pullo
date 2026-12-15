# 0018. Tenancy and fair queueing: Postgres as the run queue, start-time fair queueing over slot-seconds

- Status: Proposed
- Date: 2026-12-14

## Context

0017 gave pullo a fleet that grows with the queue, but the queue has one line. Every turn goes
through one BullMQ queue, FIFO for new turns and LIFO for continuations, and every claim takes the
run the job names. Nothing on `sessions` or `runs` says whose it is, and the API trusts whoever
calls it (only the web app has a sign-in, 0011). So if one caller submits 500 turns, the next
caller's turn waits behind all 500. The fleet can scale out, but only to `maxHosts`, and a burst
bigger than the fleet turns into wait for everyone.

Goal: several tenants share one fleet, and one tenant's burst doesn't starve the others. The proof
is a noisy-neighbour experiment: tenant A floods, tenant B trickles, and B's queue wait p95 is
measured before and after.

Constraints: claims are rare (a turn holds a slot for 10 to 50 s; 4 local slots saturate at
0.29 turns/s, 0016), the fleet is small (0 to 3 hosts, 2 slots each), and every attempt is
already fenced by a lease in Postgres (0015).

## Decision

### Tenants

**A tenant is an org.** A `tenants` table holds the name, a `weight` (> 0), and two nullable
quotas: `max_running` and `max_queued`. There's no users table yet. Users inside a tenant are an
auth feature and don't change the fairness story.

**The tenant comes from a credential.** `api_keys` stores hashed keys bound to a tenant, and the
API resolves `Authorization: Bearer <key>` on every request except health probes. The web app's
sign-in maps to a `default` tenant, and both of its API clients (the normal one and the SSE
stream route) send that tenant's key. A tenant id taken from a header would let a noisy tenant
claim to be a quiet one.

**Isolation is enforced, not assumed.**

- `tenant_id` lives on `sessions` and is copied onto `runs` (the scheduler, the claim and the
  fleet's demand query read `runs` without a join). `UNIQUE (id, tenant_id)` on sessions and a
  composite FK from runs mean a run can't drift to a different tenant than its session.
  Sessionless runs keep a plain FK to `tenants`.
- Every API-facing DB function takes the tenant, and ownership is part of the WHERE clause of
  mutations too, not only the first lookup. A foreign resource is a 404. Workers, the reconciler
  and the fleet use separate global functions with explicit names.
- GitHub App installations are bound to tenants (`tenant_installations`), and listing, cloning and
  publishing check the binding. Otherwise any tenant could point a session at another tenant's
  private repo and get a valid installation token.
- Settings are keyed by tenant, and the install cache is namespaced by tenant.

**Migration:** insert `default`, add the columns nullable, backfill, then add the constraints. The
deploy is one box, so the API and workers stop for it.

### Postgres is the run queue

BullMQ goes away for runs (it stays for publishing). A worker runs a claim loop with N slots: when
a slot is free and the worker isn't draining or evacuating, it calls `claimNext(workerId)`. If
nothing is eligible it waits for a `NOTIFY` (sent inside the create, resume and release
transactions, so a rollback sends nothing) or a 2 s poll, whichever comes first. The listener uses
a direct, unpooled connection (Neon's pooler is PgBouncer in transaction mode, which can't hold a
`LISTEN`), reconnects with backoff and rescans after every reconnect. Wake-ups are coalesced per
worker, and a slot stops trying after an empty claim.

- **Eligible:** `queued`, or `running` with an expired or released lease. **Occupied:**
  `running` with a live lease. `waiting` (parked on an approval) is neither. The claim, admission,
  fleet demand and the queue depth gauge all use one definition of this split (`occupiedAt` /
  `backlogAt`, rendered to text for the raw queries), each evaluated at one instant for both sides.
- **Leases are strict.** `lease_expires_at` is persisted. Heartbeats and journal writes renew only
  a live lease that hasn't been abandoned. Before this ADR, an expired lease could renew and an
  abandoned attempt could revive itself by writing a journal step. That was harmless with one
  queue, but with quotas it means two runs could hold leases at once.
- **Lease invariants.** Two rules keep quotas and leases consistent without a lock that every
  renewal has to share with the claim:
  1. _Every write that depends on a lease holds the run row before it checks the lease._
     Heartbeats, journal writes, completion, suspension and abandonment all go through one path
     (`lockLease`): lock the row, then check the lease in a later statement, against the clock at
     that point. Postgres evaluates an UPDATE's WHERE before it waits for the row and doesn't look
     again after a wait on a lock alone, so a single-statement check can pass, wait out the expiry
     and land anyway. With the row held first, an attempt that passes owns the row until it
     commits, and one that fails changes nothing. So a lease that a claim reads as expired, under
     its row lock, can never be renewed, finished or parked afterwards.
  2. _A claim never waits while it holds a run row._ It takes every lock it can wait for first
     (the advisory lock, then every `tenant_sched` row), and only then touches run rows, always
     with `NOWAIT` or `SKIP LOCKED`, in `FOR NO KEY UPDATE` mode so that settling or claiming a
     row it already holds never waits to upgrade the lock. Settlements lock a run and then its tenant's scheduler row,
     so the reverse order would let one stalled settlement hold a claim that holds other tenants'
     run rows, and their healthy heartbeats would wait behind it until their leases ran out. With
     this order the run rows a claim holds are held only for a tail that can't block, and a
     heartbeat waits behind a claim for milliseconds at most.
- **Renewals don't take the claim lock.** A renewal that's in flight when the claim reads would
  otherwise be missed. So the claim reads each tenant's queued and running rows in one statement
  `FOR NO KEY UPDATE NOWAIT` in a savepoint (foreign-key checks from event and journal inserts
  take only a key-share lock, so they don't conflict): backlog and live leases come from the same read, and once the
  rows are held nothing can change them until the claim commits. If a row is held by an in-flight
  heartbeat, journal write or settlement, the read fails at once and the tenant's state at this
  attempt is unknown. Waiting would hold the global claim lock; `SKIP LOCKED` would undercount. A
  shared advisory lock on every heartbeat and journal write would have queued the whole fleet's
  renewals behind each claim.
- **Takeover semantics don't change:** attempt + 1, `lost_attempts` + 1 only on a takeover, and
  `started_at` kept.
- `claimNext` returns the row as it was before the claim plus the new attempt, and
  `executeClaimed` takes that instead of claiming again. The worker has no other claim path.
- **Drain and spot** move from `worker.pause(true)` to a `pause()` / `busy` interface on the loop.
  A slot reserves `busy` before it awaits a claim, so drain never reads 0 while a claim is in
  flight, and an evacuation abandons a claim that lands after the abort.
- The reconciler loses its per-run job bookkeeping (a stale lease is claimable already). Approval
  expiry moves to the API, which is always up, so it still runs when the fleet is at zero.
- Approval decide and resume become one transaction that locks the run first, the same lock order
  as cancel. Before, a crash between them left a run parked forever.

### Fairness: start-time fair queueing over slot-seconds

`tenant_sched` keeps a virtual time per tenant and a global floor. `claimNext` runs one short
transaction: `pg_advisory_xact_lock` in its own statement, every `tenant_sched` row locked, then
one `clock_timestamp()` reading, the attempt's instant T, which every lease comparison in the
attempt uses, including the readiness check in the final ownership update.

1. Read each tenant with queued or running rows under locks, settle any attempt whose lease ran
   out with its charge still open, and record eligibility (below).
2. Among tenants with room confirmed by the locked read (and uncapped tenants whose read was
   unknown), pick the one with the lowest vtime.
3. Within that tenant: continuations (attempt > 0) first, then the oldest `queued_at`, taken
   `FOR UPDATE SKIP LOCKED`. A tenant whose ready rows are all locked is passed over for the next
   one in vtime order.
4. Charge the estimated service time divided by the weight at claim. The estimate is the median of
   settled attempt service times, never `finished_at - started_at`, which includes approval waits.
   FIFO picks the oldest run across tenants with room instead, but charges and settles the same
   way, so vtime stays consistent when the policy switches.
5. Take ownership last. Everything that can wait on another transaction (eligibility bookkeeping,
   settling a crashed attempt, the charge) happens first, and the final update sets the attempt's
   start, its first heartbeat and its lease expiry from one clock reading. Otherwise a settlement
   holding another tenant's `tenant_sched` row could leave the worker holding a claim whose lease
   had already run out. If that update matches no row the claim throws and rolls back, so a
   settlement or charge never commits without the claim it belongs to.

Each attempt stores its start, its estimate and the weight it was charged at, and settles exactly
once in the transaction that ends ownership: finish, suspend for an approval, abandon or evacuate,
or cancel. Settlement corrects vtime by (actual - estimate) / weight. A crash with no release gets
settled at the first claim attempt that reads its lease as expired, with the last heartbeat
standing in for the end time, so crashes are slightly undercharged. Time spent waiting for a
takeover is never charged. Settling a dead attempt before eligibility is recorded matters: a
tenant re-entering is clamped from its settled vtime, so a correction it earned before it left
can't be spent after the clamp.

The floor only moves forward, and only tenants that can actually run move it. Eligibility is
decided by one function in the claim, under the claim lock, on every claim attempt, empty ones
included:

- A tenant is **eligible at T** when, in the one locked read of its queued and running rows, at
  least one row is backlog at T (the shared split) and, if it's capped, fewer than `max_running`
  are live at T. Backlog and room come from the same statement, so a renewal can't land between
  them. If the read can't be taken without waiting, its eligibility at T is unknown and its flag
  keeps its previous value: eligibility only changes on a definite observation. An unknown
  uncapped tenant can still be claimed from (its cap can't be exceeded); an unknown capped one
  can't.
- Transitions are recorded before a run is picked. A tenant that becomes eligible is clamped to
  `max(vtime, floor)`, so time spent idle or blocked at its cap can't be banked and then spent in a
  burst. A tenant that stops being eligible has its flag cleared. Then the floor becomes
  `max(floor, min vtime over eligible tenants)`.
- A tenant that is eligible at every attempt is never clamped, so a settlement that corrects its
  vtime below the floor keeps the credit it earned. A tenant whose ready rows are merely locked by
  another transaction is still eligible: row locks don't change its backlog or its room.
- vtime only moves at claims, so eligibility is sampled at claim attempts. A tenant that goes idle
  and comes back between two attempts hasn't banked anything and isn't clamped.

What this guarantees: over time, backlogged tenants get slot-seconds in proportion to their
weights, and a newly arriving tenant waits roughly until the next slot frees up. This is
estimated-service fair scheduling with corrections, so the textbook SFQ bounds don't carry over
exactly. While the estimate is wrong (15 s estimated, 50 s real), a tenant can get extra starts
until its corrections land.

**Ceiling:** the advisory lock serializes every claim. That's fine at well under 1 claim/s, and
the experiment measures claim latency (successful, empty and lock wait) so this ADR can state
where it stops being fine.

### Quotas

- `max_running` is enforced at claim. It's a quota and doesn't redistribute capacity: a capped
  tenant's backlog waits even if slots are idle. Fairness only shares capacity under contention
  and never leaves a slot idle while there's work.
- `max_queued` is enforced at create. The tenant row is locked, then the backlog counted (queued
  runs plus running ones with an expired or released lease), then the run inserted, so two concurrent creates can't both slip in. Over the cap gives a 429 with
  `Retry-After` from the tenant's entitled share of capacity, with a positive fallback when it has
  none yet. A resume after an approval is not an admission and skips the cap.
- Actual slot-seconds per tenant are stored separately from vtime (which can be corrected
  downward) and exported as `pullo.tenant.slot_seconds{tenant}`. Measured, not enforced.

### Fleet sizing

One shared pool, with no per-tenant hosts. `capacity()` sizes from demand clipped to each tenant's
cap:

- Backlog term: the sum over tenants of min(eligible_t + occupied_t, max_running_t), where expired
  leases count as eligible backlog, not as busy.
- Rate term: the sum over tenants of min(λ_t·S/ρ, max_running_t). Fractions are summed first and
  rounded once. S stays the global median service time (a per-tenant S needs more samples than a
  small tenant produces).
- `minServing` uses the clipped backlog too. Per-worker busy counts only live leases, so a dead
  host doesn't look loaded when choosing what to drain.

## Plan

1. Strict leases and the atomic approval resume.
2. Tenants, API keys, scoping, installation binding, per-tenant settings and cache.
3. The claim loop, `claimNext` and SFQ, behind `SCHED_POLICY=fifo|sfq`.
4. Quotas.
5. Fleet demand.
6. Two-tenant harness and the experiment.

## Experiment

`load.ts --tenants A:0.6@0-1000,B:0.1@60-1000 --seed N`: two seeded Poisson streams, each tenant
on its own API key, the same schedule replayed in each arm. Local, 4 slots (2 workers × 2), mock
model at 1500 ms with 2 reads (≈14 s service, ≈0.29 turns/s capacity), autoscaling off, no caps,
`tenant_sched` reset between trials. A runs at about 2× capacity. B needs about 1.4 slots, under
its fair share of 2, and starts after A has saturated the slots.

Arms: `SCHED_POLICY=fifo` (oldest `queued_at` across tenants, today's behaviour) and `sfq`, same
binary. Three seeds per arm, at least 100 B samples.

Reported: B wait p50/p95/p99, B runs that never started counted as censored (not dropped), A
throughput, slot utilization, claim latency.

Pass criteria, fixed before running:

1. SFQ: B wait p95 ≤ one service time.
2. FIFO: B wait p95 ≥ 10× that.
3. SFQ: A throughput ≥ 95% of (capacity − B's demand), so no slot sat idle.

Side tests: weights 3:1 with both tenants backlogged (slot-seconds share near 75/25), caps (A never
above `max_running`, over-cap create gets a 429), and mixed 10 s and 50 s service times if the
harness can script per-tenant turn lengths. Contention tests (simultaneous claims, quota races,
lock order, listener recovery) run on real Postgres with several connections, since PGlite only
has one.

## Results

Pending.

## Alternatives considered

- **Per-tenant BullMQ queues with a DRR dispatcher.** A new process that has to stay up, plus an
  extra hop. To keep fairness tight, its ready queue has to stay about one slot deep, so it does a
  claim query's job, worse. It also can't see live per-tenant slot counts, and Postgres already
  has them.
- **BullMQ kept as a doorbell, with fairness in the claim.** This was the first proposal. Review
  found it stranded takeovers (expired-lease runs are `running`, not `queued`) and broke the
  reconciler's job-equals-run invariant. Keeping BullMQ as anonymous wake-ups would mean two
  sources of truth and replenishment logic to keep them in sync.
- **Weighted share of running slots (lowest running/weight wins).** Simple, but it has no history.
  On 1 slot every score is 0, so it falls back to FIFO, and with weights 9:1 on 4 slots it gets
  stuck at 3:1 for good.
- **Token buckets at admission.** They cap request rate, but slots and backlog are what's scarce.
  A tenant inside its rate can still fill every slot, and a slow, steady tenant can still build an
  unbounded backlog.
- **Tenant per user, or a tenant id with no table.** Users are the wrong unit for quotas, and a
  bare id has nowhere to keep weights and limits.

## Consequences

- Postgres is on the claim path, behind one global lock. The measured claim latency sets the
  ceiling, and past it the next step is sharding the lock by tenant group or moving to a
  dispatcher.
- Losing Redis no longer loses queued work. Redis is left with live streams, fleet drain keys and
  the publish queue.
- Every API query carries a tenant, so a missing scope is a bug the tests have to catch. Route
  tests check that foreign ids return 404.
- Workers need a second, unpooled database URL.
