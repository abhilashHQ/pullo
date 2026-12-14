import {
  addTurn,
  latestWork,
  cancelRun,
  createRun,
  createSession,
  decideAndResumeForTenant,
  getApproval,
  getRunForTenant,
  installationIds,
  tenantForKey,
  commitRefusal,
  createCommit,
  getSession,
  getSettings,
  pullRequestRefusal,
  saveSettings,
  setPublishState,
  listRunEvents,
  listRunsForTenant,
  listSessions,
} from '@pullo/db';
import { carrier, meters } from '@pullo/telemetry';
import express, { type ErrorRequestHandler, type Express } from 'express';
import { ZodError } from 'zod';
import {
  commitBody,
  createRunBody,
  decisionBody,
  createSessionBody,
  definedOnly,
  listEventsQuery,
  listRunsQuery,
  listSessionsQuery,
  repoParams,
  runIdParam,
  settingsBody,
  sendMessageBody,
  streamQuery,
} from './schemas.ts';
import { traceRequests } from './tracing.ts';
import { draftCommitMessage } from './commit-message.ts';
import { parseCursor, streamRun } from './stream.ts';
import type { AppDeps } from './types.ts';
import { GitHubError, NotInstalledError } from '@pullo/github';

const APPROVAL_MODES = new Set(['confirm', 'edits']);
const codexRefusal = {
  error: 'mode_unsupported',
  message: "the Codex engine can't stop for approvals; use plan or auto",
};

const configFrom = ({ provider, model }: { provider?: string; model?: string }) => ({
  ...(provider === 'codex' ? { engine: 'codex' } : provider ? { provider } : {}),
  ...(model ? { model } : {}),
});

