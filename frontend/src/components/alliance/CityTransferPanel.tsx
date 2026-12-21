/** 固定城联盟转让面板（v162，AISLG-343）：发起申请（仅固定城可选 + 同盟成员 + 二次确认）、待接收/已发出列表与历史记录。 */

import { useEffect, useState } from 'react';
import { formatDurationText, formatReportTime } from '../../api/format';
import type { AllianceMemberView, CityTransferView, GetAllianceResponseData } from '../../api/protocol';
import { useCopy } from '../../i18n/bundle';
import { tName } from '../../i18n/names';
import type { CityTransferSession } from '../../state/cityTransferSession';
import type { CityList } from '../../state/useCityList';

interface CityTransferPanelProps {
  transfers: CityTransferSession;
  allianceState: GetAllianceResponseData;
  myId: string | null;
  cityList: CityList;
}

function formatTransferError(
  error: NonNullable<CityTransferSession['error']>,
  dict: Record<string, string>,
): string {
  const base = (error.code && dict[error.code]) || error.message || dict.fallback;
  const retry = typeof error.data?.retryAfterSeconds === 'number' ? error.data.retryAfterSeconds : null;
  const dur = typeof error.data?.durability === 'number' ? error.data.durability : null;
  if (retry !== null && retry > 0) {
    return `${base}（${formatDurationText(retry)}）`;
  }
  if (dur !== null) {
    return `${base}（${dur}/100）`;
  }
  return base;
}

