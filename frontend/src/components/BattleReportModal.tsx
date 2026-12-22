/** 战报详情弹窗（v13）：双方编成损益对比、输出占比、伤害走势图与逐回合明细。
 *  打开入口收敛在 state/battleReportModal（useBattleReportModal().openBattleReport），
 *  本组件只负责把一份 BattleReportView 渲染成弹窗，可在任意功能块里调出。
 *  视角规则（协议约定）：attacker/defender 字段是绝对攻守身份，「我方 / 敌方」按
 *  report.role 选边；roundLog 的攻/守数值在展示前统一换算成我方/敌方。
 */

import { useState } from 'react';
import { Modal } from './ui/Modal';
import { TROOP_KINDS, type ArmyCounts, type BattleReportView, type BattleSideView } from '../api/protocol';
import { formatReportTime } from '../api/mapping';
import { cargoText } from '../api/mapping-world';
// role 定位值取静态中文文案源（AISLG-137 约定：role 不随界面语言变）
import { TROOP_LABEL as TROOP_LABEL_ZH } from '../copy';
import { getCopy, useCopy } from '../i18n/bundle';
import { tName } from '../i18n/names';
import { BattleRoundChart } from './BattleRoundChart';
import { combatText, specialtyName } from '../copy-combat';

interface BattleReportModalProps {
  report: BattleReportView;
  onClose: () => void;
  /** 有值时标题栏显示「分享」（AISLG-138：把本场战报放进聊天输入框） */
  onShare?: () => void;
  /** 有值时坐标旁显示「定位」（AISLG-203：调用方负责关弹窗并跳到地图）；剧本战场战报不显示 */
  onLocate?: (x: number, y: number) => void;
}

function totalOf(army: ArmyCounts): number {
  return TROOP_KINDS.reduce((sum, kind) => sum + army[kind], 0);
}

/** 战斗类别的界面名称（战报弹窗标题与聊天里的战报卡片共用） */
export function battleKindTitle(kind: BattleReportView['kind']): string {
  const { COPY, MOVING_COPY, YT_COPY, BATTLEFIELD_COPY, EXTRA_MAP } = getCopy();
  if (kind === 'intercept') {
    return MOVING_COPY.report.kind;
  }
  if (kind === 'faction_lair') {
    // v101（AISLG-241）：打老巢的战报
    return EXTRA_MAP.faction.reportKind;
  }
  if (kind === 'yellow_turban') {
    return YT_COPY.report.kind;
  }
  if (kind === 'battlefield') {
    return BATTLEFIELD_COPY.reportKind;
  }
  if (kind === 'wilderness') {
    return COPY.battleReport.kindWilderness;
  }
  if (kind === 'city_raid') {
    return COPY.battleReport.kindCityRaid;
  }
  if (kind === 'pvp_raid') {
    return COPY.battleReport.kindPvpRaid;
  }
  if (kind === 'pvp_wilderness') {
    return COPY.battleReport.kindPvpWilderness;
  }
  if (kind === 'pvp_conquest') {
    return COPY.battleReport.kindPvpConquest;
  }
  return kind === 'npc_city' ? COPY.battleReport.kindNpcCity : COPY.battleReport.kindNpcRaid;
}

function kindTitle(report: BattleReportView): string {
  return battleKindTitle(report.kind);
}

function endReasonText(report: BattleReportView): string {
  const { COPY, MOVING_COPY } = getCopy();
  if (report.endReason === 'no_contact') {
    // 截击未接战（v28 AISLG-78）：扑空 / 目标消失
    return report.contact === 'gone' ? MOVING_COPY.report.endNoContactGone : MOVING_COPY.report.endNoContactMissed;
  }
  if (report.endReason === 'defender_wiped') {
    return COPY.battleReport.endWiped;
  }
  return report.endReason === 'attacker_wiped' ? COPY.battleReport.endAttackerWiped : COPY.battleReport.endRoundLimit;
}

