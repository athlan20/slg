/** 丰收令使用确认弹窗（AISLG-364，v171）：
 *  展示目标、翻倍规则、同目标叠加延长结果、今日剩余使用次数与额度重置时刻；
 *  取消 / 关闭不消耗道具。role 按功能命名。 */

import { formatAdvisorUntil } from '../../api/itemText';
import { useCopy } from '../../i18n/bundle';

interface HarvestOrderConfirmModalProps {
  targetType: 'city' | 'tile';
  targetLabel: string;
  /** 该目标当前已有生效时的截止时刻（ISO）；未生效为 null */
  activeUntil: string | null;
  dailyRemaining: number;
  dailyLimit: number;
  resetAt: string | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function HarvestOrderConfirmModal({
  targetType,
  targetLabel,
  activeUntil,
  dailyRemaining,
  dailyLimit,
  resetAt,
  busy,
  onCancel,
  onConfirm,
}: HarvestOrderConfirmModalProps) {
  const { ITEM_COPY, MODAL_COPY } = useCopy();
  const copy = ITEM_COPY.harvestConfirm;
  const activeMs = activeUntil ? Date.parse(activeUntil) : NaN;
  const hasActive = Number.isFinite(activeMs) && activeMs > Date.now();
  const extendedUntil = hasActive ? new Date(activeMs + 12 * 3_600_000).toISOString() : null;
  const canConfirm = !busy && dailyRemaining > 0;
  return (
    <div
      role="丰收令确认弹窗"
      className="fixed inset-0 z-[60] grid place-items-center bg-black/60 p-3"
      onClick={(event) => {
        event.stopPropagation();
        onCancel();
      }}
    >
      <div
        role="丰收令确认弹窗-面板"
        className="flex w-full max-w-[460px] flex-col overflow-hidden rounded-lg border border-warn/60 bg-panel shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="h-[2px] w-full shrink-0 bg-warn" />
        <header role="丰收令确认弹窗-标题栏" className="flex shrink-0 items-center gap-2 px-4 pb-1 pt-3">
          <h3 className="min-w-0 flex-1 truncate text-[15px] font-semibold">{copy.title}</h3>
          <button
            type="button"
            role="丰收令确认弹窗-关闭按钮"
            aria-label={MODAL_COPY.close}
            className="cursor-pointer px-1 text-sm text-faint transition-colors hover:text-accent"
            onClick={onCancel}
          >
            ✕
          </button>
        </header>
        <div className="flex flex-col gap-2.5 px-4 pb-3 pt-1 text-[13px]">
          <p role="丰收令确认弹窗-提示" className="rounded border border-warn/40 bg-warn/10 px-2.5 py-2 leading-relaxed text-warn">
            {copy.warning}
          </p>
          <div role="丰收令确认弹窗-详情" className="flex flex-col gap-1.5 rounded border border-line-soft bg-panel-2 px-3 py-2 text-[12.5px]">
            <div role="丰收令确认弹窗-目标" className="flex items-center justify-between gap-2">
              <span className="text-dim">{copy.targetLabel}</span>
              <span className="truncate text-right font-semibold text-fg">{targetLabel}</span>
            </div>
            <div role="丰收令确认弹窗-效果" className="flex flex-col gap-1">
              <span className="text-dim">{copy.effectLabel}</span>
              <span className="leading-relaxed text-fg">{targetType === 'city' ? copy.effectCity : copy.effectTile}</span>
            </div>
            <div role="丰收令确认弹窗-时长" className="flex flex-col gap-1">
              <span className="text-dim">{copy.durationLabel}</span>
              <span className="leading-relaxed text-fg">
                {hasActive && extendedUntil
                  ? copy.durationExtend(formatAdvisorUntil(extendedUntil))
                  : copy.durationNew}
              </span>
            </div>
            <div role="丰收令确认弹窗-剩余次数" className="flex items-center justify-between gap-2">
              <span className="text-dim">{copy.dailyLabel}</span>
              <span className="font-mono tabular-nums text-fg">{copy.dailyValue(dailyRemaining, dailyLimit)}</span>
            </div>
            {resetAt ? (
              <div role="丰收令确认弹窗-重置时间" className="flex items-center justify-between gap-2">
                <span className="text-dim">{copy.resetLabel}</span>
                <span className="font-mono tabular-nums text-fg">{formatAdvisorUntil(resetAt)}</span>
              </div>
            ) : null}
          </div>
          <p role="丰收令确认弹窗-规则说明" className="text-[11.5px] leading-relaxed text-dim">
            {copy.ruleHint}
          </p>
          <div role="丰收令确认弹窗-操作栏" className="mt-1 flex items-center justify-end gap-2">
            <button
              type="button"
              role="丰收令确认弹窗-取消"
              onClick={onCancel}
              className="cursor-pointer rounded border border-line bg-panel-2 px-3 py-1 text-[12.5px] text-dim hover:text-fg"
            >
              {copy.cancel}
            </button>
            <button
              type="button"
              role="丰收令确认弹窗-确认"
              disabled={!canConfirm}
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
