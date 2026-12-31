import type { ThemeAssetDescriptor } from './types';

type AssetReader = (
  asset: ThemeAssetDescriptor, signal: AbortSignal, timeoutMs: number,
) => Promise<Uint8Array<ArrayBuffer>>;

const reloadAfterInvalid = new Set<string>();

async function readFromWeb(asset: ThemeAssetDescriptor, signal: AbortSignal) {
  const response = await fetch(asset.url, {
    signal, credentials: 'omit', redirect: 'error',
    cache: reloadAfterInvalid.has(asset.url) ? 'reload' : 'force-cache',
  });
  if (!response.ok) throw new Error(`Theme asset HTTP ${response.status}`);

  const type = response.headers.get('content-type')?.split(';', 1)[0].trim();
  if (type !== asset.mime) {
    reloadAfterInvalid.add(asset.url);
    await response.body?.cancel();
    throw new Error('Theme asset MIME mismatch');
  }
  const bytes = await response.arrayBuffer();
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const actualHash = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  if (bytes.byteLength !== asset.size || actualHash !== asset.sha256) {
    reloadAfterInvalid.add(asset.url);
    throw new Error('Theme asset integrity mismatch');
  }
  reloadAfterInvalid.delete(asset.url);
  return new Uint8Array(bytes);
}

let reader: AssetReader = readFromWeb;

export function setThemeAssetReader(next: AssetReader) {
  reader = next;
}

export async function loadThemeAsset(asset: ThemeAssetDescriptor) {
  const timeoutMs = 8000;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Theme asset timed out'));
    }, timeoutMs);
  });
  let url: string | undefined;
  try {
    const bytes = await Promise.race([reader(asset, controller.signal, timeoutMs), timeout]);
    url = URL.createObjectURL(new Blob([bytes], { type: asset.mime }));
    const image = new Image();
    image.src = url;
    await Promise.race([image.decode(), timeout]);
    return url;
  } catch (error) {
    if (url) URL.revokeObjectURL(url);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
