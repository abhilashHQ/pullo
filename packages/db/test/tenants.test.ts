import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  addTurn,
  appendRunEvents,
  bindInstallation,
  cancelRun,
  completeRun,
  createApiKey,
  createCommit,
  createSession,
  createTenant,
  DEFAULT_TENANT_ID,
  ensureDefaultKey,
  getSession,
  getSettings,
  installationIds,
  listRunEvents,
  MIGRATIONS_DIR,
  saveSettings,
  setPublishState,
  tenantForKey,
} from '../src/index.ts';
import { claimRun, sql, testDb, type TestDb } from '../src/testing.ts';

let db: TestDb;
beforeAll(async () => {
  db = await testDb();
});
afterAll(async () => {
  await db.$client.close();
});

it('upgrades pre-tenancy sessions, both kinds of run and default settings', async () => {
  const pg = new PGlite();
  try {
    const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR });
    for (const migration of migrations.slice(0, 16)) {
      for (const statement of migration.sql) await pg.exec(statement);
    }
    await pg.exec(`
      insert into sessions(title) values ('old');
      insert into runs(task,session_id,turn) select 'first',id,1 from sessions;
      insert into runs(task) values ('standalone');
      insert into settings(id,data) values ('default','{"model":"saved"}');
    `);
    for (const migration of migrations.slice(16)) {
      for (const statement of migration.sql) await pg.exec(statement);
    }
    const owners = await pg.query(
      'select tenant_id from sessions union all select tenant_id from runs union all select tenant_id from settings',
    );
    expect(owners.rows).toEqual(Array(4).fill({ tenant_id: DEFAULT_TENANT_ID }));
    expect((await pg.query('select data from settings')).rows).toEqual([
      { data: { model: 'saved' } },
    ]);
    expect(
      (await pg.query('select tenant_id,vtime,service_seconds from tenant_sched')).rows,
    ).toEqual([{ tenant_id: DEFAULT_TENANT_ID, vtime: 0, service_seconds: 0 }]);
    expect((await pg.query('select vtime from sched_floor')).rows).toEqual([{ vtime: 0 }]);
    await pg.exec("insert into tenants(name) values ('other')");
    await expect(pg.exec("insert into runs(task) values ('missing')")).rejects.toMatchObject({
      code: '23502',
      column: 'tenant_id',
    });
    await expect(
      pg.exec("insert into sessions(title,tenant_id) values ('missing',null)"),
    ).rejects.toMatchObject({ code: '23502' });
    await expect(
      pg.exec("insert into runs(task,tenant_id) values ('unknown',gen_random_uuid())"),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      pg.exec(
        "insert into runs(task,tenant_id,session_id,turn,status) select 'bad',t.id,s.id,2,'succeeded' from tenants t cross join sessions s where t.name='other'",
      ),
    ).rejects.toMatchObject({ code: '23503', constraint: 'runs_session_tenant_fk' });
    await pg.exec('delete from sessions');
    expect((await pg.query('select task from runs')).rows).toEqual([{ task: 'standalone' }]);
  } finally {
    await pg.close();
  }
});

async function upgradeFromPhase3(pg: PGlite, seed: string) {
  const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR });
  for (const migration of migrations.slice(0, 15)) {
    for (const statement of migration.sql) await pg.exec(statement);
  }
  await pg.exec(seed);
  for (const migration of migrations.slice(15)) {
    for (const statement of migration.sql) await pg.exec(statement);
  }
}

