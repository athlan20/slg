/** 地图页右侧「选中目标详情与就地操作」（取代原地块详情弹窗，docs/frontend-nav-layout.md 第 5 / 7 节）：
 *  标题 / 要点 / 补充说明 → 操作页签（按目标类型：掠夺·占领·侦察 / 清剿·侦察 / 截击 / 增援·撤回驻军 / 调兵·运输）→
 *  编队表单 + 判断条 + 确认大按钮。所有会改变游戏状态的操作都在这里就地完成，不弹窗。
 *  出征 / 侦察 / 撤回的动作与会话切片 worldSession 对接；权威状态随按需查询对齐。
 */

import { useEffect, useMemo, useState } from 'react';
import { TROOP_KINDS, type ArmyCounts, type AssistView, type TileDetailView } from '../../api/protocol';
import { DeployContext } from '../../state/deployContext';
import { useGame } from '../../state/GameContext';
import { useHeroPick } from '../../state/heroContext';
import { interceptCandidates } from '../../state/interceptPlan';
import { canOccupyNpc, fixedCityAt, isOwnFixedCity, mineFixedCityCount } from '../../state/fixedCities';
import { useNow } from '../../state/useNow';
import { tName } from '../../i18n/names';
import { formatClock, formatDurationText } from '../../api/format';
import { getCopy, useCopy } from '../../i18n/bundle';
// role 定位值取静态中文文案源（AISLG-137 约定：role 不随界面语言变）
import { TARGET_COPY as TARGET_COPY_ZH } from '../../copy-pages';
import { ALLIANCE_COPY as ALLIANCE_COPY_ZH } from '../../copy-alliance';
import { InterceptForm } from './forms/InterceptForm';
import { MarchForm } from './forms/MarchForm';
import { MarkForm } from './forms/MarkForm';
import { RallyCreateForm } from './forms/RallyCreateForm';
import { RecallForm } from './forms/RecallForm';
import { ScoutForm } from './forms/ScoutForm';
import { TransportForm } from './forms/TransportForm';
import type { TargetCtx, TroopInput } from './forms/targetTypes';
import { TargetHeader } from './TargetHeader';
import { TargetCloseButton } from './TargetCloseButton';
import { TargetChatActions } from './TargetChatActions';
import { MoveCityPickAction } from './MoveCityPick';
import { TargetMarkNote } from './TargetMarkNote';
import { WatchtowerNote } from './WatchtowerNote';
import { StratagemEntry } from '../stratagem/StratagemEntry';
import { remainingSeconds } from '../stratagem/StratagemCityNote';

type Act = 'plunder' | 'occupy' | 'scout' | 'clear' | 'intercept' | 'reinforce' | 'recall' | 'transfer' | 'transport' | 'mark' | 'assist' | 'stratagem' | 'rally';

/** 攻击类操作（AISLG-182 / F2）：目标是盟友时禁用，运输 / 增援 / 调兵 / 截击不受影响 */
const ATTACK_ACTS: readonly Act[] = ['plunder', 'occupy', 'scout', 'clear'];
/** 会从这座城派出部队的操作（v86 AISLG-211）：中了十面埋伏时全部置灰并显示剩余时间 */
const DISPATCH_ACTS: readonly Act[] = ['plunder', 'occupy', 'scout', 'clear', 'intercept', 'reinforce', 'transfer', 'transport', 'assist'];

/** 迷雾中未知格的占位详情（AISLG-224 复核）：只用于启用派斥候 / 盲打，不带任何真实地块信息 */
function unknownDetailAt(x: number, y: number): TileDetailView {
  const zeros = Object.fromEntries(TROOP_KINDS.map((kind) => [kind, 0])) as ArmyCounts;
  return {
    x,
    y,
    terrain: 'plain',
    kind: 'wilderness',
    level: 0,
    owner: null,
    garrison: 0,
    npcStockTier: null,
    famous: null,
    camp: null,
    protection: null,
    durability: null,
    wildFamous: false,
    reserve: null,
    facility: null,
    facilityBuilding: null,
    fog: 'explored',
    seenAt: null,
    garrisonDetail: zeros,
    nativePower: 0,
    wilderness: null,
    npc: null,
    scoutedAt: null,
    defenses: null,
    assists: null,
    plunderedAt: null,
    wildFamousIntel: null,
  } as TileDetailView;
}

