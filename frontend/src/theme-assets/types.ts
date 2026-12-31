export type AssetPurpose = 'preview' | 'active';

export interface ThemeAssetDescriptor {
  path: string;
  url: string;
  mime: string;
  size: number;
  sha256: string;
}

export type ThemeAssetCatalog = Record<string, { version: string } &
  Record<AssetPurpose, Record<string, ThemeAssetDescriptor>>>;
