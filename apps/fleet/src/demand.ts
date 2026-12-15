export type TenantDemand = {
  arrivalRatePerS: number;
  /** Claimable now: queued, or running on a lease that ran out. */
  eligible: number;
  /** Running on a live lease. */
  occupied: number;
  maxRunning: number | null;
};

export type Demand = {
  arrivalRatePerS: number;
  serviceTimeS: number;
  queued: number;
  running: number;
  lastArrivalAt: number | null;
  busy: Record<string, number>;
  tenants: TenantDemand[];
};

// A single statement keeps the queue totals, tenant caps and worker counts on the same snapshot.
// Service time is the settled work per finished turn, so approval waits don't inflate it.
export const demandSql = `
  with recent as (
    select sum(s.seconds) as seconds
    from attempt_service s join runs r on r.id = s.run_id
    where r.finished_at is not null
    group by r.id
    order by max(r.finished_at) desc
    limit 50
  ), work as (
    select tenant_id, worker_id,
      status = 'running' and lease_expires_at > now() as occupied,
      status = 'queued' or (status = 'running' and (lease_expires_at is null or lease_expires_at <= now()))
        as eligible
    from runs where status in ('queued', 'running')
  ), arrivals as (
    select tenant_id, count(*) as n from runs
    where created_at >= now() - interval '5 minutes'
    group by tenant_id
  ), per_tenant as (
    select coalesce(a.n, 0)::float8 / 300 as rate,
      (select count(*) from work w where w.tenant_id = t.id and w.eligible)::int as eligible,
      (select count(*) from work w where w.tenant_id = t.id and w.occupied)::int as occupied,
      t.max_running
    from tenants t left join arrivals a on a.tenant_id = t.id
  )
  select
    (select coalesce(sum(n), 0)::float8 / 300 from arrivals) as "arrivalRatePerS",
    (select coalesce(percentile_cont(0.5) within group (order by seconds), 15) from recent)
      as "serviceTimeS",
    (select count(*)::int from work where eligible) as queued,
    (select count(*)::int from work where occupied) as running,
    (select extract(epoch from max(created_at))::float8 * 1000 from runs) as "lastArrivalAt",
    (select coalesce(jsonb_object_agg(worker_id, n), '{}') from (
      select worker_id, count(*)::int as n from work
      where occupied and worker_id is not null group by worker_id
    ) b) as busy,
    (select coalesce(jsonb_agg(jsonb_build_object(
        'arrivalRatePerS', rate, 'eligible', eligible, 'occupied', occupied, 'maxRunning', max_running
      )), '[]')
      from per_tenant where rate > 0 or eligible > 0 or occupied > 0) as tenants
`;
