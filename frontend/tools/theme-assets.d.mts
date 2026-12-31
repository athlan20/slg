import type { ThemeAssetCatalog, ThemeAssetDescriptor } from '../src/theme-assets/types';

export function collectThemeAssets(options?: { local?: boolean }): {
  themes: ThemeAssetCatalog;
  files: Record<string, Buffer>;
  remoteAssets: Record<string, Omit<ThemeAssetDescriptor, 'path'>>;
};

export function writeThemeAssets(output: string, files: Record<string, Buffer>): Promise<void>;
