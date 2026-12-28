/** 能工巧匠令目标选择与确认弹窗（AISLG-363）：
 *  通过 GET_CITIES_STATE 读取自己主城 / 分城的建造队列，列出在建条目（城墙 / 排队 / 已到期不可用）；
 *  选中可用目标后展示当前剩余时间 → 使用后剩余、加速顺延规则、每日剩余次数；取消不消耗道具。
 *  role 按功能命名（项目前端规范）。
 */

import { useEffect, useMemo, useState } from 'react';
import type { ArtisanOrderDailyView } from '../../api/protocol';
import { formatDurationText } from '../../api/format';
import { useCopy } from '../../i18n/bundle';
import { tName } from '../../i18n/names';
import {
  previewArtisanOrder,
  type ArtisanOrderTarget,
} from '../../state/artisanOrderConfirm';
import { useNow } from '../../state/useNow';

interface ArtisanOrderConfirmModalProps {
  owned: number;
  busy: boolean;
  daily: ArtisanOrderDailyView | null;
  loadTargets: () => Promise<ArtisanOrderTarget[]>;
  onCancel: () => void;
  onConfirm: (target: ArtisanOrderTarget) => void;
}

export function ArtisanOrderConfirmModal({
  owned,
  busy,
  daily,
  loadTargets,
  onCancel,
  onConfirm,
}: ArtisanOrderConfirmModalProps) {
  const { ITEM_COPY, BUILDING_LABEL, MODAL_COPY } = useCopy();
  const copy = ITEM_COPY.artisanConfirm;
  const now = useNow(true);
  const [targets, setTargets] = useState<ArtisanOrderTarget[] | null>(null);
  const [selectedBuildId, setSelectedBuildId] = useState<string>('');
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setTargets(null);
    setLoadError(null);
    void loadTargets().then((list) => {
      if (!alive) {
        return;
      }
      setTargets(list);
      const firstUsable = list.find((item) => item.kindAllowed && item.active && item.dueAt && Date.parse(item.dueAt) > Date.now());
      setSelectedBuildId(firstUsable?.buildId ?? '');
    }).catch(() => {
      if (alive) {
        setLoadError(ITEM_COPY.errors.fallback);
      }
    });
    return () => {
      alive = false;
    };
  }, [loadTargets, ITEM_COPY.errors.fallback]);

  const targetsView = useMemo(() => (targets ?? []).map((target) => {
    const dueMs = target.dueAt ? Date.parse(target.dueAt) : NaN;
    const reason =
      !target.kindAllowed
        ? copy.wrongKind
        : target.status === 'queued'
          ? copy.queued
          : !target.active || !Number.isFinite(dueMs) || dueMs <= now
            ? copy.inactive
            : null;
    return { target, reason };
  }), [targets, now, copy.wrongKind, copy.queued, copy.inactive]);

  const selected = targetsView.find((entry) => entry.target.buildId === selectedBuildId && !entry.reason)?.target ?? null;
  const preview = selected ? previewArtisanOrder(selected, now) : null;
  const dailyRemaining = daily?.remaining ?? 0;
  const dailyLimit = daily?.limit ?? 10;
  const canConfirm = !busy && owned > 0 && selected !== null && preview !== null && dailyRemaining > 0;
  const label = (target: ArtisanOrderTarget) => {
    const info = BUILDING_LABEL[target.kind];
    const city = tName(target.cityName);
    const chain = target.toLevel && target.toLevel > target.level ? ` → ${target.toLevel}` : '';
    return `${city} · ${info.name} Lv${target.level}${chain}`;
  };

  return (
    <div
      role="能工巧匠令确认弹窗"
      className="fixed inset-0 z-[60] grid place-items-center bg-black/60 p-3"
      onClick={(event) => {
        event.stopPropagation();
        onCancel();
      }}
    >
      <div
        role="能工巧匠令确认弹窗-面板"
        className="flex w-full max-w-[460px] flex-col overflow-hidden rounded-lg border border-warn/60 bg-panel shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="h-[2px] w-full shrink-0 bg-warn" />
        <header role="能工巧匠令确认弹窗-标题栏" className="flex shrink-0 items-center gap-2 px-4 pb-1 pt-3">
          <h3 className="min-w-0 flex-1 truncate text-[15px] font-semibold">{copy.title}</h3>
          <button
            type="button"
            role="能工巧匠令确认弹窗-关闭按钮"
            aria-label={MODAL_COPY.close}
            className="cursor-pointer px-1 text-sm text-faint transition-colors hover:text-accent"
            onClick={onCancel}
          >
            ✕
          </button>
        </header>
        <div className="flex flex-col gap-2.5 px-4 pb-3 pt-1 text-[13px]">
          <p role="能工巧匠令确认弹窗-规则" className="rounded border border-warn/40 bg-warn/10 px-2.5 py-2 text-[12px] leading-relaxed text-warn">
            {copy.rules}
          </p>
          <div role="能工巧匠令确认弹窗-目标" className="flex flex-col gap-1.5 rounded border border-line-soft bg-panel-2 px-3 py-2 text-[12.5px]">
            <span className="text-dim">{copy.targetLabel}</span>
            {targets === null ? (
              <span className="text-faint">{copy.loading}</span>
            ) : targetsView.length === 0 ? (
              <span role="能工巧匠令确认弹窗-无目标" className="text-faint">{copy.noTargets}</span>
            ) : (
              <div role="能工巧匠令确认弹窗-目标列表" className="thin-scroll flex max-h-[170px] flex-col gap-1 overflow-y-auto">
                {targetsView.map(({ target, reason }) => (
                  <label
                    key={target.buildId}
                    role={`能工巧匠令确认弹窗-目标-${target.buildId}`}
                    className={`flex cursor-pointer items-center gap-2 rounded border px-2 py-1 ${
                      target.buildId === selectedBuildId && !reason
                        ? 'border-accent-dim bg-accent-soft'
                        : 'border-line-soft bg-panel'
                    } ${reason ? 'cursor-not-allowed opacity-55' : ''}`}
                  >
                    <input
                      type="radio"
                      name="artisan-order-target"
                      value={target.buildId}
                      disabled={Boolean(reason)}
                      checked={target.buildId === selectedBuildId}
                      onChange={() => setSelectedBuildId(target.buildId)}
                    />
                    <span className="min-w-0 flex-1 truncate">{label(target)}</span>
                    <span className="shrink-0 font-mono text-[11px] text-faint">
                      {reason ?? (target.dueAt ? formatDurationText(Math.max(0, Math.ceil((Date.parse(target.dueAt) - now) / 1000))) : '')}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
          {loadError ? (
            <p role="能工巧匠令确认弹窗-错误" className="text-[12px] text-st-error">{loadError}</p>
          ) : null}
          {selected && preview ? (
            <div role="能工巧匠令确认弹窗-预览" className="flex flex-col gap-1.5 rounded border border-line-soft bg-panel-2 px-3 py-2 text-[12.5px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-dim">{copy.remainingBefore}</span>
                <span className="font-mono tabular-nums text-fg">{formatDurationText(Math.ceil(preview.remainingBeforeMs / 1000))}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-dim">{copy.remainingAfter}</span>
                <span className={`font-mono tabular-nums ${preview.completes ? 'font-semibold text-st-online' : 'text-accent'}`}>
                  {preview.completes
                    ? copy.completes
                    : formatDurationText(Math.ceil(preview.remainingAfterMs / 1000))}
                </span>
              </div>
            </div>
          ) : null}
          <div className="flex flex-col gap-1 rounded border border-line-soft bg-panel-2 px-3 py-2 text-[12px] text-dim">
            <p role="能工巧匠令确认弹窗-规则说明" className="leading-relaxed">{ITEM_COPY.artisanRule}</p>
            <div role="能工巧匠令确认弹窗-每日次数" className="flex items-center justify-between gap-2">
              <span>{copy.dailyLabel}</span>
              <span className="font-mono tabular-nums text-accent">{copy.dailyValue(dailyRemaining, dailyLimit)}</span>
            </div>
            {owned <= 0 ? <span className="text-st-error">{ITEM_COPY.errors.INSUFFICIENT_ITEM}</span> : null}
            {dailyRemaining <= 0 ? <span className="text-st-error">{ITEM_COPY.errors.ARTISAN_ORDER_DAILY_LIMIT}</span> : null}
          </div>
          <div role="能工巧匠令确认弹窗-操作栏" className="mt-1 flex items-center justify-end gap-2">
            <button
              type="button"
              role="能工巧匠令确认弹窗-取消"
              onClick={onCancel}
              className="cursor-pointer rounded border border-line bg-panel-2 px-3 py-1 text-[12.5px] text-dim hover:text-fg"
            >
              {copy.cancel}
            </button>
            <button
              type="button"
              role="能工巧匠令确认弹窗-确认"
              disabled={!canConfirm}
              onClick={() => selected && onConfirm(selected)}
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
