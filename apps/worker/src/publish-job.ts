import {
  getSession,
  getSessionGlobal,
  installationIds,
  recordPublishError,
  recordPullRequest,
  setPublishState,
  type Db,
} from '@pullo/db';
import { parseRepo, type NewPullRequest, type PullRequest, type RepoRef } from '@pullo/github';
import type { LLMProvider, LLMScope } from '@pullo/llm';
import type { PublishJobData } from '@pullo/queue';
import { branchName } from './publish.ts';
import { publishSession, type Publisher } from './publish-session.ts';
import { describePullRequest } from './pull-request.ts';
import type { RunConfig } from './types.ts';

export type GitHub = Publisher & {
  defaultBranch(ref: RepoRef, allowed: readonly number[]): Promise<string>;
  findPullRequest(
    ref: RepoRef,
    branch: string,
    allowed: readonly number[],
  ): Promise<PullRequest | null>;
  openPullRequest(
    ref: RepoRef,
    pr: NewPullRequest,
    allowed: readonly number[],
  ): Promise<PullRequest>;
};

export type PublishJobDeps = {
  db: Db;
  github?: GitHub;
  createLLM?: (config: RunConfig, scope: LLMScope) => LLMProvider;
  allowFileRepos?: boolean;
  log?: (line: string) => void;
  publish?: typeof publishSession;
};

export async function handlePublish(deps: PublishJobDeps, job: PublishJobData): Promise<void> {
  const { db } = deps;
  const { sessionId } = job;
  const log = (line: string) => deps.log?.(`publish ${sessionId.slice(0, 8)} ${line}`);
  const before = await getSessionGlobal(db, sessionId);
  if (!before) return;
  await setPublishState(db, sessionId, 'pushing', before.tenantId);
  try {
    const ref = before.repoUrl ? parseRepo(before.repoUrl) : null;
    const opening = job.openPullRequest && !before.prNumber && ref && deps.github;
    const text = opening
      ? await describePullRequest(
          before,
          deps.createLLM ? deps.createLLM(before.config, { tenantId: before.tenantId }) : null,
        )
      : null;

    const pushed = await (deps.publish ?? publishSession)(
      deps,
      sessionId,
      text && !before.branch ? { branch: branchName(text.title, sessionId) } : {},
    );
    log(
      pushed
        ? `pushed ${pushed.commits.length} commit(s), head ${pushed.sha.slice(0, 7)}`
        : 'nothing new',
    );
    const session = (await getSession(db, sessionId, before.tenantId))!;

    if (opening && text && session.branch) {
      const github = deps.github!;
      const allowed = await installationIds(db, session.tenantId);
      const existing = await github.findPullRequest(ref, session.branch, allowed);
      const pr =
        existing ??
        (await github.openPullRequest(
          ref,
          {
            head: session.branch,
            base: session.baseRef ?? (await github.defaultBranch(ref, allowed)),
            ...text,
          },
          allowed,
        ));
      await recordPullRequest(db, sessionId, { prNumber: pr.number, prUrl: pr.url });
      log(`${existing ? 'found' : 'opened'} pull request #${pr.number}`);
    }
    await setPublishState(db, sessionId, 'pushed', before.tenantId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await recordPublishError(db, sessionId, message);
    log(`failed: ${message}`);
  }
}
