/** 世界地图悬浮提示与地块文案（从 WorldMapGrid 拆出以控制单文件行数）：
 *  NPC 库存档位色调、城池归属形状、地块标题 / 归属说明 / 读屏文案，以及悬浮提示卡本身。
 */

import { getCopy, useCopy } from '../i18n/bundle';
import { tName } from '../i18n/names';
import { getLang } from '../i18n/lang';
import type { AllianceMarkView, FixedCityView, NpcStockTier, TileView } from '../api/protocol';
import { fixedCityTierPercent, fixedCityTierRatioToA } from '../state/fixedCities';
import type { CitySide } from './worldMapMarks';
import { famousEffectText } from './famousEffectText';
import { famousStageText } from './famousStageText';
import { YieldTipLines } from './map/YieldLayer';
import type { YieldInfo } from './map/yieldTable';

/** NPC 城库存档位的文案与色调（v23 AISLG-55）：已空变暗、见底警示、丰厚金色；文案随语言在函数体内取 */
export function npcTierLabel(tier: NpcStockTier): string {
  const { COPY } = getCopy();
  const labels: Record<NpcStockTier, string> = {
    rich: COPY.worldMap.npcTierRich,
    normal: COPY.worldMap.npcTierNormal,
    low: COPY.worldMap.npcTierLow,
    empty: COPY.worldMap.npcTierEmpty,
  };
  return labels[tier];
}

export const NPC_TIER_CLASS: Record<NpcStockTier, string> = {
  rich: 'text-gold',
  normal: 'text-dim',
  low: 'text-warn',
  empty: 'text-faint',
};

/** 悬浮提示：内容地块 + 相对视野容器的定位（左右 / 上下按地块所在半区翻转，不压住地块本身） */
export interface TileTip {
  tile: TileView;
  isOwn: boolean;
  /** 本格若是固定城池（AISLG-316）：给出城名 / 等级 / 城主，缺省为 null */
  fixed?: FixedCityView | null;
  style: { left?: number; right?: number; top?: number; bottom?: number };
  /** 本格的联盟标记（无则 null） */
  mark: AllianceMarkView | null;
}

export function citySide(tile: TileView, isOwn: boolean): CitySide {
  if (tile.kind === 'npc_city') {
    return tile.famous ? 'famous' : 'npc';
  }
  if (!isOwn && tile.owner?.ally) {
    return 'ally';
  }
  return isOwn ? 'own' : 'enemy';
}

/** 地块标题：悬浮提示与读屏共用（非组件辅助：体内取当前语言文案包；城名 / 名城名走 tName） */
export function tileTitle(tile: TileView, isOwn: boolean, fixed?: FixedCityView | null): string {
  const { TERRAIN_LABEL, TILE_KIND_LABEL, CITY_COPY, EXTRA_MAP } = getCopy();
  // 固定城池（AISLG-316）：名字与编号来自全服配置，不受地块字段是否带城名影响
  if (fixed) {
    return EXTRA_MAP.fixedCity.title(tName(fixed.name));
  }
  if (tile.kind === 'city') {
    return `${tile.owner ? tName(tile.owner.cityName) : TILE_KIND_LABEL.city} · ${isOwn ? EXTRA_MAP.tileTip.ownCity : EXTRA_MAP.tileTip.playerCity}`;
  }
  if (tile.kind === 'npc_city') {
    return tile.famous ? `${CITY_COPY.famous.title(tName(tile.famous.name))} Lv${tile.level}` : `${TILE_KIND_LABEL.npc_city} Lv${tile.level}`;
  }
  if (tile.faction?.isLair) {
    return tileFactionText(tile);
  }
  return `${TERRAIN_LABEL[tile.terrain] ?? tile.terrain} · ${TILE_KIND_LABEL.wilderness} Lv${tile.level}`;
}

