/** 幕僚令使用二次确认弹窗（AISLG-344，v163）：
 *  明确告知「仅在本赛季有效、新赛季清空」，实时展示本赛季当前剩余时间、赛季结束时刻与连接上限变化。
 *  作为覆盖层渲染在背包弹窗之上（z-[60]），取消 / Esc / 点遮罩不消耗道具。role 按功能命名。
 */

import { formatAdvisorUntil } from '../../api/itemText';
import { useCopy } from '../../i18n/bundle';
import { buildAdvisorConfirmState } from '../../state/advisorOrderConfirm';
import type { SeasonInfo } from '../../state/seasonSession';
import { useNow } from '../../state/useNow';

interface AdvisorOrderConfirmModalProps {
  season: SeasonInfo | null;
  agentSlotUntil: string | null;
  agentSlotCount: number;
  agentConnLimit: number | null;
  owned: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function AdvisorOrderConfirmModal({
  season,
  agentSlotUntil,
  agentSlotCount,
  agentConnLimit,
  owned,
  busy,
  onCancel,
  onConfirm,
}: AdvisorOrderConfirmModalProps) {
  const { ITEM_COPY, MODAL_COPY } = useCopy();
  const copy = ITEM_COPY.advisorConfirm;
  const now = useNow(true);
  const state = buildAdvisorConfirmState({
    endsAt: season?.endsAt ?? null,
    now,
    agentSlotUntil,
    agentSlotCount,
    agentConnLimit,
    busy,
    owned,
  });

  const remainText = state.remain === null
    ? copy.noSeason
    : state.remain.expired
      ? copy.seasonEnded
      : copy.remainValue(state.remain.days, state.remain.clock);

  return (
    <div
      role="幕僚令确认弹窗"
      className="fixed inset-0 z-[60] grid place-items-center bg-black/60 p-3"
      onClick={(event) => {
        event.stopPropagation();
        onCancel();
      }}
    >
      <div
        role="幕僚令确认弹窗-面板"
        className="flex w-full max-w-[420px] flex-col overflow-hidden rounded-lg border border-warn/60 bg-panel shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="h-[2px] w-full shrink-0 bg-warn" />
        <header role="幕僚令确认弹窗-标题栏" className="flex shrink-0 items-center gap-2 px-4 pb-1 pt-3">
          <h3 className="min-w-0 flex-1 truncate text-[15px] font-semibold">{copy.title}</h3>
          <button
            type="button"
            role="幕僚令确认弹窗-关闭按钮"
            aria-label={MODAL_COPY.close}
            className="cursor-pointer px-1 text-sm text-faint transition-colors hover:text-accent"
            onClick={onCancel}
          >
            ✕
          </button>
        </header>
        <div className="flex flex-col gap-2.5 px-4 pb-3 pt-1 text-[13px]">
          <p role="幕僚令确认弹窗-提示" className="rounded border border-warn/40 bg-warn/10 px-2.5 py-2 leading-relaxed text-warn">
            {copy.warning}
          </p>
          <div role="幕僚令确认弹窗-详情" className="flex flex-col gap-1.5 rounded border border-line-soft bg-panel-2 px-3 py-2 text-[12.5px]">
            <div role="幕僚令确认弹窗-剩余时间" className="flex items-center justify-between gap-2">
              <span className="text-dim">{copy.remainLabel}</span>
              <span className={`font-mono tabular-nums ${state.seasonActive ? 'font-semibold text-warn' : 'text-st-error'}`}>
                {remainText}
              </span>
            </div>
            {season && state.hasSeason ? (
              <div role="幕僚令确认弹窗-结束时间" className="flex items-center justify-between gap-2">
                <span className="text-dim">{copy.endsAtLabel}</span>
                <span className="font-mono tabular-nums text-fg">{formatAdvisorUntil(season.endsAt)}</span>
              </div>
            ) : null}
            <div role="幕僚令确认弹窗-上限变化" className="flex items-center justify-between gap-2">
              <span className="text-dim">{copy.limitLabel}</span>
              <span className="font-mono tabular-nums text-fg">
                {state.maxed
                  ? copy.limitMaxed(state.currentLimit ?? 10)
                  : state.currentLimit !== null && state.nextLimit !== null
                    ? copy.limitChange(state.currentLimit, state.nextLimit)
                    : copy.limitPlusOne}
              </span>
            </div>
          </div>
          <p role="幕僚令确认弹窗-额度说明" className="text-[11.5px] leading-relaxed text-dim">
            {copy.quotaHint}
          </p>
          <div role="幕僚令确认弹窗-操作栏" className="mt-1 flex items-center justify-end gap-2">
            <button
              type="button"
              role="幕僚令确认弹窗-取消"
              onClick={onCancel}
              className="cursor-pointer rounded border border-line bg-panel-2 px-3 py-1 text-[12.5px] text-dim hover:text-fg"
            >
              {copy.cancel}
            </button>
            <button
              type="button"
              role="幕僚令确认弹窗-确认"
              disabled={!state.canConfirm}
              onClick={onConfirm}
              className="cursor-pointer rounded border border-warn/70 bg-warn/15 px-3 py-1 text-[12.5px] font-medium text-warn hover:bg-warn/25 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {copy.confirm}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
