# 0015. Durable turns: a step journal in Postgres

- Status: Accepted
- Date: 2026-12-13

## Context

A turn was a single function call on one worker. Everything it had done lived in that process: the
conversation, which files the agent had viewed, the sandbox's working tree. Three things followed.

- **A dead worker lost the turn's progress.** A redelivered job reclaimed the run and started the
  turn over from the first model call: every token and every tool call paid for twice, and a turn
  that crashed near the end redid all of it.
- **Approvals held capacity hostage.** A call waiting for approval polled Postgres inside the job
  for up to 10 minutes, keeping its worker slot and its sandbox the whole time. Two people thinking
  about an approval could stall a two-slot demo for everyone.
- **Liveness depended on Redis.** A redelivered BullMQ job took the run over whether or not the
  worker holding it was still alive, and the reconciler ran only at startup.

## Decision

**The journal is the turn.** Every completed step is appended to `run_journal` before the loop
moves on: a model response (full content, usage, stop reason), or the result of one tool call.
Replaying a run's entries through the same loop rebuilds its exact state without calling the model
or running tools: entries are matched to the step and call they belong to, and a journal that
doesn't match the turn is refused (`JournalMismatch`) instead of being reinterpreted.

**The sandbox is derived state.** A tool call that can change files journals the cumulative
binary diff of the workspace after it ran (only when it changed). A resumed attempt starts a box
the usual way and applies the last journaled diff, instead of snapshotting a container. That gives
the crash semantics:

- a model call in flight when the worker dies is made again (tokens, not correctness)
- a tool call in flight is lost along with the box, and runs again in a box rebuilt from the diff
  before it, so each call is atomic with respect to the workspace
- background processes the agent started do not survive a resume; nothing in the loop relies on
  them, and a later `run_tests` starts what it needs

**Tool state is journaled with the call that changed it.** `str_replace_edit` refuses to edit a
file the agent hasn't viewed at its current content; the viewed-file hashes live in the tool
context. Each tool entry carries a snapshot of them when they changed, and replay restores it. The
chaos test found this: without it, every edit after a resume failed.

**Writes are fenced on the attempt.** An append locks the run row, checks the attempt still holds
it, inserts under a unique `(run_id, seq)`, and renews the lease, in one transaction. A zombie
worker can't write, and a step can't be journaled twice.

**Leases, not job locks.** `claimRun` takes a queued run, or a running one whose `heartbeat_at` is
older than the lease (30 s). Workers renew it every 2 s and on every journal append. A live
attempt can no longer be stolen by a redelivered job. A reconciler on every worker, every 10 s,
makes the queue agree with Postgres: queued runs without a live job get one, runs with an expired
lease get a takeover job, unanswered approvals are expired.

**Approvals park the run.** An undecided call sets the run to `waiting` and creates the approval
in one transaction, so a decision can't land in between. The job ends and frees its slot; the box
goes back to the worker's session pool. The decision sets the run back to `queued` and enqueues
it; whichever worker claims it replays to the call and finds the answer recorded. Approvals are
keyed by `(run_id, step, call_id)` because some providers reuse call ids across steps.

**Queue jobs are per attempt** (`<run>-<attempt>`), since BullMQ ignores an add under the id of a
job it remembers. A job past the first attempt is continuing work someone is waiting on, so it
goes to the head of the wait list (`lifo`); `priority` would do the opposite, since BullMQ only
serves prioritized jobs once the wait list is empty.

**Dead workers' sandboxes are reaped.** Each worker keeps a 30 s liveness key in Redis; janitors
remove boxes whose owner's key expired, instead of waiting for the one-hour age limit.

## Results

`apps/worker/scripts/chaos.ts` runs real worker processes against Postgres, Redis and Docker
sandboxes, with a scripted model (1.2 s per call) and a `SIGKILL` to a random busy worker every
4 s. Each run checks that every turn succeeded, its diff has the fix, the clean-box verify passed,
its journal is gapless, and it holds exactly one entry per step.

| setup                                  | kills | turns interrupted | correct | kill to next step p50 / p95 |
| -------------------------------------- | ----- | ----------------- | ------- | --------------------------- |
| 6 turns, 9 slots                       | 4     | 6                 | 6/6     | 9.6 s / 10.9 s              |
| 12 turns, 6 slots, resumes queued last | 12    | 6                 | 12/12   | 12.2 s / 59.9 s             |
| 12 turns, 6 slots, resumes at the head | 13    | 8                 | 12/12   | 11.3 s / 18.6 s             |
| 12 turns, 6 slots, resumes at the head | 10    | 10                | 12/12   | 10.7 s / 17.8 s             |
| 12 turns, 6 slots, 33 kills in 187 s   | 33    | 10                | 12/12   | 19.4 s / 48.1 s             |

With free slots, recovery is the lease (5 s in these runs) plus a reconcile tick, a sandbox rebuild
and one model call. Under saturation the tail is a rescued turn waiting for any slot to free up.
The last row kills each worker about every 12 s, roughly one recovery window, so turns are killed
again while recovering; every one still finished. No run left a dead worker's sandbox behind.

## Alternatives considered

**Temporal.** The standard answer for durable execution, and its replay model is the one used here.
It brings a cluster (frontend, history, matching, a database) to operate for one VM's worth of
work, and its determinism rules would have to wrap an agent loop whose effects already go through
two narrow points: the model and the tools. Journaling at those two points gets the same
guarantees with one table.

**DBOS or Restate.** Lighter, and DBOS also checkpoints into Postgres. Both would still own the
workflow runtime, while the hard part here is specific to this system: rebuilding a sandbox from a
diff, fencing on attempts, parking on approvals. That logic would be the same on top of either.

**Snapshotting the container (CRIU, `docker commit`).** Captures processes too, but checkpoints are
large and slow, CRIU needs privileges the worker shouldn't have, and a snapshot is tied to one host.
A diff is a few kilobytes and restores anywhere.

**Keep polling for approvals, with more slots.** Cheaper to build, but capacity would scale with
how long people take to answer, not with how much work there is.

## Consequences

- A turn survives its worker. A takeover costs a lease, a rebuild and the step that was in flight.
- Approvals cost nothing while they wait. A parked run holds no slot; its kept box is reaped by
  the session pool's idle timer if the answer is slow.
- Every mutating tool call runs `git diff` in the box before the loop continues. On the fixtures
  this is milliseconds; on a large repo it grows with the size of the change, not the repo.
- The journal stores full model responses and tool outputs, so it is larger than the trace, which
  caps outputs at 2,000 characters. It is kept for the life of the run.
- Model responses must be replayable as recorded, so their content has to be JSON. It is for every
  current provider, including the opaque blocks some carry between calls.
- The Codex engine is not journaled: a crash restarts its phase from the turn's start, as before.
