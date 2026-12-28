/** 背包里的丰收令行（AISLG-364，v171）：规则 / 每日剩余次数 / 生效对象与到期时间 /
 *  目标选择（单城或已占领野地）与确认弹窗。展示与触发都走服务端权威状态。 */

import { useMemo, useState } from 'react';
import { formatAdvisorUntil } from '../../api/itemText';
import type { HarvestOrderStateView } from '../../api/protocol';
import { useCopy } from '../../i18n/bundle';
import { tName } from '../../i18n/names';
import type { ItemsSession } from '../../state/itemsSession';
import { HarvestOrderConfirmModal } from './HarvestOrderConfirmModal';

interface HarvestOrderRowProps {
  session: ItemsSession;
  owned: number;
  paidKept: number;
  harvestOrder: HarvestOrderStateView | null;
  activeCityId: string | null;
}

export function HarvestOrderRow({ session, owned, paidKept, harvestOrder, activeCityId }: HarvestOrderRowProps) {
  const { ITEM_COPY, TERRAIN_LABEL } = useCopy();
  const [mode, setMode] = useState<'city' | 'tile'>('city');
  const [cityChoice, setCityChoice] = useState('');
  const [tileChoice, setTileChoice] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);

  const cities = harvestOrder?.targets.cities ?? [];
  const tiles = harvestOrder?.targets.tiles ?? [];
  const remaining = harvestOrder?.dailyRemaining ?? 0;
  const limit = harvestOrder?.dailyLimit ?? 10;
  const resetAt = harvestOrder?.resetAt ?? null;
  const resetText = resetAt ? formatAdvisorUntil(resetAt) : '';

  const selectedCityId = cities.some((city) => city.cityId === cityChoice)
    ? cityChoice
    : (cities.find((city) => city.cityId === activeCityId)?.cityId ?? cities[0]?.cityId ?? '');
  const selectedTileKey = tiles.some((tile) => `${tile.x},${tile.y}` === tileChoice)
    ? tileChoice
    : `${tiles[0]?.x ?? ''},${tiles[0]?.y ?? ''}`;
  const selectedCity = cities.find((city) => city.cityId === selectedCityId) ?? null;
  const selectedTile = tiles.find((tile) => `${tile.x},${tile.y}` === selectedTileKey) ?? null;

  const labelOfTile = (terrain: string, level: number, x: number, y: number): string => {
    const terrainLabel = (TERRAIN_LABEL as Record<string, string>)[terrain] ?? terrain;
    return `${terrainLabel} Lv${level} (${x},${y})`;
  };
  const tileLabel = selectedTile
    ? labelOfTile(selectedTile.terrain, selectedTile.level, selectedTile.x, selectedTile.y)
    : '';
  const targetLabel = useMemo(() => {
    if (mode === 'city') {
      return selectedCity ? tName(selectedCity.cityName) : '';
    }
    return selectedTile ? `${tileLabel} · ${tName(selectedTile.cityName)}` : '';
  }, [mode, selectedCity, selectedTile, tileLabel]);
  const activeUntil = mode === 'city' ? (selectedCity?.until ?? null) : (selectedTile?.until ?? null);
  const hasTarget = mode === 'city' ? Boolean(selectedCity) : Boolean(selectedTile);
  const canUse = !session.busy && owned > 0 && remaining > 0 && hasTarget;

  const confirm = () => {
    setConfirmOpen(false);
    if (mode === 'city' && selectedCity) {
      void session.useHarvestOrder({ cityId: selectedCity.cityId }, tName(selectedCity.cityName));
    } else if (mode === 'tile' && selectedTile) {
      void session.useHarvestOrder({ x: selectedTile.x, y: selectedTile.y }, targetLabel);
    }
  };

  return (
    <>
      <div role="背包商店-背包行" className="flex flex-wrap items-center gap-2 rounded border border-line-soft px-2.5 py-1.5">
        <div className="min-w-0 flex-1 basis-[190px]">
          <b className="block truncate text-[13px]">{ITEM_COPY.names.harvest_order}</b>
          <small className="block truncate text-[11.5px] text-dim" title={ITEM_COPY.descs.harvest_order}>
            {ITEM_COPY.descs.harvest_order}
          </small>
          <small role="背包商店-丰收令剩余次数" className="block truncate text-[11.5px] text-accent">
            {ITEM_COPY.harvestRule(remaining, limit, resetText)}
          </small>
          {harvestOrder && harvestOrder.active.length > 0 ? (
            <div role="背包商店-丰收令生效列表" className="mt-0.5 flex flex-col gap-0.5">
              <span className="text-[10.5px] text-faint">{ITEM_COPY.harvestActiveTitle}</span>
              {harvestOrder.active.map((active) => (
                <span
                  key={`${active.targetType}:${active.cityId}:${active.x ?? ''}:${active.y ?? ''}`}
                  role="背包商店-丰收令生效对象"
                  className="truncate text-[11px] text-st-online"
                >
                  {active.targetType === 'city'
                    ? ITEM_COPY.harvestActiveCity(tName(active.cityName), formatAdvisorUntil(active.until))
                    : ITEM_COPY.harvestActiveTile(
                        labelOfTile(
                          tiles.find((tile) => tile.x === active.x && tile.y === active.y)?.terrain ?? '',
                          tiles.find((tile) => tile.x === active.x && tile.y === active.y)?.level ?? 0,
                          active.x ?? 0,
                          active.y ?? 0,
                        ),
                        formatAdvisorUntil(active.until),
                      )}
                </span>
              ))}
            </div>
          ) : null}
        </div>
        {paidKept > 0 ? (
          <span role="item-paid-count" className="shrink-0 text-[11.5px] text-accent">
            {ITEM_COPY.paidKept(paidKept)}
          </span>
        ) : null}
        <span role="背包商店-背包行-数量" className="shrink-0 font-mono text-[13px] tabular-nums">
          ×{owned}
        </span>
        <div role="背包商店-丰收令目标选择" className="flex w-full shrink-0 flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-faint">{ITEM_COPY.harvestTargetType}</span>
          <button
            type="button"
            role="背包商店-丰收令模式-单城"
            aria-pressed={mode === 'city'}
            disabled={session.busy || cities.length === 0}
            onClick={() => setMode('city')}
            className={`cursor-pointer rounded border px-2 py-0.5 text-[11.5px] disabled:cursor-not-allowed disabled:opacity-40 ${
              mode === 'city' ? 'border-accent-dim bg-accent-soft text-accent' : 'border-line bg-panel-2 text-dim'
            }`}
          >
            {ITEM_COPY.harvestModeCity}
          </button>
          <button
            type="button"
            role="背包商店-丰收令模式-野地"
            aria-pressed={mode === 'tile'}
            disabled={session.busy || tiles.length === 0}
            onClick={() => setMode('tile')}
            className={`cursor-pointer rounded border px-2 py-0.5 text-[11.5px] disabled:cursor-not-allowed disabled:opacity-40 ${
              mode === 'tile' ? 'border-accent-dim bg-accent-soft text-accent' : 'border-line bg-panel-2 text-dim'
            }`}
          >
            {ITEM_COPY.harvestModeTile}
          </button>
          {mode === 'city' ? (
            cities.length > 0 ? (
              <select
                role="背包商店-丰收令选城"
                aria-label={ITEM_COPY.harvestCityLabel}
                value={selectedCityId}
                disabled={session.busy}
                onChange={(event) => setCityChoice(event.target.value)}
                className="max-w-[190px] rounded border border-line bg-panel-2 px-1.5 py-1 text-[12px] text-fg disabled:opacity-40"
              >
                {cities.map((city) => (
                  <option key={city.cityId} value={city.cityId}>
                    {ITEM_COPY.harvestTargetCityOption(tName(city.cityName), city.until ? formatAdvisorUntil(city.until) : null)}
                  </option>
                ))}
              </select>
            ) : null
          ) : tiles.length > 0 ? (
            <select
              role="背包商店-丰收令选野地"
              aria-label={ITEM_COPY.harvestTileLabel}
              value={selectedTileKey}
              disabled={session.busy}
              onChange={(event) => setTileChoice(event.target.value)}
              className="max-w-[220px] rounded border border-line bg-panel-2 px-1.5 py-1 text-[12px] text-fg disabled:opacity-40"
            >
              {tiles.map((tile) => {
                const key = `${tile.x},${tile.y}`;
                return (
                  <option key={key} value={key}>
                    {ITEM_COPY.harvestTargetTileOption(
                      labelOfTile(tile.terrain, tile.level, tile.x, tile.y),
                      tName(tile.cityName),
                      tile.until ? formatAdvisorUntil(tile.until) : null,
                    )}
                  </option>
                );
              })}
            </select>
          ) : (
            <span role="背包商店-丰收令无野地" className="text-[11.5px] text-faint">
              {ITEM_COPY.harvestNoTile}
            </span>
          )}
          <button
            type="button"
            role="背包商店-丰收令使用"
            disabled={!canUse}
            onClick={() => setConfirmOpen(true)}
            className="ml-auto shrink-0 cursor-pointer rounded border border-accent-dim bg-accent-soft px-2.5 py-1 text-[12px] text-accent disabled:cursor-not-allowed disabled:opacity-40"
          >
            {ITEM_COPY.use}
          </button>
        </div>
      </div>
      {confirmOpen && hasTarget ? (
        <HarvestOrderConfirmModal
          targetType={mode}
          targetLabel={targetLabel}
          activeUntil={activeUntil}
          dailyRemaining={remaining}
          dailyLimit={limit}
          resetAt={resetAt}
          busy={session.busy}
          onCancel={() => setConfirmOpen(false)}
          onConfirm={confirm}
        />
      ) : null}
    </>
  );
}
