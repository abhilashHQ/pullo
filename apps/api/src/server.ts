import { readFileSync } from 'node:fs';
import { createDb, ensureDefaultKey } from '@pullo/db';
import { githubApp } from '@pullo/github';
import { createProvider, loadLLMConfig } from '@pullo/llm';
import {
  createPublishQueue,
  createRedis,
  createRunsQueue,
  enqueuePublish,
  enqueueRun,
  readLive,
} from '@pullo/queue';
import { startTelemetry } from '@pullo/telemetry';
import { createApp } from './app.ts';
import { loadEnv } from './env.ts';

const telemetry = startTelemetry('pullo-api');
const env = loadEnv();
const { db, pool } = createDb(env.DATABASE_URL);
if (env.DEFAULT_TENANT_API_KEY) await ensureDefaultKey(db, env.DEFAULT_TENANT_API_KEY);
const redis = createRedis(env.REDIS_URL);
const queue = createRunsQueue(redis);
const publishQueue = createPublishQueue(redis);

const ok = (p: Promise<unknown>) =>
  p.then(
    () => true,
    () => false,
  );

const github =
  env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY_PATH
    ? githubApp({
        appId: env.GITHUB_APP_ID,
        privateKey: readFileSync(env.GITHUB_APP_PRIVATE_KEY_PATH, 'utf8'),
      })
    : undefined;

const app = createApp({
  db,
  ...(github ? { github } : {}),
  enqueue: (runId, attempt) => enqueueRun(queue, runId, attempt),
  enqueuePublish: (job) => enqueuePublish(publishQueue, job),
  createLLM: (config) =>
    createProvider(
      loadLLMConfig({
        ...process.env,
        ...(typeof config.provider === 'string' ? { LLM_PROVIDER: config.provider } : {}),
        ...(typeof config.model === 'string' ? { LLM_MODEL: config.model } : {}),
      }),
    ),
  live: () => {
    const conn = redis.duplicate();
    return {
      read: (runId, after, blockMs) => readLive(conn, runId, after, blockMs),
      close: () => conn.disconnect(),
    };
  },
  ready: async () => ({
    db: await ok(pool.query('select 1')),
    redis: await ok(redis.ping()),
  }),
});

const server = app.listen(env.PORT, () => {
  console.log(`pullo api listening on http://localhost:${env.PORT}`);
});

async function shutdown(signal: string) {
  console.log(`${signal}: shutting down`);
  server.close();
  await queue.close();
  await publishQueue.close();
  await redis.quit();
  await pool.end();
  await telemetry.shutdown().catch(() => {});
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
