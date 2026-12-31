import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { collectThemeAssets } from './theme-assets.mjs';

const output = resolve(process.argv[2] || 'dist-theme-assets');
const { files, remoteAssets } = collectThemeAssets();
for (const [path, bytes] of Object.entries(files)) {
  const target = resolve(output, '.' + path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
}
await writeFile(resolve(output, 'remote-assets.json'), JSON.stringify(remoteAssets, null, 2) + '\n');
console.log(`已准备 ${Object.keys(files).length} 项 CDN 皮肤素材：${output}`);
