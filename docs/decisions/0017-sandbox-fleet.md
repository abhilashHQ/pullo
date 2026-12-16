# 0017. Sandbox fleet: spot hosts, a queue-driven autoscaler and gVisor

- Status: Accepted
- Date: 2026-12-13

## Context

Every turn runs on one machine today: the worker, Docker and the sandboxes share a laptop, and the
sandbox boundary is runc, the host kernel with namespaces and seccomp. 0016 measured what that
machine can take: 4 slots saturate at 0.29 turns/s, and past that every extra arrival is queue
wait. To serve more than one machine's worth of turns we need more hosts, something that decides
how many, and a stronger boundary than a shared kernel for code we didn't write.

Constraints: AWS only (the credits are AWS), ap-south-1, and cost matters more than peak scale.
The fleet should cost nothing when idle.

## Decision

**Workers live on the sandbox hosts.** Each host runs one vouch worker beside Docker, exactly like
the laptop does now, so every exec, file copy and diff stays local. Hosts are interchangeable and
hold no state that matters: the turn's state is the journal in Postgres (0015), so losing a host
mid-turn costs a takeover, not the turn.

**Topology.**

- One control box (t4g.medium, Graviton): Postgres, Redis, the API, the fleet controller and the
  observability stack (0016), under Docker Compose. Always on while the fleet is in use; stopped
  otherwise.
- Sandbox hosts in an Auto Scaling group: spot only, 2 vCPU / 4 GB, several instance types
  (c7i.large, c6a.large, c6i.large, m7i.large) across two AZs with price-capacity-optimized allocation, so one
  pool running dry doesn't take the fleet down. 2 worker slots per host. Min 0, max 3.
- Public subnets, no NAT gateway (it would cost more than the fleet). Hosts take no inbound
  traffic. The control box accepts Postgres, Redis and OTLP from the hosts' security group only,
  and the API and Grafana from one admin IP. Shell access is SSM Session Manager, no SSH keys.
- Host AMI baked with Docker, gVisor and the sandbox and worker images already pulled, so a cold
  host doesn't spend its first minute downloading layers. Images live in ECR.
- Terraform for everything, including an AWS Budgets alarm and a one-command teardown.

**gVisor.** Sandboxes run under `runsc` (systrap platform: seccomp traps, no KVM, works on any EC2
instance) instead of runc. A sandbox escape then has to get through gVisor's user-space kernel
before it reaches the host's. The runtime is a worker setting, so the same host can run both and
the cost can be measured on identical hardware.

**The controller sizes the fleet from the queue.** Every 10 s it reads from Postgres the arrival
rate over the last 5 minutes, the recent median service time and the turns queued or running, and
computes the slots needed:

    slots = max(ceil(arrival_rate x service_time / target_utilization), queued + running)

with target utilization 0.7, the point below which 0016 shows queue wait staying near zero. Hosts
are `ceil(slots / slots_per_host)` plus a warm spare (below), and the controller sets the group's
desired capacity. When nothing has arrived for 10 minutes the fleet goes to zero.

**Scale-in drains first.** Every host is protected from scale-in. To remove one, the controller
picks the least busy host and marks it draining (a Redis key the worker reads); the worker stops
claiming turns, finishes what it holds, and only then does the controller drop its protection and
terminate it. No turn is cut off by our own scaling.

**Spot interruptions use the crash path on purpose.** A host gets a two-minute warning (instance
metadata). Its worker stops claiming and abandons every attempt it holds, releasing the leases
(0016), so other hosts take the turns over from their journals at once instead of after a lease
times out. The controller sees the lost capacity and asks for a replacement. Tested with AWS Fault
Injection Service, which sends real interruption notices to real spot instances.