/** 一方编成卡片：初始 → 幸存的兵种行（条形为幸存 / 损失占比），底部合计与总输出 */
function SideCard({ side, roleTag, mine, attacker }: { side: BattleSideView; roleTag: string; mine: boolean; attacker: boolean }) {
  const copy = useCopy();
  const { COPY, HERO_COPY, TROOP_LABEL } = copy;
  const rows = TROOP_KINDS.filter((kind) => side.troops[kind] > 0);
  const lossesTotal = totalOf(side.losses);
  const survivorsTotal = totalOf(side.survivors);
  const barTone = mine ? 'bg-accent' : 'bg-warn';
  // v85（AISLG-212）：伤兵进池、被胜方抓走、胜方抓到的俘虏（历史战报缺省视为无）
  const woundedTotal = side.wounded ? totalOf(side.wounded) : 0;
  const capturedTotal = side.captured ? totalOf(side.captured) : 0;
  const captivesTotal = side.captives ? totalOf(side.captives) : 0;
  const poolParts: string[] = [];
  if (woundedTotal > 0) {
    poolParts.push(COPY.battleReport.poolWounded(woundedTotal));
  }
  if (capturedTotal > 0) {
    poolParts.push(COPY.battleReport.poolCaptured(capturedTotal));
  }
  if (captivesTotal > 0) {
    poolParts.push(COPY.battleReport.poolCaptives(captivesTotal));
  }
  return (
    <div role={mine ? '战报弹窗-我方卡片' : '战报弹窗-敌方卡片'} className="flex min-w-0 flex-col gap-1">
      <p className="flex items-baseline gap-1.5">
        <span className={`tag ${mine ? '' : 'actor-system'}`}>{mine ? COPY.battleReport.sideMine : COPY.battleReport.sideEnemy} · {roleTag}</span>
        <span className="truncate text-sm font-semibold">{tName(side.name)}</span>
      </p>
      {rows.length === 0 ? (
        <p className="text-[12px] text-faint">{COPY.battleReport.noTroops}</p>
      ) : (
        rows.map((kind) => {
          const initial = side.troops[kind];
          const survived = side.survivors[kind];
          const lost = side.losses[kind];
          return (
            <div key={kind} role={`战报弹窗-兵种行-${TROOP_LABEL_ZH[kind].short}`} className="grid grid-cols-[3.5rem_minmax(0,1fr)_auto] items-center gap-1.5 leading-tight">
              <span className="text-[12px] text-dim">{TROOP_LABEL[kind].name}</span>
              <span className="flex h-[5px] overflow-hidden rounded bg-line">
                <i className={`block h-full ${barTone}`} style={{ width: `${(survived / initial) * 100}%` }} />
                <i className="block h-full bg-warn/50" style={{ width: `${(lost / initial) * 100}%` }} />
              </span>
              <span className="font-mono text-[12px] text-dim">
                {initial} → {survived}
                {lost > 0 ? <span className="text-warn"> −{lost}</span> : null}
              </span>
            </div>
          );
        })
      )}
      {side.hero ? (
        <p role={mine ? '战报弹窗-我方将领' : '战报弹窗-敌方将领'} className="text-[12px] text-accent">
          {(attacker ? HERO_COPY.report.attackerHero : HERO_COPY.report.defenderHero)(
            tName(side.hero.name), side.hero.lead, side.hero.force, side.hero.wit, side.hero.atkPercent, side.hero.defPercent,
          )}
          {side.hero.specialty ? ` · ${specialtyName(side.hero.specialty)} (${Math.round((side.hero.specialtyScale ?? 1) * 100)}%)` : ''}
          {side.hero.uniqueSkillTriggered ? combatText(' · 专属特技已触发（条件部分生效）', ' · unique skill triggered') : ''}
        </p>
      ) : null}
      {side.units > 0 ? (
        <p
          role={mine ? '战报弹窗-我方射程' : '战报弹窗-敌方射程'}
          title={COPY.battleReport.rangeTip}
          className="font-mono text-[12px] text-faint"
        >
          {COPY.battleReport.rangeLine(side.maxRange, side.rangedUnits)}
        </p>
      ) : null}
      <p className="mt-auto flex items-baseline justify-between border-t border-line-soft pt-1.5 font-mono text-[12px] text-dim">
        <span>
          {COPY.battleReport.statSurvivors} {survivorsTotal}
          <span className="text-warn"> −{lossesTotal}</span>
        </span>
        <span>
          {COPY.battleReport.statDamage} <span className={mine ? 'text-accent' : 'text-warn'}>{Math.round(side.damage)}</span>
        </span>
      </p>
      {/* v85（AISLG-212）：伤兵 / 被俘 / 俘虏（仅非零时显示；阵亡 = 损失 − 伤兵 − 被俘） */}
      {poolParts.length > 0 ? (
        <p role={mine ? '战报弹窗-我方池子' : '战报弹窗-敌方池子'} className="font-mono text-[11.5px] leading-tight text-faint">
          {poolParts.join(' · ')}
        </p>
      ) : null}
    </div>
  );
}

