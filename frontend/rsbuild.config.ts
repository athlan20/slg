import { defineConfig } from '@rsbuild/core';
import { pluginReact } from '@rsbuild/plugin-react';
import { pluginTailwindcss } from '@rsbuild/plugin-tailwindcss';
import { prototypesPreview } from './tools/prototypes-preview';
import { legalPagesDevServer, pluginLegalPages } from './tools/legal-pages';
import { collectThemeAssets, writeThemeAssets } from './tools/theme-assets.mjs';

// 开发/测试两套环境并存时由 dev.sh 传入：WEB_PORT 是本前端端口，API_PORT 是它默认连的后端端口
const webPort = Number(process.env.WEB_PORT || 8424);
const apiPort = Number(process.env.API_PORT || 8080);

export default defineConfig(({ command }) => {
  const themeAssets = collectThemeAssets({ local: command === 'dev' });
  return {
  plugins: [pluginReact(), pluginTailwindcss(), pluginLegalPages(), {
    name: 'web-theme-assets',
    setup(api) {
      // 用与 JS 清单相同的字节生成版本目录，供 API 或独立静态服务器托管。
      api.onAfterBuild(async () => {
        await writeThemeAssets(api.context.distPath, themeAssets.files);
      });
    },
  }],
  html: {
    template: './index.html',
  },
  source: {
    entry: { index: './src/main.tsx' },
    define: {
      __SLG_API_PORT__: JSON.stringify(apiPort),
      __MAPP__: JSON.stringify(false),
      __THEME_ASSETS__: JSON.stringify(themeAssets.themes),
    },
  },
  server: {
    port: webPort,
    // 法务静态页（AISLG-252）：dev 下按同一套渲染逻辑返回 /privacy.html 等三个页面
    setup: [prototypesPreview, legalPagesDevServer, ({ action, server }) => {
      if (action !== 'dev') return;
      server.middlewares.use((req, res, next) => {
        const path = req.url?.split('?')[0] ?? '';
        if (req.method !== 'GET' || !path.startsWith('/theme-assets/')) return next();
        const bytes = themeAssets.files[path];
        if (!bytes) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader('Content-Type', 'image/webp');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.end(bytes);
      });
    }],
  },
  output: {
    distPath: { root: 'dist' },
  },
  };
});