**Warm capacity is a measured trade.** A cold start is an EC2 launch plus boot plus the worker
coming up. Keeping a spare host costs its hourly price; not keeping one costs the cold start on
the first turn after a quiet spell. The controller keeps `warm_spare` hosts (0 or 1, set by
policy) while the fleet is active. Pre-started sandbox containers on each host are the second
layer, built only if the measured sandbox start under gVisor makes them worth it: locally under
runc it is 0.2 s of a 13 s turn.

## Plan

1. Terraform: VPC, security groups, IAM, ECR, budget alarm, control box with the stack. Load test
   from the control box against one manually started host.
2. Host AMI and the spot group. runc vs runsc on the same instance type: sandbox start, test run,
   whole-turn load test.
3. Controller: queue-driven sizing, scale to zero, drain on scale-in, spot interruption handling.
   FIS interruption test during a load run.
4. Cold vs warm: first-turn latency from zero hosts, with and without a spare; container pre-warm
   if the numbers call for it.
5. Results here, with what each step cost.

## Results

Runtime comparison, 2026-12-14. Same profile as 0016: open-loop Poisson arrivals, three 300 s steps,
scripted mock model at 1.5 s per call, the add-bug fixture repo. Fleet of mixed .large spot hosts (mostly c6i and c6a, see Cost),
2 slots each, group max 3 (6 slots), no warm spare, every run starting from zero hosts. Numbers are
recomputed from the runs table with `summarize()`, steps bucketed by the control box's clock.

| runtime | asked/s | arrived/s | ok    | util | service | wait p50 | wait p95 | turn p50 | turn p95 | turn p99 |
| ------- | ------- | --------- | ----- | ---- | ------- | -------- | -------- | -------- | -------- | -------- |
| runc    | 0.1     | 0.077     | 23/23 | 0.16 | 12.1 s  | 0.0 s    | 62.5 s   | 11.9 s   | 75.5 s   | 79.1 s   |
| runc    | 0.2     | 0.190     | 57/57 | 0.38 | 11.9 s  | 0.0 s    | 28.0 s   | 12.1 s   | 39.9 s   | 49.7 s   |
| runc    | 0.3     | 0.293     | 88/88 | 0.59 | 12.1 s  | 0.0 s    | 8.4 s    | 11.9 s   | 20.9 s   | 22.1 s   |
| runsc   | 0.1     | 0.080     | 24/24 | 0.17 | 12.9 s  | 0.0 s    | 40.8 s   | 12.4 s   | 54.0 s   | 57.5 s   |
| runsc   | 0.2     | 0.210     | 63/63 | 0.43 | 12.1 s  | 0.0 s    | 12.9 s   | 12.5 s   | 25.0 s   | 30.5 s   |
| runsc   | 0.3     | 0.280     | 84/84 | 0.58 | 12.4 s  | 0.0 s    | 3.9 s    | 12.5 s   | 16.8 s   | 24.8 s   |

Median phase times at 0.3/s, runc vs runsc: verify 0.13 s vs 0.30 s, copy 0.04 s vs 0.09 s,
diff 0.04 s vs 0.07 s, agent (model calls plus the commands it runs) 11.06 s vs 11.28 s, sandbox
start 0.18 s vs 0.19 s.

- gVisor costs about 0.5 s on a 12 s turn (4%). The tax sits on work that runs inside the sandbox:
  the test run and file copies take roughly twice as long under systrap, container start does not
  move. The mock model dominates these turns, so on a turn that spends more of its time running
  code inside the sandbox the share grows. It is still small enough that runsc stays the default.
- Every turn succeeded under both runtimes: 339 of 339.
- The tail is cold start, not the runtime. Each run began with zero hosts; the first turns waited
  40 to 60 s for a spot host to boot and pull, which is the whole p95 of the first step. Wait p50
  is 0 at every rate. The runsc run's lower tails come from how the cold backlog spread over the
  steps, not from gVisor being faster.
- Against 0016's laptop fleet (4 slots), 0.3/s pushed wait p95 to 37.4 s there; here the
  controller sized to 6 slots and held it at 3.9 to 8.4 s at 0.58 utilization.
