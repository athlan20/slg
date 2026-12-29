/** 选中目标的标题与要点（地图页右侧）：图标 + 名称 + 坐标 / 地形 / 类型，三个要点（距离 / 守军 / 上次侦察，
 *  上次侦察可点开侦察报告），再往下是该目标的补充说明（占领者 / 名城 / 黄巾营地 / NPC 库存 / 冷却，每条一行，悬停看全文）。
 */

import { useState } from 'react';
import { formatClock, formatDurationText } from '../../api/format';
import { TROOP_KINDS, type BranchInfoView, type CityView, type FixedCityView, type TileDetailView } from '../../api/protocol';
import { getCopy, useCopy } from '../../i18n/bundle';
import { tName } from '../../i18n/names';
import { useScoutReportModal } from '../../state/scoutReportModal';
import type { WorldSession } from '../../state/worldSession';
import { FamousCityNote } from '../FamousCityNote';
import { FixedCityNote } from './FixedCityNote';
import { WorldSiteNote } from './WorldSiteNote';
import { TargetCloseButton } from './TargetCloseButton';
import { relativeAgo } from '../ScoutReportModal';
import { YellowTurbanCampNote } from '../YellowTurbanCampNote';
import { tileFactionText } from '../worldMapTip';
import { FactionLairNote } from './FactionLairNote';
import { HonorTag } from '../ui/HonorTag';
import { plunderCooldownLeft, protectionLeftText } from '../worldPanelText';

interface TargetHeaderProps {
  world: WorldSession;
  city: CityView;
  x: number;
  y: number;
  detail: TileDetailView | null;
  origin: { x: number; y: number } | null;
  /** 账号分城名额；旧名城上限（famousCount / famousLimit）在摘要里显示 */
  branch: BranchInfoView | null;
  /** 本格若是固定城池（AISLG-316）：城名 / 等级 / 城主以它为准 */
  fixed: FixedCityView | null;
  /** 是否由本账号持有该固定城（mine 缺省时由调用方按 ownerId 判定） */
  fixedOwn: boolean;
  /** 本人持有数 / 本季固定城总数（如 11/50）；未拉到列表时为 null */
  fixedHolding: { mine: number; total: number } | null;
  now: number;
  /** 经过此格的移动目标种类（标题图标用）；无为 null */
  mover: 'caravan' | 'bandit' | null;
  /** 目标是本账号的城池（任意一座） */
  isOwnCity: boolean;
  onClose: () => void;
}

function iconOf(detail: TileDetailView, mover: 'caravan' | 'bandit' | null, isOwnCity: boolean, fixed: FixedCityView | null): string {
  // 非组件辅助：体内取当前语言文案包（模块顶层严禁取）
  const { TERRAIN_LABEL, EXTRA_MAP } = getCopy();
  const glyphs = EXTRA_MAP.tileGlyphs;
  if (mover) {
    return mover === 'bandit' ? glyphs.bandit : glyphs.caravan;
  }
  if (detail.camp) {
    return detail.camp.tier === 'boss' ? glyphs.ytBoss : glyphs.ytCamp;
  }
  if (detail.kind === 'city') {
    return isOwnCity ? glyphs.city : glyphs.enemy;
  }
  if (detail.kind === 'npc_city') {
    // 固定城池（AISLG-316）：旗形图标，与随机 NPC 城的 N 区分开
    return fixed ? '⚑' : detail.famous ? glyphs.famous : 'N';
  }
  return (TERRAIN_LABEL[detail.terrain] ?? glyphs.wild).slice(0, 1);
}

