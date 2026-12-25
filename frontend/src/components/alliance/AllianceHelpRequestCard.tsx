// 单条盟友资源求助卡片（v168，AISLG-350）：进度条、剩余缺口、自定义数量捐助 & 一键捐满。

import { useState } from 'react';
import { formatDurationText } from '../../api/format';
import type { AllianceHelpRequestView, HelpResource } from '../../api/protocol';
import { useCopy } from '../../i18n/bundle';

interface CityOption {
  id: string;
  name: string;
}

interface AllianceHelpRequestCardProps {
  request: AllianceHelpRequestView;
  now: number;
  feePercent: number;
  isMine: boolean;
  canDonate: boolean;
  ineligibleText: string | null;
  busy: boolean;
  cities: CityOption[];
  selectedCityId: string;
  onSelectCity: (cityId: string) => void;
  onDonate: (args: { requestId: string; amount?: number; donateAll?: boolean; cityId?: string }) => Promise<boolean>;
  onCancel: (requestId: string) => void;
  onLocate: (x: number, y: number) => void;
}

const RES_TONE: Record<HelpResource, string> = {
  food: 'text-emerald-400',
  wood: 'text-amber-400',
  stone: 'text-slate-300',
  iron: 'text-sky-300',
};

export function AllianceHelpRequestCard({
  request,
  now,
  feePercent,
  isMine,
  canDonate,
  ineligibleText,
  busy,
  cities,
  selectedCityId,
  onSelectCity,
  onDonate,
  onCancel,
  onLocate,
}: AllianceHelpRequestCardProps) {
  const { ALLIANCE_COPY: COPY } = useCopy();
  const H = COPY.help;
  const [customAmount, setCustomAmount] = useState('');
  const pct = request.amount > 0 ? Math.min(100, Math.round((request.receivedAmount / request.amount) * 100)) : 0;
  const expireLeft = Math.max(0, Math.ceil((Date.parse(request.expiresAt) - now) / 1000));
  const resName = H.resourceLabel[request.resource] ?? request.resource;
  const parsedAmount = Number(customAmount.trim());
  const validCustom = Number.isInteger(parsedAmount) && parsedAmount >= 1 && parsedAmount <= request.remainingAmount;
  const previewDelivered = validCustom ? Math.floor((parsedAmount * (100 - feePercent)) / 100) : null;
  const fullDelivered = Math.floor((request.remainingAmount * (100 - feePercent)) / 100);

  return (
    <article
      role="联盟互助-求助卡片"
      className="flex flex-col gap-1.5 rounded border border-line-soft bg-panel-2 p-2.5 text-[12px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate font-semibold text-fg">{request.requesterUsername}</span>
          <span className="rounded bg-panel px-1.5 py-0.5 text-[10.5px] text-dim">
            {H.govBadge(request.requesterGovernment)}
          </span>
          <button
            type="button"
            role="联盟互助-定位城池"
            onClick={() => onLocate(request.targetX, request.targetY)}
            className="cursor-pointer truncate text-[11px] text-accent hover:underline"
          >
            {request.targetCityName} ({request.targetX},{request.targetY})
          </button>
        </div>
        <span className="shrink-0 font-mono text-[11px] text-faint">
          {H.expireCountdown(formatDurationText(expireLeft))}
        </span>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
        <span className={`font-semibold ${RES_TONE[request.resource]}`}>
          {H.requesting(resName, request.amount.toLocaleString())}
        </span>
        <span className="font-mono text-[11.5px] text-dim">
          {H.progress(request.receivedAmount.toLocaleString(), request.amount.toLocaleString(), request.remainingAmount.toLocaleString())}
        </span>
      </div>

      <div className="h-2 w-full overflow-hidden rounded bg-panel" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <div className="h-full bg-accent transition-all" style={{ width: `${pct}%` }} />
      </div>

      {isMine ? (
        <div className="flex items-center justify-between pt-0.5">
          <span className="text-[11px] text-faint">{H.myRequestHint}</span>
          <button
            type="button"
            role="联盟互助-取消求助"
            disabled={busy}
            onClick={() => onCancel(request.id)}
            className="cursor-pointer rounded border border-st-error/60 px-2 py-0.5 text-[11.5px] text-st-error hover:bg-st-error/10 disabled:opacity-50"
          >
            {H.cancel}
          </button>
        </div>
      ) : canDonate ? (
        <div className="flex flex-col gap-1.5 pt-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {cities.length > 1 ? (
              <select
                role="联盟互助-捐助城池"
                value={selectedCityId}
                onChange={(e) => onSelectCity(e.target.value)}
                className="rounded border border-line bg-panel px-1.5 py-0.5 text-[11.5px] text-fg"
              >
                {cities.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            ) : null}
            <input
              type="number"
              role="联盟互助-捐助数量"
              min={1}
              max={request.remainingAmount}
              placeholder={H.amountPlaceholder(request.remainingAmount)}
              value={customAmount}
              onChange={(e) => setCustomAmount(e.target.value)}
              className="w-28 rounded border border-line bg-panel px-2 py-0.5 font-mono text-[11.5px] text-fg"
            />
            <button
              type="button"
              role="联盟互助-自定义捐助"
              disabled={busy || !validCustom}
              onClick={async () => {
                if (!validCustom) return;
                const ok = await onDonate({
                  requestId: request.id,
                  amount: parsedAmount,
                  cityId: selectedCityId || undefined,
                });
                if (ok) setCustomAmount('');
              }}
              className="cursor-pointer rounded border border-accent bg-accent-soft px-2 py-0.5 text-[11.5px] text-accent disabled:opacity-50"
            >
              {H.donate}
            </button>
            <button
              type="button"
              role="联盟互助-一键捐满"
              disabled={busy || request.remainingAmount <= 0}
              onClick={() =>
                void onDonate({
                  requestId: request.id,
                  donateAll: true,
                  cityId: selectedCityId || undefined,
                })
              }
              className="cursor-pointer rounded border border-gold/70 bg-panel px-2 py-0.5 text-[11.5px] text-gold hover:bg-panel-2 disabled:opacity-50"
            >
              {H.donateAll(request.remainingAmount.toLocaleString())}
            </button>
          </div>
          <p className="text-[10.5px] text-faint">
            {previewDelivered !== null
              ? H.lossPreview(parsedAmount.toLocaleString(), feePercent, previewDelivered.toLocaleString())
              : H.lossFullPreview(feePercent, fullDelivered.toLocaleString())}
          </p>
        </div>
      ) : (
        <p role="联盟互助-捐助门槛提示" className="text-[11px] text-warn">
          {ineligibleText ?? H.cannotDonate}
        </p>
      )}
    </article>
  );
}
