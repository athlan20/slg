/** 武将卡片（v36 AISLG-114/115/116）：名字 / 名将标记 / 等级 / 当前状态（城内·出征·城守·重伤倒计时·欠饷）、
 *  统武智与满编加成 / 俸禄（一行截断，悬停看全文）、经验条，以及任命城守 / 撤任 / 解雇（二次确认）。
 *  状态与按钮预判与服务端一致，权威判定在服务端。行高固定（文本都截断），供分页列表量高。
 */

import { useState } from 'react';
import type { HeroView, TrainingTier } from '../api/protocol';
import { formatClock } from '../api/format';
import { getCopy, useCopy } from '../i18n/bundle';
import { tName } from '../i18n/names';
import { heroAtHome } from '../state/heroSession';
import { ChatShareButton } from './chat/ChatShareButton';
import {
  combatText, specialtyName, specialtyEffect, specialtyBonusText,
  uniqueSkillDetail, uniqueSkillName, uniqueSkillResidentText, uniqueSkillConditionText,
} from '../copy-combat';

const HERO_LEVEL_MAX = 40;
const TRAIN_TIERS: TrainingTier[] = [1, 2, 3];
const TRAIN_HOURS: Record<TrainingTier, number> = { 1: 1, 2: 4, 3: 12 };

interface HeroCardProps {
  hero: HeroView;
  /** 当前正在看的城 id（任命 / 撤任针对它） */
  currentCityId: string | null;
  /** 城 id → 城名（城守状态显示用） */
  cityNames: Record<string, string>;
  busy: boolean;
  now: number;
  onAssign: () => void;
  onRemoveGuard: () => void;
  onDismiss: () => void;
  /** 分享到聊天（AISLG-138）：有值时显示「分享武将」按钮 */
  onShare?: () => void;
  /** 加点 / 历练 / 赏赐 / 洗点（v54，AISLG-144） */
  onAllocate: (attr: 'lead' | 'force' | 'wit') => void;
  onTrain: (tier: TrainingTier) => void;
  /** 取消历练（v71，AISLG-190）：仅历练中显示按钮，武将立刻回家、不返还经验 */
  onCancelTrain: () => void;
  onGift: () => void;
  /** 赎回被俘名将（v94，AISLG-228）：仅被俘时显示 */
  onRansom: () => void;
  onReset: () => void;
  /** 施计（v86，AISLG-211）：打开了施计弹窗并带上这名武将 */
  onCastStratagem?: () => void;
}

function statusOf(hero: HeroView, cityNames: Record<string, string>, now: number): { text: string; tone: string } {
  const { EXTRA_PANEL, HERO_COPY } = getCopy();
  if (hero.captive) {
    return { text: HERO_COPY.card.statusCaptive(formatClock(hero.captive.capturedUntil)), tone: 'text-warn' };
  }
  if (hero.woundedUntil && Date.parse(hero.woundedUntil) > now) {
    return { text: HERO_COPY.card.statusWounded(formatClock(hero.woundedUntil)), tone: 'text-warn' };
  }
  if (hero.arrears) {
    return { text: HERO_COPY.card.statusArrears, tone: 'text-warn' };
  }
  if (hero.training) {
    return { text: HERO_COPY.card.statusTraining(formatClock(hero.training.endsAt)), tone: 'text-accent' };
  }
  if (hero.marchingMarchId) {
    return { text: HERO_COPY.card.statusMarching, tone: 'text-accent' };
  }
  if (hero.guardCityId) {
    // 城名可能是名城名，按码表翻译；查不到时给兜底短语
    return { text: HERO_COPY.card.statusGuard(tName(cityNames[hero.guardCityId] ?? EXTRA_PANEL.heroCard.cityFallback)), tone: 'text-ok' };
  }
  return { text: HERO_COPY.card.statusIdle, tone: 'text-faint' };
}

const smallBtn = 'cursor-pointer rounded border px-1.5 text-[11.5px] disabled:cursor-not-allowed disabled:opacity-40';

