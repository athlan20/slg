import { useCallback, useSyncExternalStore } from 'react';
import { loadThemeAsset } from './read';
import type { AssetPurpose, ThemeAssetCatalog, ThemeAssetDescriptor } from './types';

declare const __THEME_ASSETS__: ThemeAssetCatalog;
const catalog = __THEME_ASSETS__;

type AssetSnapshot =
  | { status: 'idle' | 'loading' | 'error'; url?: undefined }
  | { status: 'ready'; url: string };

type AssetEntry = {
  snapshot: AssetSnapshot;
  listeners: Set<() => void>;
};

const idle: AssetSnapshot = { status: 'idle' };
const loading: AssetSnapshot = { status: 'loading' };
const failed: AssetSnapshot = { status: 'error' };
const entries = new Map<string, AssetEntry>();

function release(asset: ThemeAssetDescriptor, entry: AssetEntry) {
  if (entry.listeners.size > 0 || entry.snapshot.status === 'loading') return;
  if (entry.snapshot.url) URL.revokeObjectURL(entry.snapshot.url);
  entries.delete(asset.path);
}

async function load(asset: ThemeAssetDescriptor, entry: AssetEntry) {
  entry.snapshot = loading;
  entry.listeners.forEach(listener => listener());
  try {
    const url = await loadThemeAsset(asset);
    entry.snapshot = { status: 'ready', url };
  } catch {
    entry.snapshot = failed;
  }
  // A pending read can be reused after a quick switch. If nobody needs it when it
  // settles, immediately release its URL. Only current subscribers get notified.
  release(asset, entry);
  entry.listeners.forEach(listener => listener());
}

function subscribe(asset: ThemeAssetDescriptor, listener: () => void) {
  let entry = entries.get(asset.path);
  if (!entry) {
    entry = { snapshot: loading, listeners: new Set([listener]) };
    entries.set(asset.path, entry);
    void load(asset, entry);
  } else {
    entry.listeners.add(listener);
  }
  const subscribed = entry;
  return () => {
    subscribed.listeners.delete(listener);
    release(asset, subscribed);
  };
}

export function useThemeAsset(theme: string | null, purpose: AssetPurpose, name: string) {
  const asset = theme ? catalog[theme]?.[purpose][name] : undefined;
  const listen = useCallback((listener: () => void) => asset ? subscribe(asset, listener) : () => {}, [asset]);
  const snapshot = useCallback(() =>
    asset ? entries.get(asset.path)?.snapshot ?? loading : theme ? failed : idle,
  [asset, theme]);
  const current = useSyncExternalStore(listen, snapshot);
  const retry = () => {
    if (!asset) return;
    const entry = entries.get(asset.path);
    if (entry?.snapshot.status === 'error') void load(asset, entry);
  };
  return { ...current, retry };
}

export type ThemeAsset = ReturnType<typeof useThemeAsset>;
