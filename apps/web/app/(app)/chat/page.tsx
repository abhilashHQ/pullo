import { NewChatForm, type RepoList } from '@/components/new-chat-form';
import { AnimatedChick } from '@/components/pixel/animated-chick';
import { Scene } from '@/components/pixel/scene';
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
    <div className="relative isolate flex-1 overflow-y-auto">
      <Scene
        light="meadow-day"
        dark="meadow-night"
        position="bottom"
        className="absolute inset-x-0 bottom-0 -z-10 h-[38vh] min-h-56"
      />
      <div className="relative mx-auto grid min-h-full max-w-2xl grid-cols-1 content-center gap-9 px-6 py-16 pb-[30vh]">
        <div className="landing-rise grid grid-cols-1 justify-items-center gap-3 text-center">
          <AnimatedChick pose="idle" size={72} />
          <h1 className="text-[40px] leading-[1.05] font-medium tracking-[-0.05em] text-balance sm:text-5xl">
            what should we work on?
          </h1>
          <p className="max-w-md text-[15px] leading-7 text-muted">
            pick a repo to work on code, or just chat.
          </p>
        </div>
        <NewChatForm repos={repoList()} settings={settings()} />
      </div>
    </div>
  );
}