/** 城池格底部城名：固定城（AISLG-316）/ 旧名城取历史城名，玩家城取城主城名，无名兜底「城池」 */
export function cityTileName(tile: TileView, fixed?: FixedCityView | null): string {
  if (fixed) {
    return tName(fixed.name);
  }
  if (tile.kind === 'npc_city') {
    return tile.famous ? tName(tile.famous.name) : `NPC Lv${tile.level}`;
  }
  return tile.owner ? tName(tile.owner.cityName) : getCopy().TILE_KIND_LABEL.city;
}

/** 归属说明：城池写城主，野地写占领者 */
export function tileOwnerText(tile: TileView, isOwn: boolean, fixed?: FixedCityView | null): string {
  const { COPY, EXTRA_MAP, ALLIANCE_COPY } = getCopy();
  const tip = EXTRA_MAP.tileTip;
  // 固定城池（AISLG-316）：归属以 fixedCities 为准（无主就是 NPC 守城）
  if (fixed) {
    if (fixed.ownerId === null) {
      return tip.npcGuard;
    }
    if (isOwn || fixed.mine) {
      return tip.yourCity;
    }
    return tip.owner(fixed.ownerName ?? COPY.worldMap.ownerNone);
  }
  if (tile.faction?.isLair) {
    return tile.faction.destroyed ? EXTRA_MAP.faction.destroyed : EXTRA_MAP.faction.lairWall;
  }
  if (!tile.owner) {
    return tile.kind === 'npc_city' ? tip.npcGuard : COPY.worldMap.ownerNone;
  }
  if (isOwn) {
    return tile.kind === 'city' ? tip.yourCity : tip.ownOccupied;
  }
  if (tile.owner.ally) {
    // 盟友的地块：归属行带「盟友」，不写成敌方
    return ALLIANCE_COPY.ally.ownerRow(tile.owner.username);
  }
  return tile.kind === 'city' ? tip.owner(tile.owner.username) : COPY.worldMap.ownerRow(tile.owner.username);
}

/** 势力归属文案（v99，AISLG-239）：势力城写「X势力城」，老巢写「X老巢」（名称按界面语言取） */
export function tileFactionText(tile: TileView): string {
  const faction = tile.faction;
  if (!faction) {
    return '';
  }
  const { EXTRA_MAP } = getCopy();
  const name = getLang() === 'en' ? faction.nameEn : faction.name;
  return faction.isLair ? EXTRA_MAP.faction.lairTile(name) : EXTRA_MAP.faction.cityHint(name);
}

export function tileAria(tile: TileView, isOwn: boolean, fixed?: FixedCityView | null): string {
  const { EXTRA_MAP } = getCopy();
  return `(${tile.x},${tile.y}) ${tileTitle(tile, isOwn, fixed)}${EXTRA_MAP.tileTip.ariaSep(tileOwnerText(tile, isOwn, fixed))}`;
}

interface WorldMapTooltipProps {
  tip: TileTip | null;
  clusters?: Map<string, { size: number; percent: number; resourceLabel: string }>;
  /** 产出图层（AISLG-216）：开发出图层时给出本格的每小时产量与储量（格子太小时数字只在这里） */
  yieldMap?: Map<string, YieldInfo>;
}

