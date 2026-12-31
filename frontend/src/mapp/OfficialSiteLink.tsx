import { useState } from 'react';
import { useLang } from '../i18n/bundle';
import { getMiniAppSDK } from './sdk';
import manifest from '../../mapp/manifest.template.json';

export function OfficialSiteLink({ onOpened }: { onOpened: () => void }) {
  const zh = useLang() === 'zh';
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function openWebsite() {
    if (pending) return;
    setPending(true);
    setFailed(false);
    try {
      await getMiniAppSDK().links.open(manifest.links[0]);
      onOpened();
    } catch (error) {
      if (typeof error !== 'object' || !error || !('code' in error) || error.code !== 'USER_CANCELLED') {
        setFailed(true);
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <div role="账号菜单-官网入口" className="mt-1 border-t border-line-soft">
      <button type="button" role="账号菜单-公测官网" disabled={pending} onClick={openWebsite}
        className="flex w-full cursor-pointer items-center justify-between rounded px-2 py-2 text-[13px] hover:bg-accent-soft disabled:opacity-60">
        {zh ? '公测官网' : 'Official Website'}
        <span aria-hidden="true" className="text-dim">↗</span>
      </button>
      {failed && (
        <p role="账号菜单-官网打开失败" aria-live="polite" className="px-2 pb-1 text-xs text-st-error">
          {zh ? '暂时无法打开官网，请稍后重试。' : 'Could not open the website. Please try again later.'}
        </p>
      )}
    </div>
  );
}
