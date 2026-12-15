import { Mascot } from '@/components/mascot';
import { NewChatForm, type RepoList } from '@/components/new-chat-form';
import { getSettings, listRepos } from '@/lib/api';
import type { Settings } from '@/lib/types';

const settings = (): Promise<Settings> =>
  getSettings().then((res) => (res.ok ? res.data.settings : {}));

const repoList = (): Promise<RepoList> =>
  listRepos().then((res) =>
    res.ok ? res.data : { error: res.body.message ?? `can't list repos (${res.status})` },
  );

export default function NewChat() {
  return (
    <div className="flex-1 overflow-y-auto px-4 md:px-8">
      <div className="mx-auto grid min-h-full max-w-3xl grid-cols-1 content-center gap-8 py-12 pb-[18vh]">
        <div className="message-in grid grid-cols-1 justify-items-center gap-1 text-center">
          <Mascot pose="idle" size={148} eager />
          <h1 className="text-[28px] font-normal tracking-tight text-balance">
            what should we work on?
          </h1>
          <p className="text-sm text-muted">pick a repo to work on code, or just chat.</p>
        </div>
        <NewChatForm repos={repoList()} settings={settings()} />
      </div>
    </div>
  );
}
