const Bar = ({ className }: { className: string }) => (
  <div className={`skeleton rounded-md ${className}`} />
);

export function ChatSkeleton() {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" aria-busy aria-label="Loading chat">
      <header className="flex h-12 items-center gap-2.5 px-3 sm:px-4">
        <Bar className="size-7 rounded-lg" />
        <Bar className="h-4 w-48 max-w-[50%]" />
        <span className="flex-1" />
        <Bar className="h-8 w-8 rounded-lg sm:w-24" />
        <Bar className="h-8 w-8 rounded-lg sm:w-28" />
      </header>
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col px-4 md:px-8">
        <div className="grid flex-1 content-start gap-10 pt-8">
          <div className="ml-auto w-[min(26rem,80%)]">
            <Bar className="h-11 rounded-2xl" />
          </div>
          <div className="flex">
            <div className="grid flex-1 gap-2.5">
              <Bar className="h-4 w-40" />
              <Bar className="h-3.5 w-full" />
              <Bar className="h-3.5 w-11/12" />
              <Bar className="h-3.5 w-3/5" />
            </div>
          </div>
        </div>
        <div className="pt-8 pb-5">
          <Bar className="h-[108px] rounded-[21px]" />
        </div>
      </div>
    </div>
  );
}

export function RunSkeleton() {
  return (
    <div className="grid grid-cols-1 gap-8" aria-busy aria-label="Loading run">
      <div className="grid gap-2.5">
        <Bar className="h-5 w-24 rounded-full" />
        <Bar className="h-6 w-3/4" />
        <Bar className="h-4 w-1/2" />
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <Bar key={i} className="h-[68px] rounded-lg" />
        ))}
      </div>
      <div className="grid gap-3">
        <Bar className="h-4 w-20" />
        {[0, 1, 2, 3].map((i) => (
          <Bar key={i} className="h-10 rounded-md" />
        ))}
      </div>
    </div>
  );
}
