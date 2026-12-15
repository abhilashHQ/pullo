import { createHash, randomBytes } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { apiKeys, DEFAULT_TENANT_ID, tenantInstallations, tenants, tenantSched } from './schema.ts';
import type { Db, Tenant } from './types.ts';

export async function createTenant(
  db: Db,
  input: {
    name: string;
    weight?: number;
    maxRunning?: number;
    maxQueued?: number;
    dailyBudgetMicroUsd?: number | null;
  },
): Promise<Tenant> {
  return db.transaction(async (tx) => {
    const [tenant] = await tx.insert(tenants).values(input).returning();
    await tx.insert(tenantSched).values({ tenantId: tenant!.id });
    return tenant!;
  });
}

export function listTenants(db: Db) {
  return db.select().from(tenants).orderBy(tenants.name);
}

export async function tenantByName(db: Db, name: string) {
  const [tenant] = await db.select().from(tenants).where(eq(tenants.name, name));
  return tenant;
}

export async function tenantById(db: Db, id: string): Promise<Tenant | undefined> {
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, id));
  return tenant;
}

const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

export async function createApiKey(db: Db, tenantId: string, name?: string): Promise<string> {
  const key = 'pk_' + randomBytes(32).toString('base64url');
  await db.insert(apiKeys).values({ tenantId, keyHash: hashKey(key), name: name ?? null });
  return key;
}

export async function ensureDefaultKey(db: Db, key: string) {
  // A restart must never reactivate a revoked credential or reassign another tenant's key.
  await db
    .insert(apiKeys)
    .values({ tenantId: DEFAULT_TENANT_ID, keyHash: hashKey(key), name: 'web' })
    .onConflictDoNothing({ target: apiKeys.keyHash });
  if ((await tenantForKey(db, key))?.id !== DEFAULT_TENANT_ID) {
    throw new Error('DEFAULT_TENANT_API_KEY is revoked or belongs to another tenant');
  }
}

export async function tenantForKey(db: Db, key: string): Promise<Tenant | undefined> {
  const [row] = await db
    .select({ tenant: tenants })
    .from(apiKeys)
    .innerJoin(tenants, eq(tenants.id, apiKeys.tenantId))
    .where(and(eq(apiKeys.keyHash, hashKey(key)), isNull(apiKeys.revokedAt)));
  return row?.tenant;
}

export async function bindInstallation(db: Db, tenantId: string, installationId: number) {
  await db.insert(tenantInstallations).values({ tenantId, installationId });
}

export async function installationIds(db: Db, tenantId: string): Promise<number[]> {
  const rows = await db
    .select({ id: tenantInstallations.installationId })
    .from(tenantInstallations)
    .where(eq(tenantInstallations.tenantId, tenantId));
  return rows.map((row) => row.id);
}
