/** 待领取名将（v172 AISLG-365）：满 3 名时保留的当季待领取资格。
 *  展示数量、名将、来源、获奖时间、有效期与领取操作；满员时禁用并明确提示先腾出名额。 */

import type { HeroStateView } from '../api/protocol';
import { formatClock } from '../api/format';
import { useCopy } from '../i18n/bundle';
import { tHeroSource, tName } from '../i18n/names';
import { PagedList } from './ui/PagedList';

interface HeroPendingClaimsProps {
  state: HeroStateView;
  busy: boolean;
  onClaim: (heroName: string) => void;
}

export function HeroPendingClaims({ state, busy, onClaim }: HeroPendingClaimsProps) {
  const copy = useCopy();
  const text = copy.HERO_COPY.pending;
  if (state.pendingCount <= 0 || state.pendingClaims.length === 0) {
    return null;
  }
  const famousFull = state.famousCount >= state.famousCap;
  return (
    <div role="武将面板-待领取" className="flex shrink-0 flex-col gap-1 border-t border-line-soft pt-1.5">
      <p className="flex items-baseline justify-between gap-2 text-[12px]">
        <span className="font-semibold">{text.title}</span>
        <span role="武将面板-待领取数量" className="font-mono text-[11.5px] text-gold">
          {text.count(state.pendingCount)}
        </span>
      </p>
      <p role="武将面板-待领取说明" className="text-[11px] text-faint">
        {text.hint}
      </p>
      {famousFull ? (
        <p role="武将面板-待领取-满员提示" className="text-[11.5px] text-warn">
          {text.fullHint}
        </p>
      ) : null}
      <PagedList
        role="武将面板-待领取列表"
        items={state.pendingClaims}
        keyOf={(item) => item.id}
        renderRow={(item) => {
          const canClaim = !busy && !famousFull && item.canClaim;
          return (
            <div role={`武将面板-待领取-${item.heroName}`} className="flex items-center gap-2 border-b border-line-soft py-1 text-[11.5px]">
              <span className="w-[4.5rem] shrink-0 truncate font-semibold">{tName(item.heroName)}</span>
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-dim" title={tHeroSource(item.sourceLabel)}>
                  {text.source(tHeroSource(item.sourceLabel))}
                </span>
                <span className="truncate text-faint">
                  {text.awardedAt(formatClock(item.awardedAt))} · {text.expiresAt(formatClock(item.expiresAt))}
                </span>
              </div>
              <button
                type="button"
                role={`武将面板-领取按钮-${item.heroName}`}
                disabled={!canClaim}
                title={famousFull ? text.fullHint : undefined}
                onClick={() => onClaim(item.heroName)}
                className="cursor-pointer rounded border border-gold px-1.5 text-[11.5px] text-gold disabled:cursor-not-allowed disabled:border-line disabled:text-faint"
              >
                {text.claim}
              </button>
            </div>
          );
        }}
      />
    </div>
  );
}