export function TargetPanel() {
  const copy = useCopy();
  const { TARGET_COPY, ALLIANCE_COPY, DEFENSE_COPY, CITY_COPY } = copy;
  const { session, marchOrigin } = useGame();
  const { world, city } = session;
  const branch = session.cityList.branch;
  const fixedCities = session.cityList.fixedCities;
  const plunderDaily = session.cityList.plunderDaily;
  const hero = useHeroPick();
  const selected = world.selected;
  const detailRaw = world.detail;
  const accountId = session.account?.accountId ?? null;
  const [troops, setTroops] = useState<TroopInput>({});
  const [act, setAct] = useState<Act | null>(null);
  const [busy, setBusy] = useState(false);
  const now = useNow(true);

  // 切换选中地块时清空编队与页签（任务重置为缺省）
  useEffect(() => {
    setTroops({});
    setAct(null);
  }, [selected?.x, selected?.y]);

  const candidates = useMemo(
    () => (selected ? interceptCandidates(session.moving.targets, selected.x, selected.y, now) : []),
    [session.moving.targets, selected, now],
  );

  if (!selected || !city) {
    return null;
  }
  const { x, y } = selected;
  // 迷雾（AISLG-224 复核）：窗口里没有这一格（且没有详情）即未探索：只给派斥候 / 盲打入口，不显示任何地块信息
  const win = world.window;
  const inWindow = win !== null && x >= win.x && x < win.x + win.w && y >= win.y && y < win.y + win.h;
  const unknownCell = detailRaw === null && inWindow && win !== null && !win.tiles.some((tile) => tile.x === x && tile.y === y);
  const detail = detailRaw ?? (unknownCell ? unknownDetailAt(x, y) : null);
  const isOwn = detail !== null && detail.owner !== null && detail.owner.accountId === accountId;
  // 固定城池（AISLG-316）：本格是不是本季 50 座之一；普通随机 NPC 城独立计入分城名额
  const fixed = fixedCityAt(fixedCities, x, y);
  const fixedOwn = fixed !== null && isOwnFixedCity(fixed, accountId);
  const fixedHolding = fixedCities.length > 0 ? { mine: mineFixedCityCount(fixedCities, accountId), total: fixedCities.length } : null;
  // 旧名城与特殊 NPC 保留原限制；固定城及普通随机城可占。
  const npcOccupiable = detail !== null && canOccupyNpc(detail.kind, detail.famous !== null, fixed, detail.cityOccupy?.kind === 'special' || !!detail.faction);
  const plunderOnly = detail?.kind === 'npc_city' && !npcOccupiable;
  // 迁城选点（v91）：只有无归属、无营地的空野地才能迁入
  const isEmptyWilderness = !unknownCell && detail !== null && detail.x === x && detail.y === y && detail.kind === 'wilderness' && !detail.faction?.isLair && detail.owner === null && detail.camp === null;
  const isOwnCity = detail?.kind === 'city' && isOwn;
  /** 调兵 / 运输目标：本账号的分城（非出发主城） */
  const transferable = isOwnCity && detail?.owner?.cityId !== city.id;
  /** 盟友的城池 / 野地（AISLG-182 / F2）：攻击类操作禁用并说明原因 */
  const allyBlocked =
    detail?.owner?.relation === 'ally' || detail?.owner?.relation === 'friendly' || detail?.owner?.ally === true;
  /** 有联盟才能打标记（AISLG-184 / F2） */
  const inAlliance = session.alliance.state?.alliance != null;
  const isRallyManager =
    session.alliance.state?.myRole === 'leader' || session.alliance.state?.myRole === 'vice';
  const canRallyTarget =
    isRallyManager &&
    !unknownCell &&
    !allyBlocked &&
    detail !== null &&
    ((detail.kind === 'city' && detail.owner !== null && !isOwn && detail.durability != null) ||
      detail.kind === 'npc_city' ||
      (detail.faction?.isLair && !detail.faction.destroyed));
  const rallyAllowOccupy =
    detail !== null &&
    !detail.faction?.isLair &&
    ((detail.kind === 'city' && detail.durability != null) ||
      (detail.kind === 'npc_city' && npcOccupiable));

  const acts: Act[] = [];
  if (detail) {
    if (candidates.length > 0) {
      acts.push('intercept');
    }
    if (detail.kind === 'npc_city') {
      // 普通城及固定城可占领，名额与资格在表单中显示
      acts.push('plunder', ...(npcOccupiable ? (['occupy'] as const) : []), 'scout');
    } else if (detail.faction?.isLair) {
      // 老巢（AISLG-241）：只能进攻和侦察，废墟什么都不能做
      if (!detail.faction.destroyed) {
        acts.push('plunder', 'scout');
      }
    } else if (detail.kind === 'wilderness') {
      if (detail.owner === null) {
        acts.push(...(detail.camp ? (['clear', 'scout'] as const) : (['plunder', 'occupy', 'scout'] as const)));
      } else if (isOwn) {
        acts.push('reinforce', 'recall');
      } else {
        // 他人占领的野地（v39 AISLG-123）：只能抢占，不能掠夺
        acts.push('occupy', 'scout');
      }
    } else if (isOwnCity) {
      if (transferable) {
        acts.push('transfer', 'transport');
      }
      // v86（AISLG-211）：自己的城可以施欺敌（草木皆兵 / 空城计）
      acts.push('stratagem');
    } else if (detail.kind === 'city' && detail.owner !== null) {
      // v74（AISLG-194）：盟友的城只能协防（掠夺 / 占领 / 侦察在 ATTACK_ACTS 里禁用）
      if (allyBlocked) {
        // 解除友好的冷却期内 relation 仍为 friendly，但不能协防（v95，AISLG-226）：以服务端给出的 canAssist 为准
        if (detail.owner.canAssist) {
          acts.push('assist');
        }
      } else {
        // 他人玩家城（v38 AISLG-122）：可掠夺；分城（v40 AISLG-124，城防值非 null）另可攻占，主城不可占
        acts.push(...(detail.durability != null ? (['plunder', 'occupy', 'scout'] as const) : (['plunder', 'scout'] as const)));
      }
      // v86（AISLG-211）：敌方玩家的城可以施攻心三计与蛛丝马迹（同盟 / 友盟会被服务端拒绝）
      acts.push('stratagem');
    } else {
      acts.push('scout');
    }
    if (canRallyTarget) {
      acts.push('rally');
    }
    if (inAlliance) {
      acts.push('mark');
    }
  }
  const current: Act | null = act && acts.includes(act) ? act : (acts[0] ?? null);
  const blockedNow = allyBlocked && current !== null && ATTACK_ACTS.includes(current);
  // v86（AISLG-211）：本城中了十面埋伏时派不出兵（服务端返回 CITY_AMBUSHED，这里先置灰并显示剩余）
  const ambushLeft = remainingSeconds(city.stratagems?.ambushedUntil ?? null, now);
  // v111（AISLG-259）：名城任期轮换——已有名城（每账号 1 座）与到期封禁都在占城前提示（权威判定在服务端）
  // AISLG-316：固定城不走旧名城限制，不弹「已占名城」提示
  const famousLimitHint =
    detail !== null && (detail.cityOccupy?.kind === 'legacy' || detail.famousExpiresAt) && fixed === null && branch !== null && branch.famousCount >= branch.famousLimit
      ? CITY_COPY.famous.tenureLimitRow(branch.famousCount, branch.famousLimit)
      : null;
  const famousBannedUntil =
    detail?.bannedUntil && Date.parse(detail.bannedUntil) > now ? formatClock(detail.bannedUntil) : null;
  const famousBanHint = famousBannedUntil ? CITY_COPY.famous.bannedRow(famousBannedUntil) : null;
  const ambushBlocked = ambushLeft > 0 && current !== null && DISPATCH_ACTS.includes(current);

  const ctx: TargetCtx = {
    world,
    city,
    x,
    y,
    detail,
    origin: marchOrigin,
    branch,
    fixed,
    plunderDaily,
    hero,
    now,
    troops,
    setTroops,
    busy,
    run: async (action) => {
      if (busy) {
        return;
      }
      setBusy(true);
      try {
        await action();
      } finally {
        setBusy(false);
      }
    },
  };

  return (
    <DeployContext.Provider value={city.deploy}>
      <div role="世界地图详情区" className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden">
        <MoveCityPickAction x={x} y={y} empty={isEmptyWilderness} />
        {unknownCell ? (
          <div role="世界地图-迷雾目标-头部" className="flex shrink-0 items-start gap-2">
            <p role="世界地图-迷雾目标" className="min-w-0 flex-1 text-[12px] text-warn">
              {copy.EXTRA_MAP.fog.unknownNotice(x, y)}
            </p>
            <TargetCloseButton onClose={world.deselectTile} />
          </div>
        ) : (
        <TargetHeader
          world={world}
          city={city}
          x={x}
          y={y}
          detail={detail}
          origin={marchOrigin}
          branch={branch}
          fixed={fixed}
          fixedOwn={fixedOwn}
          fixedHolding={fixedHolding}
          now={now}
          mover={candidates[0]?.target.kind ?? null}
          isOwnCity={isOwnCity}
          onClose={world.deselectTile}
        />
        )}
        {unknownCell ? null : <TargetChatActions x={x} y={y} detail={detail} accountId={accountId} />}
        {detail?.assists && detail.assists.length > 0 ? (
          <div role="选中详情-协防列表" className="flex max-h-[4.5rem] shrink-0 flex-col gap-0.5 overflow-hidden rounded border border-line-soft bg-panel-2 px-2 py-1">
            <span className="text-[11px] font-semibold text-faint" title={DEFENSE_COPY.assist.capHint(5)}>
              {DEFENSE_COPY.assist.inTitle} · {detail.assists.length}
            </span>
            {detail.assists.slice(0, 2).map((item) => (
              <span key={item.id} role="选中详情-协防条目" className="truncate text-[11px] text-dim" title={DEFENSE_COPY.assist.inLine(item.username, tName(item.fromCityName))}>
                {DEFENSE_COPY.assist.inLine(item.username, tName(item.fromCityName))} · {assistTroops(item)}
              </span>
            ))}
          </div>
        ) : null}
        {inAlliance ? <TargetMarkNote x={x} y={y} marks={session.allianceMarks} myId={accountId} now={now} /> : null}
        {/* 望楼（v97，AISLG-232）：自己的野地可建造 / 升级，别人的只显示等级与视野 */}
        {detail && world.window?.fogEnabled !== undefined ? (
          <WatchtowerNote
            detail={detail}
            city={city}
            isOwn={isOwn}
            fogEnabled={world.window.fogEnabled !== false}
            busy={busy}
            now={now}
            onBuild={() => {
              void ctx.run(() => world.buildFacility(x, y));
            }}
          />
        ) : null}
        {world.error ? (
          <p role="世界地图详情区-错误" className="line-clamp-2 shrink-0 text-[12px] text-warn" title={world.error}>
            {world.error}
          </p>
        ) : null}
        {detail && acts.length > 0 && current ? (
          <>
            <div role="选中详情-操作类型" className="flex shrink-0 flex-wrap gap-1">
              {acts.map((item) => {
                const blocked = allyBlocked && ATTACK_ACTS.includes(item);
                return (
                  <button
                    key={item}
                    type="button"
                    role={`选中详情-操作-${item === 'mark' ? ALLIANCE_COPY_ZH.marks.formTitle : item === 'rally' ? ALLIANCE_COPY_ZH.rally.tabAction : TARGET_COPY_ZH.actions[item]}`}
                    aria-pressed={item === current}
                    disabled={blocked}
                    title={blocked ? ALLIANCE_COPY.ally.blockedShort : undefined}
                    onClick={() => setAct(item)}
                    className={`cursor-pointer rounded border px-2.5 py-0.5 text-[12px] disabled:cursor-not-allowed disabled:opacity-40 ${
                      item === current ? 'border-accent bg-accent-soft text-accent' : 'border-line text-dim hover:text-fg'
                    }`}
                  >
                    {item === 'mark'
                      ? ALLIANCE_COPY.marks.formTitle
                      : item === 'rally'
                        ? ALLIANCE_COPY.rally.tabAction
                        : item === 'plunder' && detail.faction?.isLair
                        ? copy.EXTRA_MAP.faction.lairAttack
                        : TARGET_COPY.actions[item]}
                  </button>
                );
              })}
            </div>
            {blockedNow ? (
              <p role="选中详情-盟友提示" className="text-[12px] leading-relaxed text-st-online">
                {ALLIANCE_COPY.ally.blocked}
              </p>
            ) : null}
            {/* 旧名城及特殊 NPC 仍只能掠夺 */}
            {plunderOnly ? (
              <p role="选中详情-普通NPC提示" className="text-[12px] leading-relaxed text-dim">
                {copy.EXTRA_MAP.fixedCity.plunderOnly}
              </p>
            ) : null}
            {detail?.kind === 'city' && allyBlocked && detail.owner && !detail.owner.canAssist ? (
              <p role="世界地图详情区-协防冷却提示" className="text-[12px] leading-relaxed text-warn">
                {ALLIANCE_COPY.diplomacy.assistCooldown}
              </p>
            ) : null}
            {ambushLeft > 0 ? (
              <p role="选中详情-十面埋伏提示" className="text-[12px] leading-relaxed text-warn">
                {copy.STRATAGEM_COPY.city.ambushed(formatDurationText(ambushLeft))}
              </p>
            ) : null}
            {/* 名城名额与到期封禁（v111，AISLG-259）：占城前就提示「已占名城 / 封禁到某时」，与 AISLG-154 的分城名额提示合并 */}
            {current === 'occupy' && famousLimitHint ? (
              <p role="选中详情-名城名额提示" className="text-[12px] leading-relaxed text-warn">
                {famousLimitHint}
              </p>
            ) : null}
            {current === 'occupy' && famousBanHint ? (
              <p role="选中详情-名城封禁提示" className="text-[12px] leading-relaxed text-warn">
                {famousBanHint}
              </p>
            ) : null}
            {detail?.owner?.relation === 'hostile' ? (
              <p role="选中详情-敌对提示" className="text-[12px] leading-relaxed text-st-error">
                {ALLIANCE_COPY.diplomacy.hostiles}
              </p>
            ) : null}
            {current === 'stratagem' ? (
              <StratagemEntry
                role="选中详情-施计入口"
                label={isOwnCity ? copy.STRATAGEM_COPY.entry.castOnCity : copy.STRATAGEM_COPY.entry.castOnPlayer}
                target={{
                  cityId: detail?.owner?.cityId ?? undefined,
                  label: `${detail?.owner?.cityName ?? ''}（${x},${y}）`,
                  only: isOwnCity
                    ? ['phantom_army', 'empty_fort']
                    : ['burn_granary', 'loot_fire', 'ambush_all_sides', 'spy_trail'],
                }}
                className="btn px-3"
              />
            ) : null}
            {!blockedNow && current === 'scout' ? <ScoutForm key={`${x},${y}`} ctx={ctx} /> : null}
            {!blockedNow && !ambushBlocked && current === 'intercept' ? <InterceptForm ctx={ctx} candidates={candidates} onPickCell={world.selectTile} /> : null}
            {!blockedNow && !ambushBlocked && current === 'transport' ? <TransportForm key={`${x},${y}`} ctx={ctx} /> : null}
            {!blockedNow && current === 'recall' ? <RecallForm key={`${x},${y}`} ctx={ctx} /> : null}
            {!blockedNow && current === 'rally' ? (
              <RallyCreateForm
                key={`rally-${x},${y}`}
                x={x}
                y={y}
                allowOccupy={rallyAllowOccupy}
                cities={session.cityList.cities}
                defaultCityId={city.id}
                rallies={session.allianceRallies}
                onCreated={() => {
                  session.allianceRallies.setOpenOnTab(true);
                  session.alliance.openPanel();
                }}
              />
            ) : null}
            {!blockedNow && current === 'mark' ? (
              <MarkForm
                key={`${x},${y}`}
                x={x}
                y={y}
                marks={session.allianceMarks}
                hasMark={session.allianceMarks.marks.some((item) => item.x === x && item.y === y && Date.parse(item.expiresAt) > now)}
              />
            ) : null}
            {!blockedNow && !ambushBlocked && (current === 'plunder' || current === 'occupy' || current === 'clear' || current === 'reinforce' || current === 'transfer' || current === 'assist') ? (
              <MarchForm ctx={ctx} act={current} />
            ) : null}
          </>
        ) : detail ? (
          <p className="text-[12px] text-faint">{isOwnCity ? TARGET_COPY.ownCityHere : TARGET_COPY.noOps}</p>
        ) : null}
      </div>
    </DeployContext.Provider>
  );
}


/** 协防编成的紧凑写法（兵种简称 + 数量） */
function assistTroops(view: AssistView): string {
  const { TROOP_LABEL } = getCopy();
  return TROOP_KINDS.filter((kind) => (view.troops[kind] ?? 0) > 0)
    .map((kind) => `${TROOP_LABEL[kind].short}${view.troops[kind]}`)
    .join(' ') || '—';
}
