import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../theme-assets/', import.meta.url));
const mime = 'image/webp';
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function collectThemeAssets({ local = false } = {}) {
  const configured = process.env.THEME_ASSET_CDN_ORIGIN?.trim();
  const origin = new URL(configured || 'https://slg.yuntianyou.cc');
  if (origin.protocol !== 'https:' || origin.href !== origin.origin + '/') {
    throw new Error('THEME_ASSET_CDN_ORIGIN 必须是 HTTPS origin（不含路径、认证或查询参数）');
  }

  const themes = {};
  const files = {};
  const remoteAssets = {};
  for (const theme of readdirSync(source).sort()) {
    if (!/^[a-z0-9-]+$/.test(theme)) throw new Error(`无效的皮肤目录：${theme}`);
    const records = [];
    for (const purpose of ['preview', 'active']) {
      const dir = join(source, theme, purpose);
      for (const file of readdirSync(dir).sort()) {
        if (!/^[a-z0-9-]+\.webp$/.test(file)) throw new Error(`无效的皮肤素材：${file}`);
        const bytes = readFileSync(join(dir, file));
        if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') {
          throw new Error(`非 WebP 皮肤素材：${file}`);
        }
        records.push({ purpose, file, bytes, sha256: digest(bytes) });
      }
    }

    // 路径与内容共同决定版本。旧构建继续使用原地址，任何素材变更都会得到新版本。
    const version = digest(JSON.stringify(records.map(({ purpose, file, sha256 }) =>
      [purpose, file, sha256],
    ))).slice(0, 16);
    const groups = { preview: {}, active: {} };
    for (const { purpose, file, bytes, sha256 } of records) {
      const path = `theme-assets/${theme}/${version}/${purpose}/${file}`;
      const descriptor = { url: new URL(path, origin).href, size: bytes.length, mime, sha256 };
      files['/' + path] = bytes;
      remoteAssets[path] = descriptor;
      groups[purpose][file.slice(0, -5)] = {
        ...descriptor, path, url: local && !configured ? '/' + path : descriptor.url,
      };
    }
    themes[theme] = { version, ...groups };
  }
  return { themes, files, remoteAssets };
}

export async function writeThemeAssets(output, files) {
  for (const [path, bytes] of Object.entries(files)) {
    const target = resolve(output, '.' + path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
}
