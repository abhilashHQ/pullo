import {
  getSessionGlobal,
  installationIds,
  recordCommitSha,
  recordPublishError,
  recordPush,
  type Db,
} from '@pullo/db';
import { parseRepo } from '@pullo/github';
import { branchName, publishCommits, PublishError, type PublishResult } from './publish.ts';

export type Publisher = {
  token(ref: { owner: string; repo: string }, allowed: readonly number[]): Promise<string>;
  identity(): Promise<{ name: string; email: string }>;
};

export type PublishDeps = { db: Db; github?: Publisher; allowFileRepos?: boolean };

const LOCAL_AUTHOR = { name: 'pullo', email: 'pullo@localhost' };

export async function publishSession(
  deps: PublishDeps,
  sessionId: string,
  opts: { branch?: string } = {},
): Promise<PublishResult> {
  const session = await getSessionGlobal(deps.db, sessionId);
  if (!session) throw new PublishError(`session ${sessionId} not found`);

  const repoUrl = session.repoUrl;
  if (!repoUrl) throw new PublishError('this chat has no repository to publish to');

  try {
    const ref = parseRepo(repoUrl);
    const local = !ref && deps.allowFileRepos && repoUrl.startsWith('file:');
    if (!ref && !local) throw new PublishError('only GitHub repositories can be published');
    if (ref && !deps.github) throw new PublishError('the GitHub App is not configured');

    const allowed = ref ? await installationIds(deps.db, session.tenantId) : [];
    if (ref && !allowed.length)
      throw new PublishError('No GitHub installation is bound to this tenant.');
    const unpushed = session.commits.filter((c) => !c.sha);
    if (unpushed.length === 0) return null;
    const diffOf = (turn: number) => session.turns.find((t) => t.turn === turn)?.diff ?? '';
    const lastPushed = session.commits.filter((c) => c.sha).at(-1);
    const branch = session.branch ?? opts.branch ?? branchName(session.title, session.id);

    const result = await publishCommits({
      repoUrl,
      baseRef: session.baseRef,
      branch,
      pushedDiff: lastPushed
        ? diffOf(lastPushed.turn)
        : session.pushedTurn
          ? diffOf(session.pushedTurn)
          : null,
      commits: unpushed.map((c) => ({ id: c.id, diff: diffOf(c.turn), message: c.message })),
      token: ref ? await deps.github!.token(ref, allowed) : null,
      author: ref ? await deps.github!.identity() : LOCAL_AUTHOR,
    });
    if (result) {
      for (const { id, sha } of result.commits) await recordCommitSha(deps.db, id, sha);
      await recordPush(deps.db, sessionId, {
        branch,
        pushedTurn: unpushed.at(-1)!.turn,
        pushedSha: result.sha,
      });
    }
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await recordPublishError(deps.db, sessionId, message);
    throw err;
  }
}
