# 0017. Sandbox fleet: spot hosts, a queue-driven autoscaler and gVisor

- Status: Proposed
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

**Workers live on the sandbox hosts.** Each host runs one pullo worker beside Docker, exactly like
the laptop does now, so every exec, file copy and diff stays local. Hosts are interchangeable and
hold no state that matters: the turn's state is the journal in Postgres (0015), so losing a host
mid-turn costs a takeover, not the turn.

**Topology.**

- One control box (t4g.medium, Graviton): Postgres, Redis, the API, the fleet controller and the
  observability stack (0016), under Docker Compose. Always on while the fleet is in use; stopped
  otherwise.
- Sandbox hosts in an Auto Scaling group: spot only, 2 vCPU / 4 GB, several instance types
  (c7i.large, c6a.large, m7i.large) across two AZs with capacity-optimized allocation, so one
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

Pending.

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
