# 0018. Tenancy and fair queueing: Postgres as the run queue, start-time fair queueing over slot-seconds

- Status: Accepted
- Date: 2026-12-14

## Context

0017 gave vouch a fleet that grows with the queue, but the queue has one line. Every turn goes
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
  `running` with a live lease. `waiting` (parked on an approval) is neither. Admission, fleet
  demand and the queue depth gauge use one definition of this split (`occupiedAt` / `backlogAt`,
  rendered to text for the raw queries), each evaluated at one instant for both sides. The claim
  applies the same split at its instant T by fencing every lease that expired by T, after which it
  reduces to whether a running row still has a lease.
- **Leases are strict.** `lease_expires_at` is persisted. Heartbeats and journal writes renew only
  a live lease that hasn't been abandoned. Before this ADR, an expired lease could renew and an
  abandoned attempt could revive itself by writing a journal step. That was harmless with one
  queue, but with quotas it means two runs could hold leases at once.
- **Lease and claim invariants.** Quotas and leases stay consistent without a lock that every
  renewal has to share with the claim, and without the claim ever locking a live lease:
  1. _Every lease-dependent write goes through `lockLease` and is fenced by the attempt, not the
     clock._ Heartbeats, journal writes, completion, suspension and abandonment lock the row, then
     check it in a later statement: same attempt, still running, lease not released and not past.
     Postgres evaluates an UPDATE's WHERE before it waits for the row and doesn't look again after a
     wait on a lock alone, so a single-statement check could pass, wait out the expiry and land
     anyway. Once a claim decides an attempt is over it releases the lease (sets it to null), and a
     null lease fails `lockLease` whatever the clock says, so a backward clock step can't revive a
     settled attempt.
  2. _A claim never blocks while it holds the advisory lock._ The only rows it locks are expired
     attempts it fences and the run it takes, both `SKIP LOCKED`. Claims are the only writers of
     `tenant_sched` and `sched_floor`: a settlement records its charge on `attempt_service` and
     never touches the scheduler rows, so there's no scheduler row a claim has to wait for or skip.
     Every claim also runs under `SET LOCAL statement_timeout` and
     `idle_in_transaction_session_timeout` of a twentieth of the lease (at most a second), so a
     stalled claim gives up instead of holding the advisory lock.
  3. _A claim only writes rows it is fencing or taking_ (plus the scheduler rows only claims
     write). It never locks a live lease on purpose: a running row with a lease counts as occupied
     and is only read. Queued rows are read without locks too, and only the run it takes is locked.
     The count needs no locks because only a claim can turn a row without a lease into one with a
     lease, and claims are serialized, so occupancy can only fall while a claim runs.

  What a heartbeat can wait for: a claim's fencing scan can still end up holding a live row, when
  a renewal commits after the scan's snapshot but before it reaches the row (Postgres locks the
  new version, rechecks it, drops it from the result and keeps the lock). A heartbeat on that row
  then waits for the rest of that one claim, which never blocks and is cut off by the timeouts
  above. So a heartbeat waits at most one claim's duration, and a claim never blocks.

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
transaction: `pg_advisory_xact_lock` in its own statement, the timeouts, then one
`clock_timestamp()` reading, the attempt's instant T, which every lease comparison in the attempt
uses, including the readiness check in the final ownership update.

1. Fence every attempt whose lease ran out by T: record its settlement and release its lease, in
   rows taken `SKIP LOCKED`. A locked expired row has a renewal or settlement in flight; it's left
   alone and counts as occupied.
2. Apply every recorded settlement that no claim has applied yet (below).
3. Read every tenant's ready and occupied counts in one statement, without row locks, and record
   eligibility (below). Occupied is a running row that still has a lease (live at T, or expired and
   busy); ready is a queued row or a running row whose lease was released.
4. Among eligible tenants, pick the one with the lowest vtime. Within it: continuations
   (attempt > 0) first, then the oldest `queued_at`, taken `FOR NO KEY UPDATE SKIP LOCKED`. A
   tenant whose ready rows are all locked is passed over for the next one in vtime order.
5. Charge the estimated service time divided by the weight at claim. The estimate is the median of
   settled attempt service times, never `finished_at - started_at`, which includes approval waits.
   FIFO picks the oldest run across eligible tenants instead, but charges and settles the same
   way, so vtime stays consistent when the policy switches.
6. Take ownership last. The final update sets the attempt's start, its first heartbeat and its
   lease expiry from one clock reading, so nothing earlier in the claim eats into the lease. If
   that update matches no row the claim throws and rolls back, so a fence or charge never commits
   without the claim it belongs to.

Each attempt stores its start, its estimate and the weight it was charged at, and settles exactly
once in the transaction that ends ownership: finish, suspend for an approval, abandon or evacuate,
or cancel. Settling records the actual seconds on `attempt_service`, next to the estimate, the
weight and the tenant's entry count at charge time. A crash with no release gets settled and
fenced at the first claim attempt that finds its lease expired, with the last heartbeat standing
in for the end time, so crashes are slightly undercharged. Time spent waiting for a takeover is
never charged.

The next claim applies each recorded settlement: actual service is added, and vtime is corrected
by (actual - estimate) / weight. Settlements are applied before eligibility is recorded, so a
returning tenant is clamped from its settled vtime. **Refund rule:** each tenant counts its
entries into eligibility. A correction for an attempt charged during the tenant's current entry
is applied in full, so a tenant that stays eligible keeps credit that takes it below the floor. A
refund for an attempt charged before its current entry may not take its vtime below the floor at
the time it's applied: that credit was earned before the clamp, and like SFQ re-entry the clamp
forfeits it. Overruns are always charged in full.

