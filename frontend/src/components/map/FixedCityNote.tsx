/** 选中详情里的固定城池说明（AISLG-316）：等级 / 当前城主 / 本人持有数（如 11/50）。
 *  归属以 GET_STATE 的 fixedCities 为准（全服共用，不受战争迷雾影响）：无主写 NPC 守城，
 *  打赢占领后立刻换成新城主；城池名与坐标由标题行给出。 */

import { TROOP_INFO, type FixedCityView } from '../../api/protocol';
import { useCopy } from '../../i18n/bundle';
import { tName } from '../../i18n/names';
import { famousEffectText } from '../famousEffectText';
import { FixedCityTierTip } from './FixedCityTierTip';

interface FixedCityNoteProps {
  fixed: FixedCityView;
  /** 是否由本账号持有（mine 缺省时由调用方按 ownerId 判定） */
  own: boolean;
  /** 本人持有数 / 本季固定城总数；未拉到完整列表时为 null */
  holding: { mine: number; total: number } | null;
}

export function FixedCityNote({ fixed, own, holding }: FixedCityNoteProps) {
  const { BUILDING_LABEL, CITY_COPY, EXTRA_MAP, RESOURCE_LABEL, TROOP_LABEL } = useCopy();
  const F = EXTRA_MAP.fixedCity;
  const owner = own ? F.ownerYou : fixed.ownerId === null ? F.ownerNpc : (fixed.ownerName ?? F.ownerUnknown);
  const eliteTroop = fixed.eliteTroop ?? null;
  const effectText = fixed.famousEffect ? famousEffectText(fixed.famousEffect, CITY_COPY.famous.effect, RESOURCE_LABEL) : null;
  const themeLabel = fixed.themeBuilding ? BUILDING_LABEL[fixed.themeBuilding].name : null;
  return (
    <div role="世界地图详情区-固定城池" className="flex flex-col gap-0.5 rounded border border-line-soft bg-panel-2 px-2 py-1 text-[11.5px]">
      <div role="世界地图详情区-固定城池-等级" className="flex items-center gap-1 text-gold">
        <span className="min-w-0 truncate">{F.tierRow(fixed.tier)}</span>
        <FixedCityTierTip
          cityName={tName(fixed.name)}
          tier={fixed.tier}
          triggerRole="世界地图详情区-固定城池-等级说明图标"
          popRole="世界地图详情区-固定城池-等级说明浮窗"
        />
      </div>
      <p role="世界地图详情区-固定城池-城主" className={`truncate ${own ? 'text-accent' : fixed.ownerId === null ? 'text-dim' : 'text-warn'}`}>
        {F.ownerRow(owner)}
      </p>
      {eliteTroop ? (
        <p role="世界地图详情区-固定城池-专属兵" className="truncate text-[11px] text-fg">
          {F.eliteTroopRow(TROOP_LABEL[eliteTroop].name, TROOP_INFO[eliteTroop].barracksLevel)}
        </p>
      ) : null}
      {effectText ? (
        <p role="世界地图详情区-固定城池-特色效果" title={effectText} className="truncate text-[11px] text-gold">
          {F.specialtyEffectRow(effectText)}
        </p>
      ) : null}
      {themeLabel ? (
        <p role="世界地图详情区-固定城池-主题建筑" className="truncate text-[11px] text-fg">
          {F.themeBuildingRow(themeLabel)}
        </p>
      ) : null}
      {holding ? (
        <p role="世界地图详情区-固定城池-持有数" className="truncate font-mono text-[11px] text-faint">
          {F.holdingRow(holding.mine, holding.total)}
        </p>
      ) : null}
    </div>
  );
}
