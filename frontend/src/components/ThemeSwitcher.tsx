import { useCopy, useLang } from '../i18n/bundle';
import { QIANLI_THEME, THEMES } from '../theme';
import { useGame } from '../state/GameContext';

/** 皮肤选择器（账号菜单）；主题名随界面语言，role 保持中文。 */
export function ThemeSwitcher() {
  const copy = useCopy();
  const lang = useLang();
  const { COPY } = copy;
  const { theme } = useGame().session;
  const paidName = lang === 'zh' ? QIANLI_THEME.label : QIANLI_THEME.labelEn;

  return (
    <div role="账号菜单-皮肤" className="grid grid-cols-4 gap-1 px-1 pb-1 pt-1.5">
      {THEMES.map((item) => {
        const active = item.id === theme.theme;
        const name = lang === 'zh' ? item.label : item.labelEn;
        return (
          <button
            key={item.id}
            type="button"
            role={`账号菜单-皮肤-${item.label}`}
            onClick={() => theme.choose(item.id)}
            aria-pressed={active}
            title={`${COPY.theme.label}：${name}`}
            className={`flex cursor-pointer items-center justify-center gap-1 rounded border px-1 py-1 text-[11px] transition-colors ${
              active ? 'border-accent bg-accent-soft text-accent' : 'border-line bg-panel text-dim hover:border-accent-dim'
            }`}
          >
            <i className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: item.swatch }} />
            <span className="truncate">{name}</span>
          </button>
        );
      })}
      <button
        type="button"
        role="账号菜单-皮肤-千里江山"
        onClick={() => theme.owned ? theme.choose(QIANLI_THEME.id) : theme.show()}
        aria-pressed={theme.theme === QIANLI_THEME.id}
        className="col-span-4 flex w-full items-center gap-2 rounded border border-gold/50 bg-panel-2 px-2 py-1.5 text-left text-[12px] text-gold hover:bg-accent-soft"
      >
        <i className="h-2 w-2 rounded-full bg-[#378d7a]" />
        <span className="flex-1">{paidName}</span>
        {!theme.owned ? <span className="text-[10px] text-dim">{theme.status ? theme.status.price.toLocaleString('en-US') + (lang === 'zh' ? ' 元宝' : ' Ingots') : lang === 'zh' ? '查看' : 'View'}</span> : null}
      </button>
    </div>
  );
}