The floor only moves forward, and only tenants that can actually run move it. Eligibility is
decided by one function in the claim, under the claim lock, on every claim attempt, empty ones
included:

- A tenant is **eligible at T** when, in the one read of step 2, it has a ready row and, if it's
  capped, fewer than `max_running` occupied rows. Expired attempts are fenced and settled first, so
  ready and occupied are exact for every tenant, capped or not, as of that one snapshot.
- Transitions are recorded before a run is picked. A tenant that becomes eligible is clamped to
  `max(vtime, floor)` and its entry count goes up, so time spent idle or blocked at its cap can't be banked and then spent in a
  burst. A tenant that stops being eligible has its flag cleared. Then the floor becomes
  `max(floor, min vtime over eligible tenants)`.
- A tenant that is eligible at every attempt is never clamped and stays in one entry, so a
  settlement that corrects its vtime below the floor keeps the credit it earned. A tenant whose ready rows are merely locked by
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
  downward) and exported as `vouch.tenant.slot_seconds{tenant}`. Measured, not enforced.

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

### Known limits

- **Heartbeat wait.** The narrow case above, a renewal committing while the claim's fencing scan
  reaches its row, comes from Postgres re-checking updated rows under the lock and can't be removed
  without the claim locking rows it only needs to read. It's bounded instead: the heartbeat waits
  for at most the rest of one claim, which never blocks and is capped by its timeouts. With the
  default 30 s lease that's well under a second; with the minimum 1 s lease, each claim statement
  gets 50 ms.
- **Clock steps.** Leases are judged against the database clock. A forward step can expire leases
  early, which only costs a takeover. A backward step can't revive an attempt the claim fenced (its
  lease is null), but a backward step larger than one lease can make a renewal that lands before
  the fencing scan look expired at T, so the claim fences a lease that is in fact live. That case
  is out of scope: the database clock is assumed not to step back by more than a lease.
- **Lists in one parameter.** Tenant and run lists go to Postgres as one array parameter
  (`= any($1)`), so a claim's parameter count doesn't grow with the fleet.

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

Run on GitHub Actions (`ubuntu-latest`, 4 slots, mock model), 1000 s windows, seeds 1-3 per arm,
2026-12-15, after the claim fixes merged (run 49604095825). The measured service time was 11.5 s
median (11.5-11.9 across trials), shorter than the ≈14 s estimate above, so capacity was
4 / 11.5 ≈ 0.35 turns/s. Bars are judged against the measured service time.

| Arm, seed | B started / offered | B wait p50 | B wait p95 | B p95 / service | A thru/s | Utilization | Claim p50 / p99 |
| --------- | ------------------- | ---------- | ---------- | --------------- | -------- | ----------- | --------------- |
| SFQ 1     | 95 / 95             | 3.4 s      | 14.3 s     | 1.25×           | 0.252    | 0.99        | 7.5 / 15.0 ms   |
| SFQ 2     | 101 / 103           | 6.0 s      | 20.8 s     | 1.80×           | 0.239    | 0.99        | 8.5 / 27.7 ms   |
| SFQ 3     | 92 / 93             | 3.7 s      | 14.4 s     | 1.25×           | 0.246    | 0.98        | 8.1 / 21.1 ms   |
| FIFO 1    | 39 / 95             | 262.6 s    | 428.0 s    | 37×             | 0.302    | 0.99        | 7.9 / 20.2 ms   |
| FIFO 2    | 53 / 103            | 265.5 s    | 469.0 s    | 41×             | 0.289    | 0.99        | 8.3 / 21.2 ms   |
| FIFO 3    | 40 / 93             | 289.3 s    | 500.3 s    | 42×             | 0.288    | 0.98        | 11.9 / 28.1 ms  |

Waits count B runs that never started as censored at the window end, so FIFO's numbers are lower
bounds: roughly half of B's runs never started under FIFO.

1. **SFQ: B wait p95 ≤ one service time. Fail.** 1.25×, 1.80× and 1.25× across seeds. B's p50 is
   3-6 s, so the typical B run waits for the next slot to free, as designed. The tail comes from
   B's own bursts: B needs about 1.1 slots on average, and when two or three B runs arrive close
   together under Poisson arrivals, the later ones queue behind each other, not behind A. The bar
   ignored B's self-queueing; it is kept as registered and reported as missed.
2. **FIFO: B wait p95 ≥ 10× service. Pass.** 37-42×, with about half of B's runs never starting.
3. **SFQ: A throughput ≥ 95% of (capacity − B's demand). Pass.** B's offered rate was 0.099-0.110
   turns/s, leaving 0.238-0.249 for A; A got 0.252, 0.239 and 0.246, 99-102% of that. Utilization
   was 0.98-0.99 in every trial, so SFQ cost no throughput.

SFQ cut B's p95 wait 23-35× against FIFO on the same schedules, and every B run that arrived more
than a service time before the window end started. Claims stayed at 7.5-11.9 ms p50 and under
30 ms p99 with the fencing and settle-through-claims design.

The side tests (3:1 weights, caps, mixed service times) were not run on Actions; the caps and
contention behaviour are covered by the real-Postgres contention suite (21 cases) in CI.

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