/** 逐回合明细每页格数（8 列 × 2 行）：长战报分页，不出滚动条 */
const ROUNDS_PER_PAGE = 16;

export function BattleReportModal({ report, onClose, onShare, onLocate }: BattleReportModalProps) {
  const copy = useCopy();
  const { COPY, DEFENSE_COPY, EXTRA_PANEL, CHAT_COPY, PLUNDER_DAILY_COPY, TROOP_LABEL } = copy;
  const [view, setView] = useState<'chart' | 'rounds'>('chart');
  const [roundPage, setRoundPage] = useState(0);
  const mineIsAttacker = report.role === 'attacker';
  const mySide = mineIsAttacker ? report.attacker : report.defender;
  const enemySide = mineIsAttacker ? report.defender : report.attacker;
  const damageTotal = mySide.damage + enemySide.damage;
  const myDamagePct = damageTotal > 0 ? (mySide.damage / damageTotal) * 100 : 50;
  // 回合耗尽时攻方幸存者在返程行军中（协议约定：到达后才入城），给一句提示
  const showReturnNote = report.endReason === 'round_limit' && mineIsAttacker && totalOf(mySide.survivors) > 0;
  const roundPages = Math.max(1, Math.ceil(report.roundLog.length / ROUNDS_PER_PAGE));
  const page = Math.min(roundPage, roundPages - 1);
  // v118（AISLG-270；v122 起野地与 NPC 城共用）：掠夺收益打折与「仓库已满作废」的资源（缺省 = 全额 / 没作废）
  const lootPercent = report.lootPercent ?? 100;
  const wastedText = cargoText(report.wasted);
  const conquestLootText = report.kind === 'pvp_conquest' ? cargoText(report.loot) : '';
  const result =
    report.endReason === 'no_contact'
      ? report.contact === 'gone'
        ? EXTRA_PANEL.battleReport.resultTargetGone
        : EXTRA_PANEL.battleReport.resultMissed
      : report.won
        ? COPY.battleReport.resultWon
        : COPY.battleReport.resultLost;

  return (
    <Modal
      role="战报弹窗"
      accent={report.won ? 'gold' : 'warn'}
      onClose={onClose}
      title={
        <>
          <span className="tag mr-2">{kindTitle(report)}</span>
          {tName(mySide.name)}
          <span className="mx-1.5 font-mono text-[12px] font-normal text-faint">{COPY.battleReport.versus}</span>
          {tName(enemySide.name)}
        </>
      }
      headExtra={
        <>
        {onShare ? (
          <button
            type="button"
            role="战报弹窗-分享按钮"
            onClick={onShare}
            className="shrink-0 cursor-pointer rounded border border-line px-2 py-0.5 text-[12px] text-dim hover:border-accent hover:text-accent"
          >
            {CHAT_COPY.share.report}
          </button>
        ) : null}
        <span
          role="战报弹窗-胜负徽章"
          className={`shrink-0 rounded border px-2 py-0.5 text-[14px] font-bold tracking-[0.25em] ${report.won ? 'border-gold bg-gold/10 text-gold' : 'border-warn bg-warn/10 text-warn'}`}
        >
          {result}
        </span>
        </>
      }
    >
      <p role="战报弹窗-头部" className="truncate font-mono text-[12px] text-faint">
        {COPY.battleReport.location(report.x, report.y)}
        {onLocate && report.kind !== 'battlefield' ? (
          <button
            type="button"
            role="战报弹窗-定位"
            onClick={() => onLocate(report.x, report.y)}
            className="ml-1.5 cursor-pointer rounded border border-line px-1.5 align-middle text-[11px] text-dim hover:border-accent hover:text-accent"
          >
            {COPY.battleReport.locate}
          </button>
        ) : null}
        {' · '}{COPY.battleReport.idBadge(report.id)} · {formatReportTime(report.createdAt)} · {COPY.battleReport.roundsMeta(report.rounds)} · {endReasonText(report)}
        {report.wallDefensePercent > 0 ? <span className="text-dim"> · {COPY.battleReport.wallBadge(report.wallDefensePercent)}</span> : null}
        {lootPercent < 100 ? (
          <span role="战报弹窗-掠夺收益" className="text-warn"> · {PLUNDER_DAILY_COPY.yieldBadge(lootPercent)}</span>
        ) : null}
        {report.wallBreak ? (
          <span role="战报弹窗-冲车破墙" className="text-gold"> · {DEFENSE_COPY.report.wallBreak(report.wallBreak.from, report.wallBreak.to)}</span>
        ) : null}
        {(report.towerDamage ?? 0) > 0 ? (
          <span role="战报弹窗-箭塔伤害" className="text-gold"> · {DEFENSE_COPY.report.towerDamage(report.towerDamage ?? 0)}</span>
        ) : null}
        {report.defenses && report.defenses.length > 0 ? (
          <span role="战报弹窗-城防器械" className="text-gold">
            {' · '}
            {report.defenses.map((use) => DEFENSE_COPY.report.defenseUse(DEFENSE_COPY.names[use.kind], use.used, use.killed)).join(' / ')}
          </span>
        ) : null}
      </p>

      {wastedText !== '' ? (
        <p
          role="战报弹窗-仓库满作废"
          className="shrink-0 rounded border border-warn bg-warn/10 px-2.5 py-1 text-[12px] text-warn"
        >
          {PLUNDER_DAILY_COPY.wasted(wastedText)}
        </p>
      ) : null}

      {report.protectedUntil ? (
        <p role="战报弹窗-城池保护" className="shrink-0 rounded border border-line-soft bg-panel-2 px-2.5 py-1 text-[12px] text-dim">
          {COPY.battleReport.conquestProtectedUntil(formatReportTime(report.protectedUntil))}
        </p>
      ) : null}

      {conquestLootText !== '' ? (
        <p role="战报弹窗-阶段掠夺" className="shrink-0 rounded border border-line-soft bg-panel-2 px-2.5 py-1 text-[12px] text-gold">
          {COPY.battleReport.conquestLoot(conquestLootText)}
        </p>
      ) : null}

      {report.pvpMerit || report.pvpMeritCapped ? (
        <p
          role="战报弹窗-战功"
          className="shrink-0 rounded border border-line-soft bg-panel-2 px-2.5 py-1 text-[12px] text-gold"
        >
          {report.pvpMerit ? COPY.battleReport.meritGained(report.pvpMerit) : COPY.battleReport.meritCapped}
        </p>
      ) : null}

      {report.assistLosses ? (
        <p role="战报弹窗-协防损失" className="shrink-0 rounded border border-line-soft bg-panel-2 px-2.5 py-1 text-[12px] text-dim">
          {DEFENSE_COPY.report.assistLosses(
            TROOP_KINDS.filter((kind) => (report.assistLosses?.[kind] ?? 0) > 0)
              .map((kind) => `${TROOP_LABEL[kind].name}×${report.assistLosses?.[kind] ?? 0}`)
              .join(' · ') || '0',
          )}
        </p>
      ) : null}

      {report.comment ? (
        <div role="战报弹窗-Agent点评" className="shrink-0 rounded border border-accent-dim bg-accent-soft px-2.5 py-1">
          <p className="text-[11px] font-semibold text-accent">{COPY.battleReport.commentTitle}</p>
          <p className="line-clamp-2 text-[13px] text-fg" title={report.comment.text}>{report.comment.text}</p>
          <p className="font-mono text-[11px] text-faint">{COPY.battleReport.commentAt(formatReportTime(report.comment.updatedAt))}</p>
        </div>
      ) : null}

      <div role="战报弹窗-双方编成" className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-3">
        <SideCard side={mySide} roleTag={mineIsAttacker ? COPY.battleReport.roleAttacker : COPY.battleReport.roleDefender} mine attacker={mineIsAttacker} />
        <div role="战报弹窗-对阵分隔" className="flex flex-col items-center justify-center gap-1">
          <span className="w-px flex-1 bg-line-soft" />
          <span className="grid size-7 place-items-center rounded-full border border-line font-mono text-[11px] text-faint">{COPY.battleReport.versus}</span>
          <span className="w-px flex-1 bg-line-soft" />
        </div>
        <SideCard side={enemySide} roleTag={mineIsAttacker ? COPY.battleReport.roleDefender : COPY.battleReport.roleAttacker} mine={false} attacker={!mineIsAttacker} />
      </div>

      <div role="战报弹窗-输出占比" className="shrink-0">
        <div className="flex h-[6px] overflow-hidden rounded bg-line">
          <i className="block h-full bg-accent" style={{ width: `${myDamagePct}%` }} />
          <i className="block h-full bg-warn" style={{ width: `${100 - myDamagePct}%` }} />
        </div>
        <p className="mt-0.5 flex justify-between font-mono text-[11px] text-faint">
          <span>{COPY.battleReport.damageShareLabel}</span>
          <span>
            {Math.round(myDamagePct)}% / {Math.round(100 - myDamagePct)}%
          </span>
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {(
          [
            ['chart', COPY.battleReport.chartTitle],
            ['rounds', COPY.battleReport.roundsTitle(report.rounds)],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role={key === 'rounds' ? '战报弹窗-逐回合明细' : '战报弹窗-伤害走势'}
            aria-pressed={view === key}
            onClick={() => setView(key)}
            className={`cursor-pointer truncate rounded border px-2 py-0.5 text-[12px] ${view === key ? 'border-accent bg-accent-soft text-accent' : 'border-line text-dim hover:text-fg'}`}
          >
            {label}
          </button>
        ))}
        {view === 'rounds' && roundPages > 1 ? (
          <span className="ml-auto flex items-center gap-1.5 text-[11.5px] text-faint">
            <button type="button" disabled={page === 0} onClick={() => setRoundPage(page - 1)} className="grid h-5 w-5 cursor-pointer place-items-center rounded border border-line bg-panel-2 text-dim disabled:cursor-not-allowed disabled:opacity-40">‹</button>
            <span className="font-mono">{page + 1} / {roundPages}</span>
            <button type="button" disabled={page >= roundPages - 1} onClick={() => setRoundPage(page + 1)} className="grid h-5 w-5 cursor-pointer place-items-center rounded border border-line bg-panel-2 text-dim disabled:cursor-not-allowed disabled:opacity-40">›</button>
          </span>
        ) : null}
      </div>

      {view === 'chart' ? (
        <BattleRoundChart report={report} />
      ) : (
        <div className="grid grid-cols-[repeat(8,minmax(0,1fr))] gap-1">
          {report.roundLog.slice(page * ROUNDS_PER_PAGE, page * ROUNDS_PER_PAGE + ROUNDS_PER_PAGE).map((entry) => {
            const myDamage = mineIsAttacker ? entry.attackerDamage : entry.defenderDamage;
            const enemyDamage = mineIsAttacker ? entry.defenderDamage : entry.attackerDamage;
            const myKilled = mineIsAttacker ? entry.attackerKilled : entry.defenderKilled;
            const enemyKilled = mineIsAttacker ? entry.defenderKilled : entry.attackerKilled;
            return (
              <div
                key={entry.round}
                title={COPY.battleReport.roundChipTip(entry.round, myDamage, enemyDamage, myKilled, enemyKilled)}
                className="min-w-0 rounded border border-line-soft bg-panel-2 px-1.5 py-1 font-mono text-[11px]"
              >
                <p className="text-faint">R{entry.round}</p>
                <p className="truncate">
                  <span className="text-accent">{myDamage}</span>
                  <span className="text-faint"> / </span>
                  <span className="text-warn">{enemyDamage}</span>
                </p>
                <p className="truncate text-faint">{myKilled + enemyKilled > 0 ? COPY.battleReport.roundKilled(myKilled, enemyKilled) : '\u00a0'}</p>
              </div>
            );
          })}
        </div>
      )}

      {showReturnNote ? (
        <p role="战报弹窗-返程提示" className="shrink-0 text-[12px] text-faint">
          {COPY.battleReport.returnNote}
        </p>
      ) : null}
    </Modal>
  );
}
