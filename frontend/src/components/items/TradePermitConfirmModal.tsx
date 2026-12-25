/** 通商令使用二次确认弹窗（AISLG-349，v168）：
 *  明确告知「本赛季有效、不可叠加、新赛季清空」，实时展示本赛季剩余时间、结束时刻与扩容效果。
 *  作为覆盖层渲染在背包弹窗之上（z-[60]），取消 / 点遮罩不消耗道具。role 按功能命名。
 */

import { formatAdvisorUntil } from '../../api/itemText';
import { useCopy } from '../../i18n/bundle';
import type { SeasonInfo } from '../../state/seasonSession';
import { buildTradePermitConfirmState } from '../../state/tradePermitConfirm';
import { useNow } from '../../state/useNow';

interface TradePermitConfirmModalProps {
  season: SeasonInfo | null;
  tradePermitUntil: string | null;
  owned: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function TradePermitConfirmModal({
  season,
  tradePermitUntil,
  owned,
  busy,
  onCancel,
  onConfirm,
}: TradePermitConfirmModalProps) {
  const { ITEM_COPY, MODAL_COPY } = useCopy();
  const copy = ITEM_COPY.tradePermitConfirm;
  const now = useNow(true);
  const state = buildTradePermitConfirmState({
    endsAt: season?.endsAt ?? null,
    now,
    tradePermitUntil,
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
      role="通商令确认弹窗"
      className="fixed inset-0 z-[60] grid place-items-center bg-black/60 p-3"
      onClick={(event) => {
        event.stopPropagation();
        onCancel();
      }}
    >
      <div
        role="通商令确认弹窗-面板"
        className="flex w-full max-w-[420px] flex-col overflow-hidden rounded-lg border border-warn/60 bg-panel shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="h-[2px] w-full shrink-0 bg-warn" />
        <header role="通商令确认弹窗-标题栏" className="flex shrink-0 items-center gap-2 px-4 pb-1 pt-3">
          <h3 className="min-w-0 flex-1 truncate text-[15px] font-semibold">{copy.title}</h3>
          <button
            type="button"
            role="通商令确认弹窗-关闭按钮"
            aria-label={MODAL_COPY.close}
            className="cursor-pointer px-1 text-sm text-faint transition-colors hover:text-accent"
            onClick={onCancel}
          >
            ✕
          </button>
        </header>
        <div className="flex flex-col gap-2.5 px-4 pb-3 pt-1 text-[13px]">
          <p role="通商令确认弹窗-提示" className="rounded border border-warn/40 bg-warn/10 px-2.5 py-2 leading-relaxed text-warn">
            {state.alreadyActive ? copy.alreadyActiveHint : copy.warning}
          </p>
          <div role="通商令确认弹窗-详情" className="flex flex-col gap-1.5 rounded border border-line-soft bg-panel-2 px-3 py-2 text-[12.5px]">
            <div role="通商令确认弹窗-剩余时间" className="flex items-center justify-between gap-2">
              <span className="text-dim">{copy.remainLabel}</span>
              <span className={`font-mono tabular-nums ${state.seasonActive ? 'font-semibold text-warn' : 'text-st-error'}`}>
                {remainText}
              </span>
            </div>
            {season && state.hasSeason ? (
              <div role="通商令确认弹窗-结束时间" className="flex items-center justify-between gap-2">
                <span className="text-dim">{copy.endsAtLabel}</span>
                <span className="font-mono tabular-nums text-fg">{formatAdvisorUntil(season.endsAt)}</span>
              </div>
            ) : null}
            <div role="通商令确认弹窗-每日上限" className="flex items-center justify-between gap-2">
              <span className="text-dim">{copy.dailyLabel}</span>
              <span className="font-mono tabular-nums text-fg">{copy.dailyValue}</span>
            </div>
            <div role="通商令确认弹窗-挂单上限" className="flex items-center justify-between gap-2">
              <span className="text-dim">{copy.ordersLabel}</span>
              <span className="font-mono tabular-nums text-fg">{copy.ordersValue}</span>
            </div>
          </div>
          <p role="通商令确认弹窗-背包说明" className="text-[11.5px] leading-relaxed text-dim">
            {copy.bagHint}
          </p>
          <div role="通商令确认弹窗-操作栏" className="mt-1 flex items-center justify-end gap-2">
            <button
              type="button"
              role="通商令确认弹窗-取消"
              onClick={onCancel}
              className="cursor-pointer rounded border border-line bg-panel-2 px-3 py-1 text-[12.5px] text-dim hover:text-fg"
            >
              {copy.cancel}
            </button>
            <button
              type="button"
              role="通商令确认弹窗-确认"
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