export function TargetHeader({ world, city, x, y, detail, origin, branch, fixed, fixedOwn, fixedHolding, now, mover, isOwnCity, onClose }: TargetHeaderProps) {
  const copy = useCopy();
  const { COPY, CITY_COPY, RESOURCE_LABEL, TERRAIN_LABEL, TILE_KIND_LABEL, TARGET_COPY, TECH_COPY, HERO_COPY, ALLIANCE_COPY, TROOP_LABEL } = copy;
  const { openScoutReport } = useScoutReportModal();
  const [lookup, setLookup] = useState<'idle' | 'loading' | 'missing'>('idle');

  const openLatest = async () => {
    if (lookup === 'loading') {
      return;
    }
    setLookup('loading');
    try {
      const intel = await world.findScoutIntel(x, y);
      if (intel) {
        openScoutReport(intel);
        setLookup('idle');
      } else {
        setLookup('missing');
      }
    } catch {
      setLookup('missing');
    }
  };

  /** 老巢地块（AISLG-241）：底层是一块野地，但不能按野地展示 */
  const lair = detail?.faction?.isLair ? detail.faction : null;
  const name = fixed
    ? tName(fixed.name)
    : !detail
    ? TARGET_COPY.detailTitle(x, y)
    : lair
      ? tileFactionText(detail)
    : detail.camp
      ? detail.camp.label
      : detail.kind === 'city'
        ? (detail.owner ? tName(detail.owner.cityName) : TILE_KIND_LABEL.city)
        : detail.kind === 'npc_city'
          ? detail.famous
            ? tName(detail.famous.name)
            : `${TILE_KIND_LABEL.npc_city} Lv${detail.level}`
          : `${TERRAIN_LABEL[detail.terrain]} Lv${detail.level}`;
  const distance = origin ? Math.abs(x - origin.x) + Math.abs(y - origin.y) : null;
  const range = detail?.npc?.scoutDetail && detail.npc.scoutDetail !== 'exact' ? detail.npc.garrisonTotal : null;
  const garrison = !detail || lair
    ? TARGET_COPY.unknown
    : range
      ? TECH_COPY.scout.garrisonRangeShort(range.min, range.max)
      : detail.kind === 'city' && detail.garrison <= 0
        ? TARGET_COPY.unknown
        : String(TROOP_KINDS.reduce((sum, kind) => sum + (detail.garrisonDetail?.[kind] ?? 0), 0) || detail.garrison);
  /** 守军按兵种展开（GET_TILE 的 garrisonDetail，纯展示）；侦察粗略档只有总数范围，不展开 */
  const garrisonBreakdown =
    detail && !range
      ? TROOP_KINDS.filter((kind) => (detail.garrisonDetail?.[kind] ?? 0) > 0)
          .map((kind) => `${TROOP_LABEL[kind].name} ${detail.garrisonDetail[kind]}`)
          .join(' · ')
      : '';
  const cooldown = detail ? plunderCooldownLeft(detail.plunderedAt, now, city.timeScale, detail.kind) : null;
  /** 名城任期（v111，AISLG-259）：被玩家占领的名城格显示剩余任期，本账号被封禁时提示解禁时刻 */
  const famousTenureLeft = detail?.famousExpiresAt
    ? formatDurationText(Math.max(0, Math.floor((Date.parse(detail.famousExpiresAt) - now) / 1000)))
    : null;
  const famousBannedUntil = detail?.bannedUntil ? formatClock(detail.bannedUntil) : null;
  /** 已有名城（v111）：与分城名额提示合并，出征前就提示「已占名城」 */
  const famousFull = branch !== null && branch.famousCount >= branch.famousLimit;
  /** 对方保护 / 免战状态（v38 AISLG-122）：任一截止未到即受保护，出征会被服务端拒绝 */
  const protectionLeft = protectionLeftText(detail?.protection ?? null, now);

  return (
    <div role="选中详情-头部" className="flex shrink-0 flex-col gap-1.5">
      <div role="选中详情-标题" className="flex items-center gap-2.5">
        <span className="grid h-[34px] w-[34px] shrink-0 place-items-center rounded-[5px] border border-line bg-panel-2 font-semibold">
          {detail ? iconOf(detail, mover, isOwnCity, fixed) : '…'}
        </span>
        <span className="min-w-0 flex-1 leading-tight">
          <b className="block truncate text-[14.5px]" title={name}>
            {name}
          </b>
          <small className="block truncate text-[11.5px] text-dim">
            ({x},{y})
            {detail ? ` · ${TERRAIN_LABEL[detail.terrain]}${lair ? '' : ` · ${TILE_KIND_LABEL[detail.kind]}`}` : ''}
          </small>
        </span>
        <TargetCloseButton onClose={onClose} />
      </div>

      {/* 势力归属（v99，AISLG-239）：势力城在这儿标出来；老巢标题已写明，这里给战况 */}
      {lair ? <FactionLairNote faction={lair} /> : null}
      {detail?.faction && !lair ? (
        <div role="选中详情-势力归属" className="text-[11.5px] text-gold">
          {tileFactionText(detail)}
        </div>
      ) : null}

      {/* 固定城池（AISLG-316）：等级 / 当前城主 / 本人持有数（如 11/50），直接从 GET_STATE 的列表取 */}
      {fixed ? <FixedCityNote fixed={fixed} own={fixedOwn} holding={fixedHolding} /> : null}
      {branch?.sharedCount !== undefined && branch.sharedLimit !== undefined && branch.totalCount !== undefined && branch.totalLimit !== undefined &&
      (detail?.cityOccupy?.kind === 'ordinary' || detail?.cityOccupy?.kind === 'fixed' || detail?.cityOccupy?.kind === 'legacy' || detail?.kind === 'wilderness') ? (
        <p role="选中详情-分城野地名额" className="text-[11.5px] text-dim">
          {CITY_COPY.switcher.holdingMeta(branch.sharedCount, branch.sharedLimit, branch.totalCount, branch.totalLimit)}
        </p>
      ) : null}
      {detail === null ? (
        <p className="text-[12px] text-faint">{TARGET_COPY.loading}</p>
      ) : (
        <>
          <div role="选中详情-要点" className="grid grid-cols-3 gap-1">
            <Fact label={TARGET_COPY.factDistance} value={distance === null ? TARGET_COPY.unknown : TARGET_COPY.distance(distance)} />
            <Fact label={TARGET_COPY.factGarrison} value={garrison} sub={garrisonBreakdown} />
            <div role="世界地图详情区-上次侦察" className="min-w-0 rounded-[5px] border border-line-soft bg-panel-2 px-2 py-0.5">
              <span className="block text-[10.5px] text-faint">{TARGET_COPY.factScout}</span>
              {detail.scoutedAt ? (
                <button
                  type="button"
                  role="世界地图详情区-侦察报告按钮"
                  disabled={lookup === 'loading'}
                  title={lookup === 'missing' ? COPY.worldMap.lastScoutMissing : COPY.worldMap.lastScoutView}
                  onClick={() => void openLatest()}
                  className={`block max-w-full cursor-pointer truncate text-[12.5px] hover:text-accent disabled:opacity-40 ${lookup === 'missing' ? 'text-warn' : 'text-accent'}`}
                >
                  {relativeAgo(detail.scoutedAt, now)}
                </button>
              ) : (
                <b className="block truncate text-[12.5px] font-medium text-faint">{TARGET_COPY.notScouted}</b>
              )}
            </div>
          </div>
          <div role="世界地图详情区-地块摘要" className="flex flex-col gap-1 text-[11.5px]">
            {/* 丘陵上的野地视野 +2（AISLG-233）：地形是公开信息，别人的丘陵野地也显示 */}
            {detail.kind === 'wilderness' && detail.terrain === 'hill' && !lair ? (
              <p role="选中详情-高地视野" className="truncate text-accent">
                {copy.EXTRA_MAP.hillVision.detail}
              </p>
            ) : null}
            {detail.kind !== 'npc_city' && !fixed && !lair ? (
              <p className="flex min-w-0 items-baseline gap-1 text-dim" title={detail.owner ? `${detail.owner.username} · ${tName(detail.owner.cityName)}` : undefined}>
                <span className="min-w-0 truncate">{detail.owner ? COPY.worldMap.ownerRow(`${detail.owner.username} · ${tName(detail.owner.cityName)}`) : COPY.worldMap.ownerNone}</span>
                {/* v119（AISLG-271）：占领者的展示称号（迷雾下看不到占领者时后端不给，这里自然不显示） */}
                <HonorTag role="选中详情-占领者称号" title={detail.owner?.displayTitle ?? null} />
              </p>
            ) : null}
            {detail.owner?.relation === 'friendly' ? (
              <p role="选中详情-友盟" className="truncate font-semibold text-accent">
                {ALLIANCE_COPY.diplomacy.friends}
              </p>
            ) : null}
            {detail.owner?.relation === 'hostile' ? (
              <p role="选中详情-敌对" className="truncate font-semibold text-st-error">
                {ALLIANCE_COPY.diplomacy.hostiles}
              </p>
            ) : null}
            {detail.owner?.ally || detail.owner?.relation === 'ally' ? (
              <p role="选中详情-盟友" className="truncate font-semibold text-st-online">
                {ALLIANCE_COPY.ally.tag}
              </p>
            ) : null}
            {/* 名城名额（v111，AISLG-259）：本账号已占 1 座时提示不能再占新的名城；固定城（AISLG-316）不走旧名城限制 */}
            {famousFull && !isOwnCity && fixed === null && (detail.cityOccupy?.kind === 'legacy' || detail.famousExpiresAt) ? (
              <p role="世界地图详情区-名城名额" className="truncate text-warn" title={CITY_COPY.famous.unbannedRow}>
                {CITY_COPY.famous.tenureLimitRow(branch?.famousCount ?? 1, branch?.famousLimit ?? 1)}
              </p>
            ) : null}
            {detail.famous ? <FamousCityNote famous={detail.famous} /> : null}
            {/* 名城任期（v111）：占领中的名城显示剩余任期；本账号到期封禁中显示解禁时刻 */}
            {famousTenureLeft ? (
              <p
                role="世界地图详情区-名城任期"
                className="truncate text-gold"
                title={CITY_COPY.famous.tenureRow(formatClock(detail.famousExpiresAt as string))}
              >
                {CITY_COPY.famous.tenureRemaining(famousTenureLeft)}
              </p>
            ) : null}
            {famousBannedUntil ? (
              <p role="世界地图详情区-名城封禁" className="truncate text-warn" title={CITY_COPY.famous.bannedRow(famousBannedUntil)}>
                {CITY_COPY.famous.bannedRow(famousBannedUntil)}
              </p>
            ) : null}
            <WorldSiteNote relic={detail.relic} heroSite={detail.heroSite} />
            {detail.camp ? <YellowTurbanCampNote camp={detail.camp} now={now} /> : null}
            {detail.nativePower > 0 ? <p className="truncate text-warn">{COPY.worldMap.nativePowerRow(detail.nativePower)}</p> : null}
            {detail.wildFamousIntel ? (
              <p role="世界地图详情区-在野名将" className="truncate text-gold">
                {detail.wildFamousIntel.scouted && detail.wildFamousIntel.name && detail.wildFamousIntel.attrs
                  ? HERO_COPY.wild.intel(
                      tName(detail.wildFamousIntel.name),
                      detail.wildFamousIntel.attrs.lead,
                      detail.wildFamousIntel.attrs.force,
                      detail.wildFamousIntel.attrs.wit,
                    )
                  : HERO_COPY.wild.intelHidden}
              </p>
            ) : null}
            {detail.wilderness && !lair ? (
              <p className="truncate text-dim">
                {COPY.worldMap.wildernessBonusRow(RESOURCE_LABEL[detail.wilderness.resource], detail.wilderness.bonusRate)}
                {detail.wilderness.gatherRate > 0 ? ` · ${COPY.worldMap.wildernessGatherRow(RESOURCE_LABEL[detail.wilderness.resource], detail.wilderness.gatherRate)}` : ''}
              </p>
            ) : null}
            {detail.reserve && !lair ? (
              <p role="世界地图详情区-野地储量" className="truncate text-dim">
                {COPY.worldMap.reserveRow(COPY.worldMap.reserveTier[detail.reserve.tier], detail.reserve.current, detail.reserve.cap)}
                {detail.reserve.eta ? ` · ${COPY.worldMap.reserveEta(detail.reserve.eta.kind, formatClock(detail.reserve.eta.at))}` : ''}
              </p>
            ) : null}
            {detail.kind === 'npc_city' ? (
              detail.npc ? (
                <p role="世界地图详情区-NPC情报" className="truncate text-dim" title={COPY.worldMap.npcStockRow}>
                  {COPY.worldMap.npcStockRow}{' '}
                  {(Object.keys(RESOURCE_LABEL) as Array<keyof typeof RESOURCE_LABEL>).map((key) => `${RESOURCE_LABEL[key]} ${detail.npc?.stock[key] ?? 0}`).join(' · ')}
                </p>
              ) : (
                <p className="truncate text-warn" title={COPY.worldMap.npcNotScouted}>
                  {COPY.worldMap.npcNotScouted}
                </p>
              )
            ) : null}
            {cooldown ? <p className="truncate text-warn">{COPY.worldMap.taskCooldownRow(cooldown)}</p> : null}
            {protectionLeft ? (
              <p role="世界地图详情区-保护状态" className="truncate text-warn" title={protectionLeft}>
                {protectionLeft}
              </p>
            ) : null}
            {detail?.durability != null ? (
              <p role="世界地图详情区-城防值" title={COPY.worldMap.durabilityHint} className="truncate text-dim">
                {COPY.worldMap.durabilityRow(detail.durability)}
              </p>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}

function Fact({ label, value, sub = '' }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0 rounded-[5px] border border-line-soft bg-panel-2 px-2 py-0.5">
      <span className="block text-[10.5px] text-faint">{label}</span>
      <b className="block truncate font-mono text-[12.5px] font-medium tabular-nums" title={value}>
        {value}
      </b>
      {sub ? (
        <small role="选中详情-守军明细" className="block truncate text-[10.5px] text-dim" title={sub}>
          {sub}
        </small>
      ) : null}
    </div>
  );
}
