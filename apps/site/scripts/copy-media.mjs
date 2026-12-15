import { copyFile, mkdir } from 'node:fs/promises';

const out = new URL('../public/media/', import.meta.url);
await mkdir(out, { recursive: true });
for (const name of ['pullo-demo.gif', 'codex-run.gif']) {
  await copyFile(new URL(`../../../docs/media/${name}`, import.meta.url), new URL(name, out));
}
