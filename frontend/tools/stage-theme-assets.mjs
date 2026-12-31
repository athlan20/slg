import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { collectThemeAssets, writeThemeAssets } from './theme-assets.mjs';

const output = resolve(process.argv[2] || 'dist-theme-assets');
const { files, remoteAssets } = collectThemeAssets();
await writeThemeAssets(output, files);
await writeFile(resolve(output, 'remote-assets.json'), JSON.stringify(remoteAssets, null, 2) + '\n');
console.log(`已准备 ${Object.keys(files).length} 项 CDN 皮肤素材：${output}`);
