import { parseArgs } from 'node:util';
import {
  bindInstallation,
  createApiKey,
  createDb,
  createTenant,
  listTenants,
  tenantByName,
} from '@vouch/db';
import { z } from 'zod';

const usage =
  'tenant.ts create <name> [--weight n] [--max-running n] [--max-queued n] | key <tenant-name> [--name label] | bind <tenant-name> <installation-id> | list';
const positiveInt = z.coerce.number().int().positive();
const name = z.string().trim().min(1);

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options:
      command === 'create'
        ? {
            weight: { type: 'string' },
            'max-running': { type: 'string' },
            'max-queued': { type: 'string' },
          }
        : command === 'key'
          ? { name: { type: 'string' } }
          : {},
  });
  const { db, pool } = createDb();
  try {
    if (command === 'list' && !positionals.length) {
      console.table(await listTenants(db));
      return;
    }
    if (positionals.length !== (command === 'bind' ? 2 : 1)) throw new Error(usage);
    const tenantName = name.parse(positionals[0]);
    if (command === 'create') {
      const tenant = await createTenant(db, {
        name: tenantName,
        ...(values.weight !== undefined
          ? { weight: z.coerce.number().positive().parse(values.weight) }
          : {}),
        ...(values['max-running'] !== undefined
          ? { maxRunning: positiveInt.parse(values['max-running']) }
          : {}),
        ...(values['max-queued'] !== undefined
          ? { maxQueued: positiveInt.parse(values['max-queued']) }
          : {}),
      });
      console.log(tenant.id);
      return;
    }
    if (command !== 'key' && command !== 'bind') throw new Error(usage);
    const tenant = await tenantByName(db, tenantName);
    if (!tenant) throw new Error('Unknown tenant');
    if (command === 'key') {
      console.log(await createApiKey(db, tenant.id, name.optional().parse(values.name)));
    } else {
      await bindInstallation(db, tenant.id, positiveInt.parse(positionals[1]));
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