// The migrator applies every pending migration in one transaction, so a deploy that is several
// migrations behind runs them together. An enum value added there can't be used until it commits.
it.each([
  ['0000_init', 1],
  ['0011_permission_modes_and_approvals', 12],
])('upgrades through the real migrator from a database committed at %s', async (_, applied) => {
  const dir = mkdtempSync(join(tmpdir(), 'pullo-migrations-'));
  const pg = new PGlite();
  try {
    cpSync(MIGRATIONS_DIR, dir, { recursive: true });
    const journalPath = join(dir, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: unknown[] };
    journal.entries = journal.entries.slice(0, applied);
    writeFileSync(journalPath, JSON.stringify(journal));
    const old = drizzle(pg);
    await migrate(old, { migrationsFolder: dir });
    await migrate(old, { migrationsFolder: MIGRATIONS_DIR });
    const { rows } = await pg.query<{ n: number }>(
      'select count(*)::int as n from drizzle.__drizzle_migrations',
    );
    expect(rows[0]!.n).toBe(readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR }).length);
  } finally {
    await pg.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('refuses to drop legacy settings rows the default tenant cannot own, and says why', async () => {
  const pg = new PGlite();
  try {
    await expect(
      upgradeFromPhase3(
        pg,
        `insert into settings(id,data) values ('default','{}'), ('staging','{}')`,
      ),
    ).rejects.toThrow(/settings rows other than 'default'.*staging/);
  } finally {
    await pg.close();
  }
});

it('requeues runs parked on an approval that was decided before the resume landed', async () => {
  const pg = new PGlite();
  try {
    const before = Date.now();
    await upgradeFromPhase3(
      pg,
      `insert into runs(task,status,attempt,queued_at) values
        ('decided','waiting',1,now()-interval '1 day'),
        ('pending','waiting',1,now()-interval '1 day');
      insert into approvals(run_id,attempt,call_id,tool,status,decided_at)
        select id,1,'c','edit',case task when 'decided' then 'allowed' else 'pending' end,
          case task when 'decided' then now() end
        from runs;`,
    );
    const { rows } = await pg.query<{ task: string; status: string; queued_at: Date }>(
      'select task,status,queued_at from runs order by task',
    );
    expect(rows.map((r) => [r.task, r.status])).toEqual([
      ['decided', 'queued'],
      ['pending', 'waiting'],
    ]);
    expect(rows[0]!.queued_at.getTime()).toBeGreaterThanOrEqual(before - 1000);
  } finally {
    await pg.close();
  }
});

it('creates scheduler state and rejects invalid weights, caps and duplicate installation owners', async () => {
  const tenant = await createTenant(db, { name: 'team', weight: 2, maxRunning: 1, maxQueued: 4 });
  expect(await db.query.tenantSched.findMany()).toContainEqual({
    tenantId: tenant.id,
    vtime: 0,
    serviceSeconds: 0,
    eligible: false,
    entries: 0,
  });
  for (const field of ['weight', 'maxRunning', 'maxQueued']) {
    await expect(createTenant(db, { name: 'bad', [field]: 0 })).rejects.toMatchObject({
      cause: { code: '23514' },
    });
  }
  await bindInstallation(db, tenant.id, 123);
  await expect(bindInstallation(db, DEFAULT_TENANT_ID, 123)).rejects.toMatchObject({
    cause: { code: '23505' },
  });
  expect(await installationIds(db, tenant.id)).toEqual([123]);
  expect(await installationIds(db, DEFAULT_TENANT_ID)).toEqual([]);
});

it('scopes new turns, commits, publish state and settings even without the API', async () => {
  const tenant = await createTenant(db, { name: 'other' });
  const { session, run } = await createSession(db, { message: 'hi' }, tenant.id);
  expect(run.tenantId).toBe(tenant.id);
  const claim = await claimRun(db, run.id, 'worker');
  await completeRun(db, run.id, claim!.attempt, { status: 'succeeded' });
  expect(await addTurn(db, session.id, 'foreign', 'auto', undefined, DEFAULT_TENANT_ID)).toEqual({
    ok: false,
    reason: 'not_found',
  });
  expect(
    await createCommit(
      db,
      { sessionId: session.id, turn: 1, message: 'foreign' },
      DEFAULT_TENANT_ID,
    ),
  ).toBeUndefined();
  await setPublishState(db, session.id, 'queued', DEFAULT_TENANT_ID);
  expect(await getSession(db, session.id, tenant.id)).toMatchObject({
    commits: [],
    publishState: null,
  });
  expect(await addTurn(db, session.id, 'reply', 'auto', undefined, tenant.id)).toMatchObject({
    ok: true,
    run: { tenantId: tenant.id, turn: 2 },
  });
  await saveSettings(db, tenant.id, { model: 'private' });
  expect(await getSettings(db, DEFAULT_TENANT_ID)).toEqual({});
  expect(await getSettings(db, tenant.id)).toEqual({ model: 'private' });
});

it('checks tenant ownership on event reads and cancellation without an API lookup', async () => {
  const tenant = await createTenant(db, { name: 'reader' });
  const { run } = await createSession(db, { message: 'private' }, DEFAULT_TENANT_ID);
  await appendRunEvents(db, run.id, 1, [{ seq: 0, step: 1, type: 'tool', data: {} }]);
  expect(await listRunEvents(db, run.id, { attempt: 1 }, tenant.id)).toEqual([]);
  expect(await listRunEvents(db, run.id, { attempt: 1 }, DEFAULT_TENANT_ID)).toHaveLength(1);
  expect(await cancelRun(db, run.id, tenant.id)).toBe(false);
  expect(await cancelRun(db, run.id, DEFAULT_TENANT_ID)).toBe(true);
});

it('stores hashes only and never steals or revives a boot credential', async () => {
  const key = 'pk_' + 'a'.repeat(43);
  await ensureDefaultKey(db, key);
  await ensureDefaultKey(db, key);
  const rows = await db.query.apiKeys.findMany();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.keyHash).toMatch(/^[0-9a-f]{64}$/);
  expect(await tenantForKey(db, key)).toMatchObject({
    id: DEFAULT_TENANT_ID,
    weight: 1,
    maxRunning: null,
    maxQueued: null,
  });
  await db.execute(sql`update api_keys set revoked_at=now()`);
  expect(await tenantForKey(db, key)).toBeUndefined();
  await expect(ensureDefaultKey(db, key)).rejects.toThrow(/revoked/);
  const tenant = await createTenant(db, { name: 'keys' });
  const foreign = await createApiKey(db, tenant.id, 'ci');
  expect(foreign).toMatch(/^pk_[A-Za-z0-9_-]{43}$/);
  await expect(ensureDefaultKey(db, foreign)).rejects.toThrow(/another tenant/);
  expect((await tenantForKey(db, foreign))?.id).toBe(tenant.id);
});