export function CityTransferPanel({ transfers, allianceState, myId, cityList }: CityTransferPanelProps) {
  const { ALLIANCE_COPY } = useCopy();
  const T = ALLIANCE_COPY.transfer;
  const fixedCities = cityList.cities.filter((c) => !c.isMain && c.kind === 'fixed');
  const members: AllianceMemberView[] = (allianceState.alliance?.members ?? []).filter((m) => m.accountId !== myId);

  const [selectedCityId, setSelectedCityId] = useState<string>('');
  const [selectedMemberId, setSelectedMemberId] = useState<string>('');
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    void transfers.refresh();
  }, [transfers.refresh]);

  useEffect(() => {
    if (transfers.preselectCityId && fixedCities.some((c) => c.id === transfers.preselectCityId)) {
      setSelectedCityId(transfers.preselectCityId);
      transfers.setPreselectCityId(null);
    } else if (!selectedCityId && fixedCities.length > 0) {
      setSelectedCityId(fixedCities[0].id);
    } else if (selectedCityId && !fixedCities.some((c) => c.id === selectedCityId)) {
      setSelectedCityId(fixedCities[0]?.id ?? '');
    }
  }, [fixedCities, selectedCityId, transfers.preselectCityId, transfers.setPreselectCityId]);

  useEffect(() => {
    if (!selectedMemberId && members.length > 0) {
      setSelectedMemberId(members[0].accountId);
    } else if (selectedMemberId && !members.some((m) => m.accountId === selectedMemberId)) {
      setSelectedMemberId(members[0]?.accountId ?? '');
    }
  }, [members, selectedMemberId]);

  const selectedCity = fixedCities.find((c) => c.id === selectedCityId) ?? null;
  const selectedMember = members.find((m) => m.accountId === selectedMemberId) ?? null;
  const canCreate = !transfers.busy && Boolean(selectedCity && selectedMember);

  const incoming = transfers.state?.incoming ?? [];
  const sent = transfers.state?.sent ?? [];
  const history = transfers.state?.history ?? [];

  return (
    <div role="固定城转让面板" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-1 text-[12px]">
      <p role="固定城转让-规则说明" className="rounded border border-line-soft bg-panel-2 px-2 py-1.5 text-[11.5px] leading-relaxed text-dim">
        {T.rulesHint}
      </p>
      {transfers.error ? (
        <p role="固定城转让-错误" className="rounded border border-line-soft bg-panel-2 px-2 py-1.5 text-st-error">
          {formatTransferError(transfers.error, T.errors)}
        </p>
      ) : null}
      {!transfers.error && transfers.done ? (
        <p role="固定城转让-完成" className="rounded border border-line-soft bg-panel-2 px-2 py-1.5 text-accent">
          {transfers.done}
        </p>
      ) : null}

      <section role="固定城转让-发起区" className="flex flex-col gap-1.5 rounded border border-line-soft bg-panel-2 p-2">
        <h4 className="font-medium text-fg">{T.createTitle}</h4>
        {fixedCities.length === 0 ? (
          <p className="text-faint">{T.noFixedCities}</p>
        ) : members.length === 0 ? (
          <p className="text-faint">{T.noMembers}</p>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              <label className="flex flex-col gap-0.5 text-[11px] text-dim">
                <span>{T.cityLabel}</span>
                <select
                  role="固定城转让-选择城池"
                  value={selectedCityId}
                  onChange={(e) => {
                    setSelectedCityId(e.target.value);
                    setConfirming(false);
                  }}
                  className="rounded border border-line bg-panel px-2 py-1 text-[12px] text-fg"
                >
                  {fixedCities.map((c) => (
                    <option key={c.id} value={c.id}>
                      {tName(c.name)} ({c.x ?? '?'},{c.y ?? '?'}) Lv.{c.level}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-0.5 text-[11px] text-dim">
                <span>{T.memberLabel}</span>
                <select
                  role="固定城转让-选择盟友"
                  value={selectedMemberId}
                  onChange={(e) => {
                    setSelectedMemberId(e.target.value);
                    setConfirming(false);
                  }}
                  className="rounded border border-line bg-panel px-2 py-1 text-[12px] text-fg"
                >
                  {members.map((m) => (
                    <option key={m.accountId} value={m.accountId}>
                      {m.username} (Gov Lv.{m.governmentLevel})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {confirming && selectedCity && selectedMember ? (
              <div role="固定城转让-二次确认" className="flex flex-wrap items-center gap-2 rounded border border-warn/40 bg-panel px-2 py-1.5">
                <p className="min-w-0 flex-1 text-[11.5px] text-warn">
                  {T.confirmPrompt(tName(selectedCity.name), selectedMember.username)}
                </p>
                <button
                  type="button"
                  role="固定城转让-确认发起"
                  disabled={!canCreate}
                  onClick={async () => {
                    const ok = await transfers.create(selectedCity.id, selectedMember.accountId);
                    if (ok) setConfirming(false);
                  }}
                  className="btn cursor-pointer px-2 py-0.5 text-[11px]"
                >
                  {T.confirmYes}
                </button>
                <button
                  type="button"
                  role="固定城转让-取消确认"
                  onClick={() => setConfirming(false)}
                  className="cursor-pointer rounded border border-line px-2 py-0.5 text-[11px] text-dim hover:text-fg"
                >
                  {T.confirmNo}
                </button>
              </div>
            ) : (
              <div>
                <button
                  type="button"
                  role="固定城转让-发起按钮"
                  disabled={!canCreate}
                  onClick={() => {
                    transfers.clearFeedback();
                    setConfirming(true);
                  }}
                  className="btn cursor-pointer px-3 py-1 text-[12px]"
                >
                  {T.submit}
                </button>
              </div>
            )}
          </>
        )}
      </section>

      <section role="固定城转让-待接收列表" className="flex flex-col gap-1">
        <h4 className="font-medium text-dim">{T.incomingTitle} ({incoming.length})</h4>
        {incoming.length === 0 ? (
          <p className="text-faint">{T.emptyPending}</p>
        ) : (
          incoming.map((item) => (
            <TransferRow
              key={item.id}
              item={item}
              statusText={T.statusLabel[item.status] ?? item.status}
              expiresText={T.expiresAt(formatReportTime(item.expiresAt))}
              actions={
                <>
                  <button
                    type="button"
                    role="固定城转让-确认接收"
                    disabled={transfers.busy}
                    onClick={() => void transfers.respond(item.id, true)}
                    className="btn cursor-pointer px-2 py-0.5 text-[11px]"
                  >
                    {T.accept}
                  </button>
                  <button
                    type="button"
                    role="固定城转让-拒绝"
                    disabled={transfers.busy}
                    onClick={() => void transfers.respond(item.id, false)}
                    className="cursor-pointer rounded border border-line px-2 py-0.5 text-[11px] text-dim hover:text-st-error"
                  >
                    {T.reject}
                  </button>
                </>
              }
            />
          ))
        )}
      </section>

      <section role="固定城转让-已发出列表" className="flex flex-col gap-1">
        <h4 className="font-medium text-dim">{T.sentTitle} ({sent.length})</h4>
        {sent.length === 0 ? (
          <p className="text-faint">{T.emptyPending}</p>
        ) : (
          sent.map((item) => (
            <TransferRow
              key={item.id}
              item={item}
              statusText={T.statusLabel[item.status] ?? item.status}
              expiresText={T.expiresAt(formatReportTime(item.expiresAt))}
              actions={
                <button
                  type="button"
                  role="固定城转让-撤回"
                  disabled={transfers.busy}
                  onClick={() => void transfers.cancel(item.id)}
                  className="cursor-pointer rounded border border-line px-2 py-0.5 text-[11px] text-dim hover:text-fg"
                >
                  {T.cancel}
                </button>
              }
            />
          ))
        )}
      </section>

      <section role="固定城转让-历史记录" className="flex flex-col gap-1">
        <h4 className="font-medium text-dim">{T.historyTitle}</h4>
        {history.length === 0 ? (
          <p className="text-faint">{T.emptyHistory}</p>
        ) : (
          history.map((item) => (
            <TransferRow
              key={item.id}
              item={item}
              statusText={T.statusLabel[item.status] ?? item.status}
              expiresText={item.resolvedAt ? formatReportTime(item.resolvedAt) : formatReportTime(item.createdAt)}
            />
          ))
        )}
      </section>
    </div>
  );
}

function TransferRow({
  item,
  statusText,
  expiresText,
  actions,
}: {
  item: CityTransferView;
  statusText: string;
  expiresText: string;
  actions?: React.ReactNode;
}) {
  return (
    <div role="固定城转让-记录行" className="flex flex-wrap items-center gap-2 rounded border border-line-soft bg-panel-2 px-2 py-1.5">
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium text-fg">
          {tName(item.cityName)} ({item.x},{item.y}) · {item.fromUsername} → {item.toUsername}
        </p>
        <p className="truncate font-mono text-[11px] text-faint">
          {statusText} · {expiresText}
        </p>
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
    </div>
  );
}
