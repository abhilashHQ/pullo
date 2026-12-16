const base =
  'inline-flex shrink-0 items-center justify-center gap-1.5 font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-line-strong disabled:pointer-events-none disabled:opacity-45 [&_svg]:shrink-0';

const variants = {
  primary: 'bg-fg text-bg hover:bg-fg/85',
  outline: 'border border-line bg-bg text-fg hover:bg-hover',
  ghost: 'text-muted hover:bg-hover hover:text-fg',
} as const;

const sizes = {
  sm: 'h-7 rounded-lg px-2.5 text-xs',
  md: 'h-8 rounded-lg px-3 text-[13px]',
  lg: 'h-9 rounded-lg px-4 text-sm',
} as const;

export function button(
  variant: keyof typeof variants = 'primary',
  size: keyof typeof sizes = 'md',
): string {
  return `${base} ${variants[variant]} ${sizes[size]}`;
}

/** A square icon button for headers and rails. */
export const tool =
  'grid size-7 shrink-0 place-items-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg disabled:opacity-30';

/** A floating menu: pickers, popovers. */
export const menu = 'rounded-2xl border border-line bg-surface p-1.5 shadow-card';

export const field =
  'w-full rounded-lg border border-line bg-bg px-3 py-2 text-sm outline-none transition placeholder:text-faint focus:border-line-strong focus:ring-2 focus:ring-line/60';

/** The prompt box: a thin ringed shell around a raised inner field. */
export const prompt = {
  shell:
    'flex w-full min-w-0 flex-col rounded-[21px] bg-surface p-[3px] text-left shadow-input ring-1 ring-line transition-shadow focus-within:ring-line-strong dark:bg-surface-2/65',
  inner: 'min-w-0 rounded-[18px] bg-bg px-3 py-3 shadow-sm dark:bg-surface',
  textarea:
    'block max-h-60 min-h-[54px] w-full resize-none bg-transparent px-2 pt-1 pb-2 text-[15px] leading-6 outline-none placeholder:text-faint disabled:opacity-60',
  send: 'grid size-8 shrink-0 place-items-center rounded-full bg-fg text-bg transition-colors hover:bg-fg/85 disabled:pointer-events-none disabled:opacity-30',
};
