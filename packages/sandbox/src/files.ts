import { execFile } from 'node:child_process';
import { closeSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { pack, type Headers, type Pack } from 'tar-fs';
import type { ExecOptions, ExecResult, PutFilesOptions, ReadFileOptions } from './types.ts';

type Exec = (command: string | string[], opts?: ExecOptions) => Promise<ExecResult>;

export const DEFAULT_COPY_TIMEOUT_MS = 300_000;
export const DEFAULT_READ_MAX_BYTES = 1024 * 1024;

const reason = (res: ExecResult) => res.stderr.trim() || `exit code ${res.exitCode}`;

const run = promisify(execFile);

async function gitModes(dir: string): Promise<Map<string, number>> {
  const modes = new Map<string, number>();
  try {
    const { stdout } = await run('git', ['ls-files', '-s', '-z'], {
      cwd: dir,
      maxBuffer: 256 * 1024 * 1024,
    });
    for (const entry of stdout.split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab > 0) modes.set(entry.slice(tab + 1), entry.startsWith('100755') ? 0o755 : 0o644);
    }
  } catch {
    // not a git checkout
  }
  return modes;
}

function startsWithShebang(file: string): boolean {
  const fd = openSync(file, 'r');
  try {
    const head = Buffer.alloc(2);
    return readSync(fd, head, 0, 2, 0) === 2 && head.toString('latin1') === '#!';
  } finally {
    closeSync(fd);
  }
}

// Windows file modes carry no executable bit, so they come from git, or from a shebang outside it.
async function windowsModes(dir: string): Promise<(header: Headers) => Headers> {
  const tracked = await gitModes(dir);
  return (header) => {
    if (header.type === 'directory') header.mode = 0o755;
    else if (header.type === 'file') {
      header.mode =
        tracked.get(header.name) ?? (startsWithShebang(join(dir, header.name)) ? 0o755 : 0o644);
    }
    return header;
  };
}

export async function packDir(dir: string, ignore?: (path: string) => boolean): Promise<Pack> {
  const map = process.platform === 'win32' ? await windowsModes(dir) : undefined;
  return pack(dir, { ...(ignore ? { ignore } : {}), ...(map ? { map } : {}) });
}

export async function putFiles(
  exec: Exec,
  localDir: string,
  dest = '/workspace',
  opts: PutFilesOptions = {},
): Promise<void> {
  const archive = Readable.from(await packDir(localDir, opts.ignore));
  const res = await exec(
    ['sh', '-c', 'mkdir -p -- "$1" && exec tar -x -f - --no-same-owner -C "$1"', 'sh', dest],
    { stdin: archive, timeoutMs: opts.timeoutMs ?? DEFAULT_COPY_TIMEOUT_MS },
  );
  if (res.exitCode !== 0) {
    throw new Error(`copying ${localDir} into ${dest} failed: ${reason(res)}`);
  }
}

export async function readFile(
  exec: Exec,
  path: string,
  opts: ReadFileOptions = {},
): Promise<string> {
  const maxBytes = opts.maxBytes ?? DEFAULT_READ_MAX_BYTES;
  const res = await exec(['cat', '--', path], { maxOutputBytes: maxBytes });
  if (res.exitCode !== 0) throw new Error(`reading ${path} failed: ${reason(res)}`);
  if (res.truncated) throw new Error(`${path} is larger than ${maxBytes} bytes`);
  return res.stdout;
}
