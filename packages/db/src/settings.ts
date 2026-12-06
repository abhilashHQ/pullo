import { eq } from 'drizzle-orm';
import { settings } from './schema.ts';
import type { Db, Settings } from './types.ts';

const ID = 'default';

export async function getSettings(db: Db): Promise<Settings> {
  const [row] = await db.select().from(settings).where(eq(settings.id, ID));
  return row?.data ?? {};
}

export async function saveSettings(db: Db, data: Settings): Promise<Settings> {
  const [row] = await db
    .insert(settings)
    .values({ id: ID, data })
    .onConflictDoUpdate({ target: settings.id, set: { data, updatedAt: new Date() } })
    .returning();
  return row!.data;
}