/** 悬浮提示：名称 / 坐标 / 归属 / 驻军 + 操作提示 */
export function WorldMapTooltip({ tip, clusters, yieldMap }: WorldMapTooltipProps) {
  const copy = useCopy();
  const { COPY, CITY_COPY, YT_COPY, RESOURCE_LABEL } = copy;
  const cluster = tip ? clusters?.get(`${tip.tile.x},${tip.tile.y}`) : undefined;
  const yieldInfo = tip ? yieldMap?.get(`${tip.tile.x},${tip.tile.y}`) : undefined;
  const { ALLIANCE_COPY } = copy;
  return (
    <div
      role="世界地图视野-悬浮提示"
      hidden={!tip}
      className="pointer-events-none absolute z-[5] min-w-[150px] whitespace-nowrap rounded-md border border-accent-dim bg-panel/95 px-2.5 py-1.5 text-[12px] leading-[1.6] text-fg shadow-lg backdrop-blur-sm"
      style={tip?.style}
    >
      {tip ? (
        <>
          <div className="flex items-baseline justify-between gap-3">
            <b className="font-semibold">{tileTitle(tip.tile, tip.isOwn, tip.fixed)}</b>
            <em className="font-mono text-[11px] not-italic text-faint">
              ({tip.tile.x},{tip.tile.y})
            </em>
          </div>
          <div className={tip.isOwn || tip.fixed?.mine ? 'text-accent' : tip.tile.owner?.ally ? 'text-st-online' : tip.tile.owner ? 'text-warn' : 'text-dim'}>
            {tileOwnerText(tip.tile, tip.isOwn, tip.fixed)}
          </div>
          {/* 固定城池（AISLG-316 / AISLG-339）：等级与基础产能简版说明 */}
          {tip.fixed ? (
            <div role="世界地图视野-固定城池提示" className="max-w-[230px] whitespace-normal text-gold">
              <div>{copy.EXTRA_MAP.fixedCity.tierGuide.mapTipLine(tip.fixed.tier, fixedCityTierPercent(tip.fixed.tier))}</div>
              <div role="世界地图视野-固定城池产能简版" className="text-[11px] leading-snug text-dim">
                {copy.EXTRA_MAP.fixedCity.tierGuide.mapTipNote[tip.fixed.tier](String(fixedCityTierRatioToA(tip.fixed.tier)))}
              </div>
            </div>
          ) : null}
          {/* 势力归属（v99，AISLG-239）：势力城 / 老巢在悬浮提示里标出来 */}
          {tip.tile.faction && !tip.tile.faction.isLair ? (
            <div role="世界地图视野-势力归属提示" className="text-gold">
              {tileFactionText(tip.tile)}
            </div>
          ) : null}
          {tip.mark ? (
            <div role="世界地图视野-联盟标记提示" className="text-gold">
              {ALLIANCE_COPY.marks.tileTitle(ALLIANCE_COPY.marks.kindLabel[tip.mark.kind])}
              {' · '}
              {tip.mark.text || ALLIANCE_COPY.marks.noText}
              {' · '}
              {ALLIANCE_COPY.marks.by(tip.mark.creator.username)}
            </div>
          ) : null}
          {tip.tile.famous ? (
            <div role="世界地图视野-名城提示" className="text-gold">
              <div>{famousStageText(tip.tile.famous.stage, CITY_COPY.famous)}</div>
              <div>{CITY_COPY.famous.bonus(tip.tile.famous.bonusPercent)}</div>
              {tip.tile.famous.effect ? (
                <div>{CITY_COPY.famous.effectRow(famousEffectText(tip.tile.famous.effect, CITY_COPY.famous.effect, RESOURCE_LABEL))}</div>
              ) : null}
            </div>
          ) : null}
          {tip.tile.camp ? (
            <div role="世界地图视野-黄巾营地提示" className="text-warn">
              <div>{tip.tile.camp.label}</div>
              <div>{YT_COPY.tile.strength(tip.tile.camp.garrisonTotal.min, tip.tile.camp.garrisonTotal.max)}</div>
            </div>
          ) : null}
          {tip.tile.kind === 'npc_city' && tip.tile.npcStockTier ? (
            <div className={NPC_TIER_CLASS[tip.tile.npcStockTier]}>
              {tip.tile.npcStockTier === 'empty'
                ? COPY.worldMap.npcTierEmptyHint
                : COPY.worldMap.npcTierHint(npcTierLabel(tip.tile.npcStockTier))}
            </div>
          ) : null}
          {cluster ? <div className="text-gold">{COPY.worldMap.clusterTip(cluster.resourceLabel, cluster.size, cluster.percent)}</div> : null}
          {yieldInfo ? <YieldTipLines info={yieldInfo} /> : null}
          {tip.tile.garrison > 0 ? <div className="text-dim">{COPY.worldMap.garrisonRow(tip.tile.garrison)}</div> : null}
          <div className="mt-0.5 border-t border-line-soft pt-0.5 text-[11px] text-faint">{COPY.worldMap.tipAction}</div>
        </>
      ) : null}
    </div>
  );
}
