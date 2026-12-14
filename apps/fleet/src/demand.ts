export type Demand = {
  arrivalRatePerS: number;
  serviceTimeS: number;
  queued: number;
  running: number;
  lastArrivalAt: number | null;
  busy: Record<string, number>;
};

// A single statement keeps the queue totals and worker counts on the same snapshot.
export const demandSql = `
  with recent as (
    select extract(epoch from finished_at - started_at)::float8 as seconds
    from runs
    where finished_at is not null and started_at is not null
    order by finished_at desc
    limit 50
  ), workers as (
    select worker_id, count(*) as busy
    from runs where status = 'running'
    group by worker_id
  )
  select
    (select count(*)::float8 / 300 from runs
      where created_at >= now() - interval '5 minutes') as "arrivalRatePerS",
    (select coalesce(percentile_cont(0.5) within group (order by seconds), 15)
      from recent) as "serviceTimeS",
    (select count(*)::int from runs where status = 'queued') as queued,
    coalesce(sum(busy), 0)::int as running,
    (select extract(epoch from max(created_at))::float8 * 1000 from runs) as "lastArrivalAt",
    coalesce(jsonb_object_agg(worker_id, busy) filter (where worker_id is not null), '{}') as busy
  from workers
`;