const errorHandler: ErrorRequestHandler = (err: unknown, _req, res, _next) => {
  if (err instanceof ZodError) {
    res.status(400).json({
      error: 'invalid_request',
      issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
    return;
  }
  const type = (err as { type?: string }).type;
  if (type === 'entity.parse.failed') {
    res.status(400).json({ error: 'invalid_json' });
    return;
  }
  if (type === 'entity.too.large') {
    res.status(413).json({ error: 'body_too_large' });
    return;
  }
  console.error(err);
  res.status(500).json({ error: 'internal' });
};

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(traceRequests);

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/readyz', async (_req, res) => {
    const checks = await deps.ready();
    res.status(Object.values(checks).every(Boolean) ? 200 : 503).json(checks);
  });

  app.use(async (req, res, next) => {
    const key = /^Bearer +([^\s]+)$/i.exec(req.get('authorization') ?? '')?.[1];
    const tenant = key && (await tenantForKey(deps.db, key));
    if (!tenant) {
      res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'unauthorized' });
      return;
    }
    req.tenant = tenant;
    next();
  });
  app.use(express.json({ limit: '100kb' }));

  app.post('/runs', async (req, res) => {
    const body = createRunBody.parse(req.body);
    const run = await createRun(
      deps.db,
      { ...definedOnly(body), traceContext: carrier() },
      req.tenant.id,
    );
    try {
      await deps.enqueue(run.id);
    } catch (err) {
      console.error(`enqueue failed for run ${run.id}`, err);
      res.status(503).json({ error: 'queue_unavailable', run });
      return;
    }
    res.status(201).location(`/runs/${run.id}`).json({ run });
  });

  app.get('/runs', async (req, res) => {
    const query = definedOnly(listRunsQuery.parse(req.query));
    res.json({ runs: await listRunsForTenant(deps.db, query, req.tenant.id) });
  });

  app.get('/runs/:id', async (req, res) => {
    const { id } = runIdParam.parse(req.params);
    const run = await getRunForTenant(deps.db, id, req.tenant.id);
    if (!run) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json({ run });
  });

  app.get('/runs/:id/events', async (req, res) => {
    const { id } = runIdParam.parse(req.params);
    const query = definedOnly(listEventsQuery.parse(req.query));
    const run = await getRunForTenant(deps.db, id, req.tenant.id);
    if (!run) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const attempt = query.attempt ?? run.attempt;
    const events = await listRunEvents(deps.db, id, { ...query, attempt }, req.tenant.id);
    res.json({ attempt, status: run.status, events });
  });

  app.get('/runs/:id/stream', async (req, res) => {
    const { id } = runIdParam.parse(req.params);
    const query = definedOnly(streamQuery.parse(req.query));
    if (!(await getRunForTenant(deps.db, id, req.tenant.id))) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 2000\n\n');

    const abort = new AbortController();
    const reader = deps.live();
    res.on('close', () => {
      abort.abort();
      reader.close();
    });
    try {
      await streamRun({
        db: deps.db,
        tenantId: req.tenant.id,
        reader,
        runId: id,
        cursor: parseCursor(req.get('last-event-id'), query),
        send: (event, data, eventId) => {
          res.write(
            `event: ${event}\n${eventId ? `id: ${eventId}\n` : ''}data: ${JSON.stringify(data)}\n\n`,
          );
        },
        ping: () => res.write(': ping\n\n'),
        signal: abort.signal,
        ...(deps.liveBlockMs ? { blockMs: deps.liveBlockMs } : {}),
      });
    } catch (err) {
      if (!abort.signal.aborted) console.error(`stream for run ${id} failed`, err);
    } finally {
      reader.close();
      res.end();
    }
  });

  app.post('/runs/:id/cancel', async (req, res) => {
    const { id } = runIdParam.parse(req.params);
    const run = await getRunForTenant(deps.db, id, req.tenant.id);
    if (!run) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (!(await cancelRun(deps.db, id, req.tenant.id))) {
      res.status(409).json({ error: 'already_finished', status: run.status });
      return;
    }
    res.json({ run: await getRunForTenant(deps.db, id, req.tenant.id) });
  });

  const enqueueOr503 = async (runId: string): Promise<boolean> => {
    try {
      await deps.enqueue(runId);
      return true;
    } catch (err) {
      console.error(`enqueue failed for run ${runId}`, err);
      return false;
    }
  };

  app.post('/sessions', async (req, res) => {
    const body = createSessionBody.parse(req.body);
    const config =
      Object.keys(body.config).length > 0
        ? body.config
        : configFrom(await getSettings(deps.db, req.tenant.id));
    const codex = 'engine' in config && config.engine === 'codex';
    const mode = body.mode ?? (codex ? 'auto' : undefined);
    if (codex && mode && APPROVAL_MODES.has(mode)) {
      res.status(400).json(codexRefusal);
      return;
    }
    const { session, run } = await createSession(
      deps.db,
      {
        ...definedOnly({ ...body, config, mode }),
        traceContext: carrier(),
      },
      req.tenant.id,
    );
    if (!(await enqueueOr503(run.id))) {
      res.status(503).json({ error: 'queue_unavailable', session, run });
      return;
    }
    res.status(201).location(`/sessions/${session.id}`).json({ session, run });
  });

  app.get('/settings', async (req, res) => {
    res.json({ settings: await getSettings(deps.db, req.tenant.id) });
  });

  app.put('/settings', async (req, res) => {
    const body = definedOnly(settingsBody.parse(req.body));
    res.json({ settings: await saveSettings(deps.db, req.tenant.id, body) });
  });

  const github = (res: express.Response) => {
    if (deps.github) return deps.github;
    res.status(501).json({
      error: 'github_not_configured',
      message: 'set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_PATH for the api',
    });
    return null;
  };

  const githubFailed = (res: express.Response, err: unknown) => {
    if (err instanceof NotInstalledError) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (!(err instanceof GitHubError)) throw err;
    res.status(502).json({ error: 'github_failed', message: err.message });
  };

  app.get('/github/repos', async (req, res) => {
    const gh = github(res);
    if (!gh) return;
    try {
      const [repos, installUrl] = await Promise.all([
        gh.listRepos(await installationIds(deps.db, req.tenant.id)),
        gh.installUrl(),
      ]);
      res.json({ repos, installUrl });
    } catch (err) {
      githubFailed(res, err);
    }
  });

  app.get('/github/repos/:owner/:repo/branches', async (req, res) => {
    const { owner, repo } = repoParams.parse(req.params);
    const gh = github(res);
    if (!gh) return;
    try {
      res.json({
        branches: await gh.listBranches(
          { owner, repo },
          await installationIds(deps.db, req.tenant.id),
        ),
      });
    } catch (err) {
      githubFailed(res, err);
    }
  });

  app.get('/sessions', async (req, res) => {
    const { limit } = listSessionsQuery.parse(req.query);
    res.json({ sessions: await listSessions(deps.db, limit, req.tenant.id) });
  });

  app.get('/sessions/:id', async (req, res) => {
    const { id } = runIdParam.parse(req.params);
    const session = await getSession(deps.db, id, req.tenant.id);
    if (!session) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json({ session });
  });

  app.post('/sessions/:id/commits/draft', async (req, res) => {
    const { id } = runIdParam.parse(req.params);
    const session = await getSession(deps.db, id, req.tenant.id);
    if (!session) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const why = commitRefusal(session);
    if (why) {
      res.status(409).json({ error: 'nothing_to_commit', message: why });
      return;
    }
    const llm = deps.createLLM ? deps.createLLM(session.config) : null;
    res.json({ message: await draftCommitMessage(session, llm) });
  });

  app.post('/sessions/:id/commits', async (req, res) => {
    const { id } = runIdParam.parse(req.params);
    const { message } = commitBody.parse(req.body);
    const session = await getSession(deps.db, id, req.tenant.id);
    if (!session) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const why = commitRefusal(session);
    if (why) {
      res.status(409).json({ error: 'nothing_to_commit', message: why });
      return;
    }
    const turn = latestWork(session.turns)!.turn!;
    const commit = await createCommit(deps.db, { sessionId: id, turn, message }, req.tenant.id);
    if (!commit) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (session.prNumber) {
      await deps.enqueuePublish({ sessionId: id, turn, openPullRequest: false }).catch(() => {});
      await setPublishState(deps.db, id, 'queued', req.tenant.id);
    }
    res.status(201).json({ commit });
  });

  app.post('/sessions/:id/publish', async (req, res) => {
    const { id } = runIdParam.parse(req.params);
    const session = await getSession(deps.db, id, req.tenant.id);
    if (!session) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const refusal = pullRequestRefusal(session);
    if (refusal) {
      res.status(409).json(refusal);
      return;
    }
    const turn = latestWork(session.turns)!.turn!;
    try {
      await deps.enqueuePublish({ sessionId: id, turn, openPullRequest: true });
    } catch {
      res.status(503).json({ error: 'queue_unavailable' });
      return;
    }
    await setPublishState(deps.db, id, 'queued', req.tenant.id);
    res.status(202).json({ session: { ...session, publishState: 'queued' } });
  });

  app.post('/approvals/:id', async (req, res) => {
    const { id } = runIdParam.parse(req.params);
    const { decision } = decisionBody.parse(req.body);
    const result = await decideAndResumeForTenant(
      deps.db,
      id,
      decision === 'deny' ? 'denied' : 'allowed',
      decision === 'allow_turn',
      req.tenant.id,
    );
    if (result) {
      const { approval, run } = result;
      meters().approvalWait.record(
        ((approval.decidedAt ?? new Date()).getTime() - approval.createdAt.getTime()) / 1000,
        { decision: approval.status },
      );
      // If the queue is down, the reconciler finds the resumed run in Postgres.
      if (run) await deps.enqueue(run.id, run.attempt).catch(() => {});
      res.json({ approval });
      return;
    }
    const existing = await getApproval(deps.db, id, req.tenant.id);
    res
      .status(existing ? 409 : 404)
      .json(
        existing ? { error: 'already_decided', status: existing.status } : { error: 'not_found' },
      );
  });

  app.post('/sessions/:id/messages', async (req, res) => {
    const { id } = runIdParam.parse(req.params);
    const { message, mode: asked } = sendMessageBody.parse(req.body);
    const session = await getSession(deps.db, id, req.tenant.id);
    if (!session) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const codex = session.config.engine === 'codex';
    const mode = asked ?? (codex ? 'auto' : undefined);
    if (codex && mode && APPROVAL_MODES.has(mode)) {
      res.status(400).json(codexRefusal);
      return;
    }
    const result = await addTurn(deps.db, id, message, mode, carrier(), req.tenant.id);
    if (!result.ok) {
      res
        .status(result.reason === 'busy' ? 409 : 404)
        .json(
          result.reason === 'busy'
            ? { error: 'busy', message: 'the agent is still working on the previous message' }
            : { error: 'not_found' },
        );
      return;
    }
    if (!(await enqueueOr503(result.run.id))) {
      res.status(503).json({ error: 'queue_unavailable', run: result.run });
      return;
    }
    res.status(201).json({ run: result.run });
  });

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  app.use(errorHandler);

  return app;
}
