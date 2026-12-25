// 联盟资源求助与捐助页签面板（v168，AISLG-350）。

import { useEffect, useState } from 'react';
import { allianceErrorText } from '../../api/errorText';
import { formatDurationText, formatReportTime } from '../../api/format';
import { HELP_RESOURCES, type CityView, type HelpResource } from '../../api/protocol';
import { useCopy } from '../../i18n/bundle';
import type { AllianceHelpSession } from '../../state/allianceHelpSession';
import type { CityList } from '../../state/useCityList';
import { useNow } from '../../state/useNow';
import { AllianceHelpRequestCard } from './AllianceHelpRequestCard';

interface AllianceHelpPanelProps {
  helps: AllianceHelpSession;
  myId: string | null;
  city: CityView | null;
  cityList: CityList;
  onLocate: (x: number, y: number) => void;
}

export function AllianceHelpPanel({ helps, myId, city, cityList, onLocate }: AllianceHelpPanelProps) {
  const { ALLIANCE_COPY: COPY } = useCopy();
  const H = COPY.help;
  const { state, busy, error, done } = helps;
  const cities = cityList.cities.length > 0
    ? cityList.cities.map((c) => ({ id: c.id, name: c.name }))
    : city
      ? [{ id: city.id, name: city.name }]
      : [];
  const defaultCityId = city?.id ?? cities[0]?.id ?? '';

  const [resource, setResource] = useState<HelpResource>('iron');
  const [amountInput, setAmountInput] = useState('');
  const [targetCityId, setTargetCityId] = useState(defaultCityId);
  const [donorCityId, setDonorCityId] = useState(defaultCityId);

  useEffect(() => {
    void helps.refresh();
  }, [helps.refresh]);

  useEffect(() => {
    if (!targetCityId && defaultCityId) setTargetCityId(defaultCityId);
    if (!donorCityId && defaultCityId) setDonorCityId(defaultCityId);
  }, [defaultCityId, targetCityId, donorCityId]);

  const hasTimer = Boolean(
    state?.quota.cooldownUntil ||
      state?.donateEligibility.joinEligibleAt ||
      (state?.requests.length ?? 0) > 0,
  );
  const now = useNow(hasTimer);

  if (!state) {
    return (
      <div role="联盟互助面板" className="py-6 text-center text-[13px] text-faint">
        {COPY.modal.loading}
      </div>
    );
  }

  const { quota, donateEligibility: elig, myStats, myRequest, requests, recentDonations } = state;
  const cooldownLeft = quota.cooldownUntil ? Math.max(0, Math.ceil((Date.parse(quota.cooldownUntil) - now) / 1000)) : 0;
  const maxRequestable = Math.min(quota.singleLimit, quota.dailyRemaining);
  const parsedRequest = Number(amountInput.trim());
  const canSubmitRequest =
    !busy &&
    !myRequest &&
    cooldownLeft === 0 &&
    Number.isInteger(parsedRequest) &&
    parsedRequest >= 1 &&
    parsedRequest <= maxRequestable;

  let ineligibleText: string | null = null;
  if (!elig.eligible) {
    if (elig.reason === 'government') {
      ineligibleText = H.ineligibleGov(elig.minGovernment, elig.government);
    } else if (elig.joinEligibleAt) {
      const joinLeft = Math.max(0, Math.ceil((Date.parse(elig.joinEligibleAt) - now) / 1000));
      ineligibleText = joinLeft > 0
        ? H.ineligibleJoinTime(elig.requiredJoinHours, formatDurationText(joinLeft))
        : H.ineligibleJoinPending(elig.requiredJoinHours);
    } else {
      ineligibleText = H.ineligibleJoinPending(elig.requiredJoinHours);
    }
  }

  return (
    <div role="联盟互助面板" className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto pb-3 pr-1 text-[12px]">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-line-soft bg-panel-2 px-2.5 py-1.5">
        <div className="flex flex-col gap-0.5">
          <span className="text-[11.5px] text-dim">
            {H.rules(state.feePercent, state.cooldownHours, state.ttlHours)}
          </span>
          <span className="font-mono text-[11px] text-faint">
            {H.quotaLine(
              quota.government,
              quota.singleLimit.toLocaleString(),
              quota.dailyRemaining.toLocaleString(),
              quota.dailyLimit.toLocaleString(),
            )}
          </span>
        </div>
        <button
          type="button"
          role="联盟互助-刷新"
          onClick={() => void helps.refresh()}
          className="cursor-pointer rounded border border-line px-2 py-0.5 text-[11.5px] text-dim hover:text-fg"
        >
          {H.refresh}
        </button>
      </div>

      {error ? (
        <p role="联盟互助-错误" className="rounded border border-line-soft bg-panel-2 px-2.5 py-1.5 text-[12px] text-st-error">
          {allianceErrorText(error.code, error.message, error.data)}
        </p>
      ) : null}
      {!error && done ? (
        <p role="联盟互助-完成" className="rounded border border-line-soft bg-panel-2 px-2.5 py-1.5 text-[12px] text-accent">
          {done}
        </p>
      ) : null}

      <section className="flex flex-wrap items-center justify-between gap-2 rounded border border-line-soft bg-panel px-2.5 py-1.5 text-[11.5px]">
        <span className="text-fg">
          {H.statsLine(myStats.totalDonateCount, myStats.totalDonateAmount.toLocaleString())}
        </span>
        <span className={elig.firstDonateRewardAvailable ? 'text-gold' : 'text-faint'}>
          {elig.firstDonateRewardAvailable
            ? H.firstRewardAvailable(elig.firstDonateRewardGold.toLocaleString())
            : H.firstRewardClaimed}
        </span>
      </section>

      <section role="联盟互助-我的求助" className="flex flex-col gap-1.5">
        <h4 className="text-[12px] font-semibold text-fg">{H.mySectionTitle}</h4>
        {myRequest ? (
          <AllianceHelpRequestCard
            request={myRequest}
            now={now}
            feePercent={state.feePercent}
            isMine
            canDonate={false}
            ineligibleText={null}
            busy={busy}
            cities={cities}
            selectedCityId={donorCityId}
            onSelectCity={setDonorCityId}
            onDonate={helps.donateHelp}
            onCancel={(id) => void helps.cancelHelp(id)}
            onLocate={onLocate}
          />
        ) : (
          <form
            role="联盟互助-发起表单"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!canSubmitRequest) return;
              const ok = await helps.requestHelp({
                resource,
                amount: parsedRequest,
                cityId: targetCityId || undefined,
              });
              if (ok) setAmountInput('');
            }}
            className="flex flex-col gap-1.5 rounded border border-line-soft bg-panel-2 p-2.5"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <select
                role="联盟互助-选择资源"
                value={resource}
                onChange={(e) => setResource(e.target.value as HelpResource)}
                className="rounded border border-line bg-panel px-2 py-1 text-[12px] text-fg"
              >
                {HELP_RESOURCES.map((res) => (
                  <option key={res} value={res}>
                    {H.resourceLabel[res]}
                  </option>
                ))}
              </select>
              <input
                type="number"
                role="联盟互助-求助数量"
                min={1}
                max={Math.max(1, maxRequestable)}
                placeholder={H.amountPlaceholder(maxRequestable)}
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                className="w-32 rounded border border-line bg-panel px-2 py-1 font-mono text-[12px] text-fg"
              />
              {cities.length > 0 ? (
                <select
                  role="联盟互助-收货城池"
                  value={targetCityId}
                  onChange={(e) => setTargetCityId(e.target.value)}
                  className="rounded border border-line bg-panel px-2 py-1 text-[12px] text-fg"
                >
                  {cities.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              ) : null}
              <button
                type="button"
                role="联盟互助-填满上限"
                disabled={maxRequestable <= 0}
                onClick={() => setAmountInput(String(maxRequestable))}
                className="cursor-pointer rounded border border-line px-2 py-1 text-[11.5px] text-dim hover:text-fg disabled:opacity-50"
              >
                {H.fillMax}
              </button>
              <button
                type="submit"
                role="联盟互助-提交求助"
                disabled={!canSubmitRequest}
                className="cursor-pointer rounded border border-accent bg-accent-soft px-3 py-1 text-[12px] text-accent disabled:opacity-50"
              >
                {H.submitRequest}
              </button>
            </div>
            {cooldownLeft > 0 ? (
              <p role="联盟互助-冷却提示" className="text-[11px] text-warn">
                {H.cooldownHint(formatDurationText(cooldownLeft))}
              </p>
            ) : maxRequestable <= 0 ? (
              <p className="text-[11px] text-warn">{H.dailyExhausted}</p>
            ) : (
              <p className="text-[10.5px] text-faint">{H.requestNote}</p>
            )}
          </form>
        )}
      </section>

      <section role="联盟互助-求助列表" className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <h4 className="text-[12px] font-semibold text-fg">{H.listTitle}</h4>
          {ineligibleText ? <span className="text-[11px] text-warn">{ineligibleText}</span> : null}
        </div>
        {requests.filter((r) => r.requesterId !== myId).length === 0 ? (
          <p className="rounded border border-line-soft bg-panel-2 py-4 text-center text-[12px] text-faint">
            {H.emptyList}
          </p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {requests
              .filter((r) => r.requesterId !== myId)
              .map((req) => (
                <AllianceHelpRequestCard
                  key={req.id}
                  request={req}
                  now={now}
                  feePercent={state.feePercent}
                  isMine={false}
                  canDonate={elig.eligible}
                  ineligibleText={ineligibleText}
                  busy={busy}
                  cities={cities}
                  selectedCityId={donorCityId}
                  onSelectCity={setDonorCityId}
                  onDonate={helps.donateHelp}
                  onCancel={(id) => void helps.cancelHelp(id)}
                  onLocate={onLocate}
                />
              ))}
          </div>
        )}
      </section>

      <section role="联盟互助-近期记录" className="flex shrink-0 flex-col gap-1 pb-1">
        <h4 className="text-[12px] font-semibold text-fg">{H.recentTitle}</h4>
        {recentDonations.length === 0 ? (
          <p className="py-2 text-center text-[11.5px] text-faint">{H.emptyDonations}</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {recentDonations.map((d) => (
              <li
                key={d.id}
                className="flex flex-wrap items-center justify-between gap-1 rounded border border-line-soft bg-panel px-2 py-1 text-[11.5px]"
              >
                <span className="text-fg">
                  {H.donationLine(
                    d.donorUsername,
                    d.recipientUsername,
                    d.amount.toLocaleString(),
                    H.resourceLabel[d.resource] ?? d.resource,
                    d.delivered.toLocaleString(),
                  )}
                  {d.rewardGold > 0 ? <span className="ml-1 text-gold">+{d.rewardGold}G</span> : null}
                </span>
                <span className="font-mono text-[10.5px] text-faint">{formatReportTime(d.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
