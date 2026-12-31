/** 天下大势的独立城池列表。原地图保持挂载，关闭时恢复视角和焦点。 */
import { useLayoutEffect, useRef } from 'react';
import { TROOP_INFO, type FixedCityView } from '../../api/protocol';
import { useCopy } from '../../i18n/bundle';
import { tName } from '../../i18n/names';
import { famousEffectText } from '../famousEffectText';
import { fixedCityHoldings, isOwnFixedCity, mineFixedCityCount } from '../../state/fixedCities';
import { useMapJump } from '../chat/useMapJump';
import { Card } from '../ui/Card';
import { FixedCityTierTip } from './FixedCityTierTip';

interface FixedCityPanelProps {
  onClose: () => void;
  onPick: () => void;
  cities: FixedCityView[];
  /** 当前账号 id：mine 字段缺省时按 ownerId 判定本方持有 */
  accountId: string | null;
}

export function FixedCityPanel({ cities, accountId, onClose, onPick }: FixedCityPanelProps) {
  const { BUILDING_LABEL, CITY_COPY, EXTRA_MAP, RESOURCE_LABEL, TROOP_LABEL } = useCopy();
  const F = EXTRA_MAP.fixedCity;
  const jumpToMap = useMapJump();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  const { byOwner, ranking } = fixedCityHoldings(cities);
  const mine = mineFixedCityCount(cities, accountId);
  const R = F.realm;
  const ownerName = (city: FixedCityView) => isOwnFixedCity(city, accountId)
    ? F.ownerYou : city.ownerId === null ? F.ownerNpc : city.ownerName ?? F.ownerUnknown;
  return (
    <dialog ref={dialog} className="realm-list" role="天下大势-列表" aria-label={R.list}
      onCancel={event => { event.stopPropagation(); event.preventDefault(); onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <Card role="固定城面板" title={R.list} meta={F.panelMeta(mine, cities.length)}
        className="flex-1 shadow-2xl"
        actions={<button type="button" role="固定城面板-关闭" aria-label={R.close} onClick={onClose}
          className="cursor-pointer rounded px-2 py-1 text-dim hover:bg-accent-soft hover:text-accent">✕</button>}>
        <div role="固定城面板-内容" className="realm-roster">
          <section role="固定城面板-占城统计" className="flex min-h-0 min-w-0 flex-col rounded border border-line bg-panel-2">
            <h3 className="border-b border-line px-3 py-2 text-xs font-semibold">{R.owners}</h3>
            <div role="固定城面板-城主列表" className="min-h-0 overflow-y-auto overscroll-contain">
              {ranking.map(({ city, count }, index) => {
                const own = isOwnFixedCity(city, accountId);
                const name = ownerName(city);
                return (
                  <div key={city.ownerId === null ? 'npc' : 'owner-' + city.ownerId} role="固定城面板-城主统计行"
                    className={`flex items-center gap-2 border-b border-line-soft px-3 py-1.5 text-[13px] ${own ? 'bg-accent-soft text-accent' : ''}`}>
                    <span className="w-5 text-center font-mono text-xs text-faint">{city.ownerId === null ? '–' : index + 1}</span>
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]" title={name}>{name}</span>
                    <b className="shrink-0 text-xs tabular-nums">{R.count(count)}</b>
                  </div>
                );
              })}
            </div>
          </section>
          <section role="固定城面板-全部城池" className="flex min-h-0 min-w-0 flex-col">
            <h3 className="flex items-center justify-between border-b border-line px-1 py-2 text-xs font-semibold">
              {F.panelTitle} · {cities.length}
              <span role="固定城面板-说明" className="text-[11px] font-normal text-dim">{F.listHint}</span>
            </h3>
            <div role="固定城面板-列表" className="min-h-0 overflow-y-auto overscroll-contain">
              {cities.map(city => {
                const own = isOwnFixedCity(city, accountId);
                const owner = ownerName(city);
                return (
                  <div
                    key={city.id} role={`固定城面板-行-${city.name}`}
                    className="grid w-full grid-cols-[auto_auto_1fr] items-baseline gap-x-2 border-b border-line-soft px-1 py-2 text-[12px] hover:bg-accent-soft"
                  >
                    <button
                      type="button"
                      role="固定城面板-编号"
                      title={F.rowHint(tName(city.name), city.x, city.y)}
                      onClick={() => { onPick(); jumpToMap(city.x, city.y); }}
                      className="cursor-pointer text-left font-mono text-[11px] text-faint"
                    >
                      {String(city.id).padStart(2, '0')}
                    </button>
                    <span role="固定城面板-等级" className="inline-flex items-center gap-1 font-mono text-[11px] text-gold">
                      <span>{city.tier}</span>
                      <FixedCityTierTip
                        cityName={tName(city.name)}
                        tier={city.tier}
                        triggerRole="固定城面板-等级说明图标"
                        popRole="固定城面板-等级说明浮窗"
                      />
                    </span>
                    <button
                      type="button"
                      role="固定城面板-定位"
                      title={F.rowHint(tName(city.name), city.x, city.y)}
                      onClick={() => { onPick(); jumpToMap(city.x, city.y); }}
                      className="grid min-w-0 cursor-pointer grid-cols-[1fr_auto] items-baseline gap-x-2 text-left"
                    >
                      <span role="固定城面板-城名" className="truncate font-semibold text-fg">
                        {tName(city.name)}
                      </span>
                      <span role="固定城面板-坐标" className="font-mono text-[11px] text-faint">
                        {city.x},{city.y}
                      </span>
                      <span
                        role="固定城面板-归属"
                        className={`col-span-2 flex gap-2 text-[11px] ${own ? 'text-accent' : city.ownerId === null ? 'text-faint' : 'text-dim'}`}
                      >
                        <span className="min-w-0 [overflow-wrap:anywhere]" title={owner}>{F.ownerRow(owner)}</span>
                        <span className="shrink-0">· {R.count(byOwner.get(city.ownerId)!.count)}</span>
                      </span>
                      {city.eliteTroop ? (
                        <span role="固定城面板-专属兵" className="col-span-2 whitespace-normal text-[11px] text-dim">
                          {F.eliteTroopRow(TROOP_LABEL[city.eliteTroop].name, TROOP_INFO[city.eliteTroop].barracksLevel)}
                        </span>
                      ) : null}
                      {city.famousEffect || city.themeBuilding ? (
                        <span role="固定城面板-特色" className="col-span-2 whitespace-normal text-[11px] text-gold">
                          {[
                            city.famousEffect ? famousEffectText(city.famousEffect, CITY_COPY.famous.effect, RESOURCE_LABEL) : null,
                            city.themeBuilding ? F.themeBuildingShort(BUILDING_LABEL[city.themeBuilding].name) : null,
                          ].filter(Boolean).join(' · ')}
                        </span>
                      ) : null}
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      </Card>
    </dialog>
  );
}
