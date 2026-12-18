/** 固定城池等级说明浮窗（AISLG-339）：等级旁 ⓘ 图标触发。
 *  交互：电脑悬停或键盘聚焦显示、触屏点按展开、点空白处 / Esc / 滚动 / 改窗即收起；
 *  点击说明与浮窗内部均阻止冒泡，避免误选列表行、切换地块或发起出征。
 *  浮窗经 portal 挂到最近的 <dialog>（若在天下大势模态框内）或 document.body，不被 overflow 裁切也不被顶层 dialog 遮住。
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { FixedCityTier } from '../../api/protocol';
import { useCopy } from '../../i18n/bundle';
import {
  FIXED_CITY_EXPANSION_FREE_WEIGHT,
  FIXED_CITY_TIER_ORDER,
  fixedCityTierPercent,
  fixedCityTierRatioToA,
} from '../../state/fixedCities';

const GAP = 6;
const EDGE = 8;

interface FixedCityTierTipProps {
  cityName: string;
  tier: FixedCityTier;
  triggerRole: string;
  popRole: string;
}

export function FixedCityTierTip({ cityName, tier, triggerRole, popRole }: FixedCityTierTipProps) {
  const { EXTRA_MAP } = useCopy();
  const guide = EXTRA_MAP.fixedCity.tierGuide;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef('mouse');
  const pointerFocusingRef = useRef(false);

  const [hoverOpen, setHoverOpen] = useState(false);
  const [focusOpen, setFocusOpen] = useState(false);
  const [tapOpen, setTapOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const open = hoverOpen || focusOpen || tapOpen;
  const interactive = focusOpen || tapOpen;

  const closeAll = () => {
    setHoverOpen(false);
    setFocusOpen(false);
    setTapOpen(false);
  };

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const trigger = triggerRef.current;
    const pop = popRef.current;
    if (!trigger || !pop) {
      return;
    }
    const t = trigger.getBoundingClientRect();
    const p = pop.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const fitsBelow = t.bottom + GAP + p.height <= vh - EDGE;
    const fitsAbove = t.top - GAP - p.height >= EDGE;
    const topWanted = fitsBelow || !fitsAbove ? t.bottom + GAP : t.top - GAP - p.height;
    const leftWanted = t.left + p.width > vw - EDGE ? t.right - p.width : t.left;
    setPos({
      top: Math.min(Math.max(EDGE, topWanted), Math.max(EDGE, vh - EDGE - p.height)),
      left: Math.min(Math.max(EDGE, leftWanted), Math.max(EDGE, vw - EDGE - p.width)),
    });
  }, [open, tier, cityName]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !popRef.current?.contains(target)) {
        closeAll();
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeAll();
      }
    };
    const onScroll = (event: Event) => {
      if (popRef.current?.contains(event.target as Node)) {
        return;
      }
      closeAll();
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', closeAll);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', closeAll);
    };
  }, [open]);

  const ratioText = String(fixedCityTierRatioToA(tier));
  const portalTarget = typeof document !== 'undefined' ? (triggerRef.current?.closest('dialog') ?? document.body) : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role={triggerRole}
        aria-label={guide.iconAria(tier)}
        aria-expanded={open}
        onPointerDown={(event) => {
          event.stopPropagation();
          pointerRef.current = event.pointerType;
          pointerFocusingRef.current = true;
        }}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') {
            setHoverOpen(true);
          }
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') {
            setHoverOpen(false);
          }
        }}
        onFocus={() => {
          if (pointerFocusingRef.current) {
            pointerFocusingRef.current = false;
            return;
          }
          setFocusOpen(true);
        }}
        onBlur={() => {
          pointerFocusingRef.current = false;
          setFocusOpen(false);
          setTapOpen(false);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.preventDefault();
            event.stopPropagation();
            closeAll();
          }
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (event.detail === 0) {
            if (open) {
              closeAll();
            } else {
              setTapOpen(true);
            }
            return;
          }
          if (pointerRef.current !== 'mouse') {
            setTapOpen((value) => !value);
          }
        }}
        className="relative inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full text-[12px] leading-none text-dim transition-colors before:absolute before:-inset-1 hover:text-accent focus-visible:text-accent focus-visible:outline-2 focus-visible:outline-accent"
      >
        ⓘ
      </button>
      {open && portalTarget
        ? createPortal(
            <div
              ref={popRef}
              role={popRole}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
              className={`${interactive ? 'pointer-events-auto' : 'pointer-events-none'} fixed z-[60] flex max-h-[calc(100dvh-16px)] w-[min(310px,calc(100vw-16px))] flex-col gap-1.5 overflow-y-auto rounded-md border border-accent-dim bg-panel-2 px-3 py-2.5 text-left font-sans text-[12px] leading-snug text-fg shadow-2xl`}
              style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: 'hidden' }}
            >
              <p role="固定城等级说明-标题" className="font-semibold text-gold">
                {guide.popoverTitle(cityName, tier)}
              </p>
              <p role="固定城等级说明-档位概要" className="text-fg">
                {guide.summary[tier](ratioText)}
              </p>
              <div role="固定城等级说明-档位对照" className="flex flex-col gap-1 rounded border border-line-soft bg-panel px-2 py-1.5">
                <span className="text-[11px] text-dim">{guide.scaleTitle}</span>
                <div className="grid grid-cols-4 gap-1 text-center font-mono text-[11px]">
                  {FIXED_CITY_TIER_ORDER.map((itemTier) => {
                    const active = itemTier === tier;
                    return (
                      <span
                        key={itemTier}
                        role={`固定城等级说明-档位-${itemTier}`}
                        data-active={active}
                        className={`rounded border px-1 py-0.5 tabular-nums ${
                          active ? 'border-gold bg-gold/15 font-semibold text-gold' : 'border-line-soft text-dim'
                        }`}
                      >
                        {guide.scaleItem(itemTier, fixedCityTierPercent(itemTier))}
                      </span>
                    );
                  })}
                </div>
              </div>
              <p role="固定城等级说明-实际收益" className="text-[11.5px] text-dim">
                {guide.actualRule}
              </p>
              <p role="固定城等级说明-粮食与折扣" className="text-[11.5px] text-dim">
                {guide.foodAndDecayRule(FIXED_CITY_EXPANSION_FREE_WEIGHT)}
              </p>
            </div>,
            portalTarget,
          )
        : null}
    </>
  );
}
