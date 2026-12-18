/** 50 座固定城池的归属列表（AISLG-316）：天下大势中的列表视图——
 *  每行给出编号 / 建议等级 / 城名 / 坐标 / 当前城主，点一行即在地图上居中并选中该格（不必先记住坐标）。
 *  卡片标题右侧是本人持有数（如 11/50，只按当前归属统计，同一座城反复易主不重复累计）。
 *  GET_STATE 未下发 fixedCities（旧服务端 / 本季尚未刷城）时整块不渲染，地图与详情同样按「没有固定城」处理。 */

import type { FixedCityView } from '../../api/protocol';
import { useCopy } from '../../i18n/bundle';
import { tName } from '../../i18n/names';
import { famousEffectText } from '../famousEffectText';
import { isOwnFixedCity, mineFixedCityCount } from '../../state/fixedCities';
import { useMapJump } from '../chat/useMapJump';
import { Card } from '../ui/Card';
import { PagedList } from '../ui/PagedList';

interface FixedCityPanelProps {
  onPick?: () => void;
  cities: FixedCityView[];
  /** 当前账号 id：mine 字段缺省时按 ownerId 判定本方持有 */
  accountId: string | null;
}

export function FixedCityPanel({ cities, accountId, onPick }: FixedCityPanelProps) {
  const { BUILDING_LABEL, CITY_COPY, EXTRA_MAP, RESOURCE_LABEL } = useCopy();
  const F = EXTRA_MAP.fixedCity;
  const jumpToMap = useMapJump();
  if (cities.length === 0) {
    return null;
  }
  const mine = mineFixedCityCount(cities, accountId);
  return (
    <Card role="固定城面板" title={F.panelTitle} meta={F.panelMeta(mine, cities.length)} className="flex-1 basis-0">
      <p role="固定城面板-说明" className="shrink-0 truncate text-[11px] text-faint" title={F.listHint}>
        {F.listHint}
      </p>
      <PagedList
        role="固定城面板-列表"
        items={cities}
        keyOf={(city) => city.id}
        gap={2}
        gapClass="gap-0.5"
        renderRow={(city) => {
          const own = isOwnFixedCity(city, accountId);
          const owner = own ? F.ownerYou : city.ownerId === null ? F.ownerNpc : (city.ownerName ?? F.ownerUnknown);
          return (
            <button
              type="button"
              role={`固定城面板-行-${city.name}`}
              title={F.rowHint(tName(city.name), city.x, city.y)}
              onClick={() => { onPick?.(); jumpToMap(city.x, city.y); }}
              className="grid w-full cursor-pointer grid-cols-[auto_auto_1fr_auto] items-baseline gap-x-2 rounded px-1 py-[2px] text-left text-[12px] hover:bg-accent-soft"
            >
              <span role="固定城面板-编号" className="font-mono text-[11px] text-faint">
                {String(city.id).padStart(2, '0')}
              </span>
              <span role="固定城面板-等级" title={F.tierRow(city.tier)} className="font-mono text-[11px] text-gold">
                {city.tier}
              </span>
              <span role="固定城面板-城名" className="truncate font-semibold text-fg">
                {tName(city.name)}
              </span>
              <span role="固定城面板-坐标" className="font-mono text-[11px] text-faint">
                {city.x},{city.y}
              </span>
              <span
                role="固定城面板-归属"
                className={`col-start-3 col-end-5 truncate text-[11px] ${own ? 'text-accent' : city.ownerId === null ? 'text-dim' : 'text-warn'}`}
              >
                {F.ownerRow(owner)}
              </span>
              {city.famousEffect || city.themeBuilding ? (
                <span role="固定城面板-特色" className="col-start-3 col-end-5 truncate text-[10.5px] text-gold">
                  {[
                    city.famousEffect ? famousEffectText(city.famousEffect, CITY_COPY.famous.effect, RESOURCE_LABEL) : null,
                    city.themeBuilding ? F.themeBuildingShort(BUILDING_LABEL[city.themeBuilding].name) : null,
                  ].filter(Boolean).join(' · ')}
                </span>
              ) : null}
            </button>
          );
        }}
      />
    </Card>
  );
}