- Scale to zero: with no warm spare the fleet emptied about 6 minutes after the last arrival, when
  the 5 minute arrival window drained to 0, before the 10 minute idle mark. The idle mark only
  holds hosts when `warm_spare` is set.

Spot interruption drill, 2026-12-14. Load at 0.2/s for 600 s on gVisor with 3 hosts busy; an FIS
experiment (`infra/aws/fis.tf`) sent one busy host the real two-minute notice.

- 06:38:40 experiment started; the notice reached the host's metadata about 35 s later.
- 06:39:18 the worker saw it on its 5 s poll, stopped claiming and abandoned its running turn 80 ms
  later, releasing the lease without waiting for the reconciler.
- Another host took the turn over as attempt 2 and resumed from its step journal (13 entries across both attempts). It
  succeeded in 19.7 s end to end against a 12.6 s median, so the interruption cost it about 7 s.
- 06:41:15 EC2 terminated the host on schedule.
- 140 of 140 turns succeeded; wait p95 20.1 s, turn p95 33.3 s.

The fleet also took one real spot reclaim during the runc run: AWS terminated a c7i.large at
06:03:19 with `instance-terminated-no-capacity`. Its two running turns evacuated the same way and
succeeded on attempt 2.

Drain on scale-in: across 515 runs that day and dozens of controller scale-ins under load, no
turn was cut off. The only retries were the three spot evacuations, all of which succeeded; the
only failures were 34 clone errors from a bake bug (the fixture repo owned by root), fixed in the
bake.

Scale-in was flapping. The group's activity history shows hosts launched and drained 30 to 90 s
later, for example one up at 06:14:17 and gone at 06:14:48. The controller sized from the instant
queued + running count, which swings with every Poisson burst, and drained as soon as it dipped.
Fixed: scale-out stays immediate, draining only goes below the highest need of the last
`FLEET_SCALE_IN_DELAY_S` (300 s). A side effect is that the fleet now empties about 5 minutes
after need reaches zero, close to the 10 minutes this ADR planned. Rerun of the drill's profile
(0.2/s for 600 s from zero hosts, no FIS) with the fix: 3 launches and no terminations during the
load, against 7 launches and 4 terminations in the same window before; 106 of 106 turns
succeeded. Its wait p95 of 41.1 s is the cold start of the first turns while the hosts booted.

First turn after a quiet spell, one turn each through the control box API:

| fleet               | wait   | turn   |
| ------------------- | ------ | ------ |
| cold, zero hosts    | 35.8 s | 48.7 s |
| one warm spare host | 0.0 s  | 12.6 s |

A spare saves about 36 s on the first turn, for about $0.04 an hour on spot while it is held. It
stays off by default (`FLEET_WARM_SPARE=0`); with no traffic most of the day, paying for an idle
host to save half a minute on the first turn is the wrong trade at this scale. One sample each,
so it says how big the gap is, not its spread.

Cost, from Cost Explorer on 2026-12-15 (usage records only, before credits). Cost Explorer has
no hourly data on this account, so the split per step comes from the group's activity history
(launch to termination, UTC, the same clock as the times above) priced at the day's blended
rates: a spot host-hour all in (instance, 30 GB gp3, public IPv4) at about $0.045, the control box
at about $0.027 an hour running.