export function HeroCard({
  hero,
  currentCityId,
  cityNames,
  busy,
  now,
  onAssign,
  onRemoveGuard,
  onDismiss,
  onShare,
  onAllocate,
  onTrain,
  onCancelTrain,
  onGift,
  onRansom,
  onReset,
  onCastStratagem,
}: HeroCardProps) {
  const copy = useCopy();
  const { HERO_COPY, CHAT_COPY, STRATAGEM_COPY } = copy;
  const [confirming, setConfirming] = useState(false);
  const [confirmingRansom, setConfirmingRansom] = useState(false);
  const status = statusOf(hero, cityNames, now);
  const guardsHere = currentCityId !== null && hero.guardCityId === currentCityId;
  const canAssign = !guardsHere && !hero.marchingMarchId && !hero.training && !hero.captive && currentCityId !== null;
  // v94（AISLG-228）：忠诚度 30 及以下标红并提示；被俘时只显示赎回入口
  const loyaltyLow = hero.loyalty !== null && hero.loyalty <= 30;
  const atHome = heroAtHome(hero);
  const growth = HERO_COPY.growth;
  // expNext 是距下一级还差多少，本级总需求 = 已有经验 + 还差的；满级时为 0
  const expNeed = hero.expNext > 0 ? hero.exp + hero.expNext : 0;
  const expPercent = expNeed > 0 ? Math.min(100, Math.round((hero.exp / expNeed) * 100)) : 100;
  const detail = [
    HERO_COPY.card.attrs(hero.lead, hero.force, hero.wit),
    HERO_COPY.card.bonus(hero.bonus.atkPercent, hero.bonus.defPercent, hero.bonus.leadCap),
    HERO_COPY.card.salary(hero.salaryPerHour),
    HERO_COPY.card.guardProd(hero.guardProductionPercent),
  ].join(' · ');

  return (
    <div
      role={`武将面板-武将-${hero.name}`}
      className={`flex min-w-0 flex-col gap-0.5 rounded-[5px] border bg-panel-2 px-2 py-1 ${hero.famous ? 'border-gold/50' : 'border-line-soft'}`}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="min-w-0 truncate text-[13px] font-semibold">
          {tName(hero.name)}
          {hero.famous ? (
            <span role="武将面板-名将标记" className="ml-1.5 rounded border border-gold px-1 text-[10.5px] font-normal text-gold">
              {HERO_COPY.card.famousTag}
            </span>
          ) : null}
          <span className="ml-1.5 font-mono text-[11.5px] font-normal text-accent">{HERO_COPY.card.level(hero.level, HERO_LEVEL_MAX)}</span>
          {hero.loyalty !== null ? (
            <span
              role="武将面板-忠诚度"
              className={`ml-1.5 font-mono text-[11.5px] font-normal ${loyaltyLow ? 'font-semibold text-warn' : 'text-dim'}`}
              title={loyaltyLow ? HERO_COPY.card.loyaltyLow : undefined}
            >
              {HERO_COPY.card.loyalty(hero.loyalty)}
              {loyaltyLow ? <span role="武将面板-忠诚度提示" className="ml-1">{HERO_COPY.card.loyaltyLow}</span> : null}
            </span>
          ) : null}
          {hero.captive ? (
            <span role="武将面板-被俘标记" className="ml-1.5 rounded border border-warn px-1 text-[10.5px] font-normal text-warn">
              {HERO_COPY.card.captiveTag}
            </span>
          ) : null}
        </span>
        <span role="武将面板-状态" className={`shrink-0 truncate text-[11.5px] ${status.tone}`} title={status.text}>
          {status.text}
        </span>
      </div>

      <p role="武将面板-属性" className="truncate font-mono text-[11.5px] text-dim" title={detail}>
        {detail}
      </p>

      {hero.uniqueSkill ? (
        <p role="武将详情-专属特技" className="text-[11px] leading-snug text-gold" title={uniqueSkillDetail(hero.uniqueSkill)}>
          <b>{uniqueSkillName(hero.uniqueSkill)}</b>
          {' · '}{uniqueSkillResidentText(hero.uniqueSkill)}
          {' · '}{uniqueSkillConditionText(hero.uniqueSkill)}
        </p>
      ) : null}

      {hero.captive ? (
        <div role="武将面板-被俘" className="flex items-center justify-between gap-2 text-[11.5px]">
          <span role="武将面板-被俘时限" className="min-w-0 truncate text-warn" title={HERO_COPY.card.ransomHint}>
            {HERO_COPY.card.statusCaptive(formatClock(hero.captive.capturedUntil))}
          </span>
          {confirmingRansom ? (
            <span role="武将面板-赎回确认" className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                role="武将面板-确认赎回按钮"
                disabled={busy}
                title={HERO_COPY.card.ransomHint}
                onClick={() => {
                  setConfirmingRansom(false);
                  onRansom();
                }}
                className={`${smallBtn} border-warn text-warn disabled:border-line disabled:text-faint`}
              >
                {HERO_COPY.card.ransomConfirm(hero.captive.ransomGold)}
              </button>
              <button type="button" role="武将面板-取消赎回按钮" onClick={() => setConfirmingRansom(false)} className={smallBtn}>
                {HERO_COPY.card.ransomCancel}
              </button>
            </span>
          ) : (
            <button
              type="button"
              role="武将面板-赎回按钮"
              disabled={busy}
              title={HERO_COPY.card.ransomHint}
              onClick={() => setConfirmingRansom(true)}
              className={`${smallBtn} shrink-0 border-warn text-warn disabled:border-line disabled:text-faint`}
            >
              {HERO_COPY.card.ransom(hero.captive.ransomGold)}
            </button>
          )}
        </div>
      ) : null}

      {hero.specialty ? (
        <p role="hero-specialty" className="line-clamp-2 text-[11px] text-accent" title={specialtyEffect(hero.specialty)}>
          {specialtyName(hero.specialty)}
          {hero.specialtyBonus ? ` · ${specialtyBonusText(hero.specialtyBonus)}` : ''}
          {' · '}{specialtyEffect(hero.specialty)} · {combatText('招募后固定', 'Fixed on recruitment')}
        </p>
      ) : null}
      <div role="武将面板-培养" className="flex flex-wrap items-center gap-1 text-[11px]" title={atHome ? undefined : growth.busyHint}>
        {hero.freePoints > 0 ? <span className="mr-0.5 font-mono text-accent">{growth.points(hero.freePoints)}</span> : null}
        {(['lead', 'force', 'wit'] as const).map((attr) => (
          <button
            key={attr}
            type="button"
            role={`武将面板-加点-${attr}`}
            disabled={busy || !atHome || hero.freePoints <= 0}
            onClick={() => onAllocate(attr)}
            className={`${smallBtn} border-accent text-accent disabled:border-line disabled:text-faint`}
          >
            {attr === 'lead' ? growth.addLead : attr === 'force' ? growth.addForce : growth.addWit}
          </button>
        ))}
        {TRAIN_TIERS.map((tier) => (
          <button
            key={tier}
            type="button"
            role={`武将面板-历练-${tier}`}
            disabled={busy || !atHome}
            title={growth.trainHint}
            onClick={() => onTrain(tier)}
            className={`${smallBtn} border-line text-dim hover:text-fg disabled:text-faint`}
          >
            {growth.train(TRAIN_HOURS[tier])}
          </button>
        ))}
        <button
          type="button"
          role="武将面板-赏赐按钮"
          disabled={busy || hero.dailyLeft.gift <= 0 || hero.captive !== null}
          title={growth.giftHint(hero.dailyLeft.gift)}
          onClick={onGift}
          className={`${smallBtn} border-line text-dim hover:text-fg disabled:text-faint`}
        >
          {growth.gift}
        </button>
        <button
          type="button"
          role="武将面板-洗点按钮"
          disabled={busy || !atHome || hero.dailyLeft.reset <= 0}
          title={growth.resetHint(hero.dailyLeft.reset)}
          onClick={onReset}
          className={`${smallBtn} border-line text-dim hover:text-fg disabled:text-faint`}
        >
          {growth.reset}
        </button>
      </div>

      <div className="flex items-center gap-2">
        <div role="武将面板-经验条" className="flex min-w-0 flex-1 items-center gap-1.5" title={HERO_COPY.card.exp(hero.exp, expNeed)}>
          <div className="h-[3px] flex-1 overflow-hidden rounded bg-line-soft">
            <div className="h-full bg-accent" style={{ width: `${expPercent}%` }} />
          </div>
        </div>
        <div role="武将面板-操作" className="flex shrink-0 items-center gap-1">
          {hero.training ? (
            <button
              type="button"
              role="武将面板-取消历练按钮"
              disabled={busy}
              title={growth.cancelTrainingHint}
              onClick={onCancelTrain}
              className={`${smallBtn} border-warn text-warn disabled:border-line disabled:text-faint`}
            >
              {growth.cancelTraining}
            </button>
          ) : null}
          {onCastStratagem ? (
            <button
              type="button"
              role="武将面板-施计按钮"
              disabled={busy || !atHome}
              title={atHome ? STRATAGEM_COPY.panel.subtitle : HERO_COPY.card.guardDenied}
              onClick={onCastStratagem}
              className={`${smallBtn} border-accent text-accent disabled:border-line disabled:text-faint`}
            >
              {STRATAGEM_COPY.entry.cast}
            </button>
          ) : null}
          {onShare ? <ChatShareButton role="武将面板-分享按钮" label={CHAT_COPY.share.hero} onClick={onShare} /> : null}
          {guardsHere ? (
            <button type="button" role="武将面板-撤任城守按钮" disabled={busy || hero.captive !== null} onClick={onRemoveGuard} className={`${smallBtn} border-line text-dim hover:text-fg`}>
              {HERO_COPY.card.removeGuard}
            </button>
          ) : (
            <button
              type="button"
              role="武将面板-任命城守按钮"
              disabled={busy || !canAssign}
              title={hero.marchingMarchId ? HERO_COPY.card.guardDenied : undefined}
              onClick={onAssign}
              className={`${smallBtn} border-accent text-accent disabled:border-line disabled:text-faint`}
            >
              {hero.guardCityId ? HERO_COPY.card.guardOther : HERO_COPY.card.assignGuard}
            </button>
          )}
          {confirming ? (
            <span role="武将面板-解雇确认" className="flex items-center gap-1 text-[11.5px]">
              <span className="max-w-[9rem] truncate text-warn" title={hero.famous ? HERO_COPY.card.dismissFamousHint : HERO_COPY.card.dismissConfirm}>
                {hero.famous ? HERO_COPY.card.dismissFamousHint : HERO_COPY.card.dismissConfirm}
              </span>
              <button
                type="button"
                role="武将面板-确认解雇按钮"
                disabled={busy}
                onClick={() => {
                  setConfirming(false);
                  onDismiss();
                }}
                className={`${smallBtn} border-warn text-warn`}
              >
                {HERO_COPY.card.dismiss}
              </button>
              <button type="button" role="武将面板-取消解雇按钮" onClick={() => setConfirming(false)} className={`${smallBtn} border-line text-dim hover:text-fg`}>
                {HERO_COPY.card.cancel}
              </button>
            </span>
          ) : (
            <button
              type="button"
              role="武将面板-解雇按钮"
              disabled={busy || hero.captive !== null}
              title={hero.captive ? HERO_COPY.card.captiveDenied : undefined}
              onClick={() => setConfirming(true)}
              className={`${smallBtn} border-line text-faint hover:text-warn`}
            >
              {HERO_COPY.card.dismiss}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
