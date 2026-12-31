import { useLang } from '../i18n/bundle';
import type { ThemeAsset } from './useThemeAsset';

export function ThemeAssetNotice({ assets, preview }: { assets: readonly ThemeAsset[]; preview?: boolean }) {
  const zh = useLang() === 'zh';
  const failed = assets.some(asset => asset.status === 'error');
  const loading = assets.some(asset => asset.status === 'loading');
  if (!failed && !loading) return null;
  const message = failed
    ? (zh ? (preview ? '预览图片暂不可用。' : '部分皮肤素材暂不可用。') : (preview ? 'Preview images are unavailable.' : 'Some theme images are unavailable.'))
    : (zh ? (preview ? '正在加载预览…' : '正在加载皮肤素材…') : (preview ? 'Loading preview…' : 'Loading theme images…'));
  return (
    <div role={preview ? '皮肤预览素材状态' : '皮肤素材状态'} className="flex items-center gap-1 text-xs text-dim">
      <span role="status">{message}</span>
      {failed ? (
        <button type="button" className="btn px-2 py-1" onClick={() => assets.forEach(asset => asset.retry())}>
          {zh ? '重试' : 'Retry'}
        </button>
      ) : null}
    </div>
  );
}