| step                              | when (UTC)        | what billed                               | cost  | turns | per turn |
| --------------------------------- | ----------------- | ----------------------------------------- | ----- | ----- | -------- |
| 1. base and control box           | 12-13 17:55-18:25 | t4g.medium 0.47 h, gp3, IPv4, ECR         | $0.04 |       |          |
| 2. host AMI bake                  | 12-14 05:20-05:40 | c7i.large on-demand 0.28 h                | $0.03 |       |          |
| 2. bake-bug run                   | 12-14 05:33-05:46 | 3 hosts, 0.23 host-h                      | $0.02 | 34    | failed   |
| 2. runc vs runsc                  | 12-14 05:48-06:31 | 19 hosts, 1.59 host-h                     | $0.09 | 339   | $0.00027 |
| 3. FIS drill                      | 12-14 06:31-06:47 | 8 hosts, 0.65 host-h                      | $0.04 | 140   | $0.00027 |
| 4. cold vs warm                   | 12-14 07:15-07:28 | 3 hosts, 0.36 host-h                      | $0.03 | 2     |          |
| 3. scale-in fix rerun             | 12-14 07:34-07:54 | 3 hosts, 0.84 host-h                      | $0.05 | 106   | $0.00046 |
| control box between runs          | 12-14             | t4g.medium about 0.6 h                    | $0.02 |       |          |
| fixed: control box disk, AMI, ECR | per day           | 30 GB gp3, AMI snapshot, 2.3 GB of images | $0.10 |       |          |
| total                             | 12-13 to 12-15    |                                           | $0.41 | 621   |          |

- Spot hours on 12-14 came to 3.25 h for $0.136, $0.042 an hour blended. The price-capacity
  allocation put most of them on c6i.large (1.49 h), then c6a.large (0.77 h), c7i.large (0.66 h)
  and m7i.large (0.33 h), so the fleet in the runs above was mixed, not all c7i.large.
- A turn on this fleet cost about $0.0003 at 0.2 to 0.3 turns/s, cold starts and the scale-in tail
  included, with the mock model, so no model spend. The rerun costs more per turn because the 300 s
  scale-in delay holds hosts after the load stops. At 0.58 utilization and no cold start the host
  share works out to about $0.00013 a turn (2 slots, 12.4 s turns) plus $0.00003 for the control
  box at 0.3/s.
- The FIS experiment shows no line item of its own; its cost is the hosts it ran against.
- Idle, the fleet is the control box's 30 GB disk (about $0.09 a day, $2.7 a month) and the AMI
  snapshot and ECR images (about $0.4 a month together). Left running, the control box adds about
  $0.66 a day.
- Caveats: the figures are Cost Explorer estimates and lag by up to a day, 12-15 is incomplete.
  Every usage line was offset by credits, so the net bill is $0. The `project` tag is applied by
  Terraform but not activated as a cost allocation tag, so Cost Explorer shows all of it as
  untagged and the split above is by usage type and timeline, not by tag.

## Alternatives considered

- **A remote sandbox service** (workers on the control box, an agent per host, a placement
  scheduler bin-packing sandboxes). The stronger scheduler, but every exec and file operation in
  the agent loop becomes a network round trip, and it needs an RPC protocol, host failure
  handling and placement logic on top of the autoscaler. Our hosts run one kind of workload in
  fixed-size slots, so placement has little to optimize.
- **Kubernetes (EKS) with the gVisor runtime class.** The standard shape for this. The control
  plane alone costs about $73 a month, more than the fleet, and the parts that matter here
  (sizing from the queue, draining, spot handling) would still be ours.
- **Firecracker microVMs.** A stronger boundary than gVisor, but it needs KVM: bare-metal
  instances on EC2, the cheapest well over a dollar an hour.
- **AWS target-tracking scaling on a queue metric.** Works for "keep N per instance", but it
  scales in by terminating whatever instance it picks, mid-turn, and can't see service time.
- **On-demand hosts.** About twice the price of spot for a workload that already survives losing
  a host.
- **ASG warm pools.** Supported with mixed instances policies since November 2025, but not
  confirmed for spot, and a stopped instance still pays for its disk. A spare running host is the
  same trade, measurable, and under our control.

## Consequences

- The worker learns two signals, draining and spot interruption, and the sandbox runtime becomes
  configurable.
- A fleet controller process and `infra/aws` (Terraform) join the repo.
- Cost is bounded by the group's max size and the budget alarm; idle cost is the control box, or
  nothing when it's stopped.
