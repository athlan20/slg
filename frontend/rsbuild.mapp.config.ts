// Rsbuild 针对 Linux.do 微应用的专用构建配置（AISLG-261）。
// 输出产物为单个 IIFE app.js 与单个 app.css，且不复制 public/ 资源。

import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { defineConfig } from '@rsbuild/core';
import { pluginReact } from '@rsbuild/plugin-react';
import { pluginTailwindcss } from '@rsbuild/plugin-tailwindcss';
import { collectThemeAssets } from './tools/theme-assets.mjs';

const sdkDir = process.env.MAPP_SDK_DIR;
if (!sdkDir) {
  throw new Error(
    '[MAPP] 未设置 MAPP_SDK_DIR 环境变量。微应用构建需要指定平台 SDK 目录，例如：\n' +
    '  export MAPP_SDK_DIR=/private/tmp/claude-501/-Users-mac-work-slg/753d14ec-60d2-459f-b8f0-6137837ddb57/scratchpad/guide/sdk'
  );
}

if (!existsSync(sdkDir)) {
  throw new Error(`[MAPP] MAPP_SDK_DIR 目录不存在: ${sdkDir}`);
}

// 构建戳：默认取今天（本地时区）的 YYYY-MM-DD，每日发布时 app.js 内容随之不同；可用 MAPP_BUILD 覆盖（如补发 2026-11-18.2）。
function todayStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const mappBuild = process.env.MAPP_BUILD?.trim() || todayStamp();
const themeAssets = collectThemeAssets();

export default defineConfig({
  plugins: [pluginReact(), pluginTailwindcss(), {
    name: 'mapp-theme-assets',
    setup(api) {
      // Pack 使用本次构建的清单，避免两步之间环境变量或素材变更造成不一致。
      api.onAfterBuild(async () => {
        await writeFile(resolve(api.context.distPath, 'remote-assets.json'), JSON.stringify(themeAssets.remoteAssets, null, 2));
      });
    },
  }],
  source: {
    entry: { app: './src/mapp/index.tsx' },
    define: {
      __MAPP__: JSON.stringify(true),
      __MAPP_BUILD__: JSON.stringify(mappBuild),
      __SLG_API_PORT__: JSON.stringify(8080),
      __THEME_ASSETS__: JSON.stringify(themeAssets.themes),
      // 微应用页面域名是 linux.do，不能按页面域名推导网关（AISLG-279）；与 mapp/package.mjs 写入清单的地址同源
      __MAPP_WSS_URL__: JSON.stringify(process.env.MAPP_WSS_URL || 'wss://slg.yuntianyou.cc/ws'),
    },
  },
  resolve: {
    alias: {
      '@discourse-mini-app/sdk/pack': resolve(sdkDir, 'pack.mjs'),
      '@discourse-mini-app/sdk/network': resolve(sdkDir, 'network-tools.mjs'),
      '@discourse-mini-app/sdk': resolve(sdkDir, 'index.mjs'),
    },
  },
  server: {
    publicDir: false,
  },
  output: {
    distPath: {
      root: 'dist-mapp/web',
      js: '',
      css: '',
    },
    filename: {
      js: 'app.js',
      css: 'app.css',
    },
    cleanDistPath: true,
    legalComments: 'none',
    sourceMap: {
      js: false,
      css: false,
    },
  },
  performance: {
    chunkSplit: {
      strategy: 'all-in-one',
    },
  },
  tools: {
    htmlPlugin: false,
    rspack: {
      output: {
        iife: true,
      },
    },
  },
});
