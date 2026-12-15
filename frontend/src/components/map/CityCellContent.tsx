/** 城池格的格内容（AISLG-316 从 WorldMapGrid 抽出以控制单文件行数）：城池形状（按归属换形换色）+
 *  NPC 库存档位 + 格内城名 + 固定城池的城主旗。尺寸全部随格子（容器查询单位）缩放，
 *  与图例里的样子同源（worldMapMarks / worldMapTip）。固定城（fixed）非本季 50 座时为 null。 */

import type { FixedCityView, TileView } from '../../api/protocol';
import { CityMark } from '../worldMapMarks';
import { NPC_TIER_CLASS, citySide, cityTileName, npcTierLabel } from '../worldMapTip';
import { FixedCityFlag } from './FixedCityFlag';

interface CityCellContentProps {
  tile: TileView;
  /** 本账号的城池 / 占领 */
  isOwn: boolean;
  /** 盟友或友盟的地块（城名单独着色） */
  ally: boolean;
  /** 敌对玩家（城名单独着色） */
  hostile: boolean;
  fixed: FixedCityView | null;
  accountId: string | null;
}

export function CityCellContent({ tile, isOwn, ally, hostile, fixed, accountId }: CityCellContentProps) {
  return (
    <>
      <CityMark side={citySide(tile, isOwn)} className="w-[42%] text-[clamp(9px,2.2cqw,18px)]" />
      {tile.kind === 'npc_city' && tile.npcStockTier ? (
        <span
          role="世界地图视野-NPC库存档位"
          className={`absolute left-[6%] top-[4%] font-mono text-[clamp(8px,1.25cqw,12px)] leading-none ${NPC_TIER_CLASS[tile.npcStockTier]}`}
          title={npcTierLabel(tile.npcStockTier)}
        >
          {tile.npcStockTier === 'rich' ? '◆' : tile.npcStockTier === 'normal' ? '◇' : tile.npcStockTier === 'low' ? '·' : '×'}
        </span>
      ) : null}
      <span
        role="世界地图视野-城名"
        className={`absolute inset-x-0.5 bottom-[4%] truncate @max-lg:hidden text-center text-[clamp(8px,1.25cqw,12px)] leading-tight ${
          tile.kind === 'npc_city' ? 'text-gold' : isOwn ? 'font-semibold text-accent' : ally ? 'font-semibold text-st-online' : hostile ? 'font-semibold text-st-error' : 'text-warn'
        }`}
      >
        {cityTileName(tile, fixed)}
      </span>
      {/* 固定城池（AISLG-316）：旗色与旗上首字表示城主，无主挂 NPC 旗 */}
      {fixed ? <FixedCityFlag fixed={fixed} accountId={accountId} /> : null}
    </>
  );
}
