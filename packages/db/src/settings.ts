import { eq } from 'drizzle-orm';
import { settings } from './schema.ts';
import type { Db, Settings } from './types.ts';

export async function getSettings(db: Db, tenantId: string): Promise<Settings> {
  const [row] = await db.select().from(settings).where(eq(settings.tenantId, tenantId));
  return row?.data ?? {};
}

export async function saveSettings(db: Db, tenantId: string, data: Settings): Promise<Settings> {
  const [row] = await db
    .insert(settings)
    .values({ tenantId, data })
    .onConflictDoUpdate({ target: settings.tenantId, set: { data, updatedAt: new Date() } })
    .returning();
  return row!.data;
}
