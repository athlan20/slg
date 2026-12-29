/** 侧栏与手机顶栏共用。外层由入口按屏幕余量限高，搜索栏固定，只有城池列表滚动。
 *  「定位」仅跳转地图，不切换操作城池。
 */

import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useCopy } from '../../i18n/bundle';
import { tName } from '../../i18n/names';
import type { CityList } from '../../state/useCityList';
import { useMapJump } from '../chat/useMapJump';
import { useGame } from '../../state/GameContext';

interface CityMenuProps {
  cityList: CityList;
  onChoose: (cityId: string) => void;
  /** 点「定位」后调用，由调用方收起下拉 */
  onLocate: () => void;
  /** 定位与显隐类，例如侧栏 `absolute z-30 left-1 top-[52px] max-lg:hidden` */
  className: string;
  style?: CSSProperties;
}

function normalize(value: string) {
  return value.toLowerCase().replace(/，/g, ',').replace(/\s+/g, '');
}

export function CityMenu({ cityList, onChoose, onLocate, className, style }: CityMenuProps) {
  const copy = useCopy();
  const { CITY_COPY, NAV_COPY, ALLIANCE_COPY } = copy;
  const { cities, activeCityId, branch } = cityList;
  const jumpToMap = useMapJump();
  const { session } = useGame();
  const inAlliance = Boolean(session.alliance.state?.alliance);
  const [query, setQuery] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);
  const keyword = normalize(query);
  const visible = cities.filter(({ name, x, y }) =>
    normalize(tName(name)).includes(keyword) ||
    (x !== null && y !== null && `${x},${y}`.includes(keyword)),
  );

  useLayoutEffect(() => {
    const list = listRef.current;
    const active = activeRef.current;
    if (!list) return;
    list.scrollTop = !keyword && active
      ? active.offsetTop - (list.clientHeight - active.offsetHeight) / 2
      : 0;
  }, [activeCityId, keyword]);

  return (
    <div
      role="导航-城池下拉"
      style={style}
      className={`flex flex-col overflow-hidden rounded-md border border-line bg-panel-2 p-1 shadow-2xl ${className}`}
    >
      {branch?.sharedCount !== undefined && branch.sharedLimit !== undefined && branch.totalCount !== undefined && branch.totalLimit !== undefined ? (
        <p role="城池下拉-分城野地名额" className="px-2 py-1 text-xs text-dim">
          {CITY_COPY.switcher.holdingMeta(branch.sharedCount, branch.sharedLimit, branch.totalCount, branch.totalLimit)}
        </p>
      ) : branch?.ordinaryCount !== undefined && branch.ordinaryLimit !== undefined ? (
        <p role="城池下拉-分城野地名额" className="px-2 py-1 text-xs text-dim">
          {CITY_COPY.switcher.ordinaryMeta(branch.ordinaryCount, branch.ordinaryLimit)}
        </p>
      ) : null}
      {cities.length > 1 && (
        <div role="城池下拉-搜索" className="mb-1 flex shrink-0 items-center gap-2 border-b border-line px-1 pb-1">
          <input
            type="search"
            aria-label={NAV_COPY.citySearch}
            placeholder={NAV_COPY.citySearch}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="min-w-0 flex-1 rounded border border-line bg-panel px-2 py-1.5 text-[13px] outline-none focus:border-accent max-lg:text-base"
          />
          <span aria-live="polite" className="font-mono text-xs text-dim">{visible.length}/{cities.length}</span>
        </div>
      )}
      <div ref={listRef} role="城池下拉-列表" className="relative min-h-0 overflow-y-auto overscroll-contain">
        {!visible.length && <p className="py-5 text-center text-sm text-dim">{NAV_COPY.cityNoMatch}</p>}
        {visible.map((item) => {
          const active = item.id === activeCityId;
          const x = item.x;
          const y = item.y;
          const name = tName(item.name);
          const coords = x !== null && y !== null ? `${x},${y}` : '';
          return (
            <div key={item.id} role="城池下拉-行" className="flex items-stretch gap-1">
              <button
                type="button"
                role="城池下拉-城池"
                ref={active ? activeRef : undefined}
                aria-current={active}
                title={CITY_COPY.switcher.tabTitle(tName(item.name), item.level, x, y)}
                onClick={() => onChoose(item.id)}
                className={`flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-accent-soft ${
                  active ? 'bg-accent-soft text-accent' : ''
                }`}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{active && '✓ '}{name}</span>
                  <span className="block text-xs text-dim">
                    {CITY_COPY.switcher.levelTag(item.level)} · {item.isMain ? NAV_COPY.cityMain : item.kind === 'ordinary' ? CITY_COPY.switcher.ordinaryTag : item.kind === 'fixed' ? CITY_COPY.switcher.fixedTag : NAV_COPY.cityBranch}
                  </span>
                </span>
                {coords && name !== coords && <span className="font-mono text-xs text-dim">{coords}</span>}
              </button>
              {!item.isMain && item.kind === 'fixed' && inAlliance ? (
                <button
                  type="button"
                  role="城池下拉-转让"
                  title={ALLIANCE_COPY.transfer.title}
                  onClick={() => {
                    onLocate();
                    session.cityTransfers.setPreselectCityId(item.id);
                    session.alliance.openPanel();
                  }}
                  className="shrink-0 cursor-pointer self-center rounded border border-line px-2 py-0.5 text-[11px] text-dim hover:border-accent hover:text-accent max-lg:min-h-10 max-lg:px-3"
                >
                  {ALLIANCE_COPY.tabs.transfers}
                </button>
              ) : null}
              {x !== null && y !== null ? (
                <button
                  type="button"
                  role="城池下拉-定位"
                  title={CITY_COPY.switcher.locate}
                  onClick={() => {
                    onLocate();
                    jumpToMap(x, y);
                  }}
                  className="shrink-0 cursor-pointer self-center rounded border border-line px-2 py-0.5 text-[11px] text-dim hover:border-accent hover:text-accent max-lg:min-h-10 max-lg:px-3"
                >
                  {CITY_COPY.switcher.locate}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
