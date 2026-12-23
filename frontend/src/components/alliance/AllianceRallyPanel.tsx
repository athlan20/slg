/** 联盟集结列表面板（AISLG-348）：展示进行中的集结卡片、待命倒计时/统一到达时刻、
 *  参战名单与兵力、总兵力与冲车占比（实时预计城防伤害与波数）、加入/退出、
 *  管理者专属「发起总攻 / 踢出 / 解散 / 整体撤回」。
 */

import { useEffect, useState } from 'react';
import {
  TROOP_KINDS,
  type AllianceRallyView,
  type CityView,
  type TroopKind,
} from '../../api/protocol';
import { formatClock, formatDurationText } from '../../api/format';
import { useCopy } from '../../i18n/bundle';
import { useNow } from '../../state/useNow';
import type { AllianceRallySession } from '../../state/allianceRallySession';
import { AllianceRallyJoinForm } from './AllianceRallyJoinForm';

interface AllianceRallyPanelProps {
  rallies: AllianceRallySession;
  myId: string | null;
  myRole: 'leader' | 'vice' | 'member' | null;
  city: CityView | null;
  onLocate: (x: number, y: number) => void;
}

export function AllianceRallyPanel({ rallies, myId, myRole, city, onLocate }: AllianceRallyPanelProps) {
  const { ALLIANCE_COPY } = useCopy();
  const R = ALLIANCE_COPY.rally;
  const { state, busy, error, done } = rallies;
  const isManager = myRole === 'leader' || myRole === 'vice';
  const [joiningId, setJoiningId] = useState<string | null>(null);
  const now = useNow((state?.rallies.length ?? 0) > 0);

  useEffect(() => {
    void rallies.refresh();
  }, [rallies.refresh]);

  const errorText = error
    ? (error.code ? R.errors[error.code] : undefined) ?? error.message ?? R.errors.fallback
    : null;

  return (
    <div role="联盟集结面板" className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-0.5">
      <div role="联盟集结面板-提示" className="flex shrink-0 items-center justify-between text-[11.5px] text-dim">
        <span>{R.rules(state?.limits.maxActivePerAlliance ?? 2, state?.limits.maxMembersPerRally ?? 5)}</span>
        <button
          type="button"
          role="联盟集结面板-刷新"
          disabled={busy}
          onClick={() => void rallies.refresh()}
          className="cursor-pointer rounded border border-line px-2 py-0.5 text-[11px] text-dim hover:text-fg disabled:opacity-40"
        >
          {R.refresh}
        </button>
      </div>
      {errorText ? (
        <p role="联盟集结面板-错误" className="rounded border border-line-soft bg-panel-2 px-2 py-1 text-[12px] text-st-error">
          {errorText}
        </p>
      ) : null}
      {!errorText && done ? (
        <p role="联盟集结面板-完成" className="rounded border border-line-soft bg-panel-2 px-2 py-1 text-[12px] text-accent">
          {done}
        </p>
      ) : null}
      {!state ? (
        <p className="py-6 text-center text-[13px] text-faint">{ALLIANCE_COPY.modal.loading}</p>
      ) : state.rallies.length === 0 ? (
        <p role="联盟集结面板-空态" className="py-6 text-center text-[13px] text-faint">
          {R.empty}
        </p>
      ) : (
        <div role="联盟集结列表" className="flex flex-col gap-2">
          {state.rallies.map((rally) => (
            <RallyCard
              key={rally.id}
              rally={rally}
              myId={myId}
              isManager={isManager}
              city={city}
              busy={busy}
              now={now}
              joining={joiningId === rally.id}
              onStartJoin={() => setJoiningId(rally.id)}
              onCancelJoin={() => setJoiningId(null)}
              onJoin={(troops, cityId) => rallies.join({ rallyId: rally.id, cityId, troops })}
              onLeave={() => void rallies.leave(rally.id)}
              onKick={(accountId) => void rallies.kick(rally.id, accountId)}
              onDisband={() => void rallies.disband(rally.id)}
              onLaunch={() => void rallies.launch(rally.id)}
              onRecall={() => void rallies.recall(rally.id)}
              onLocate={onLocate}
            />
          ))}
        </div>
      )}
    </div>
  );
}

interface RallyCardProps {
  rally: AllianceRallyView;
  myId: string | null;
  isManager: boolean;
  city: CityView | null;
  busy: boolean;
  now: number;
  joining: boolean;
  onStartJoin: () => void;
  onCancelJoin: () => void;
  onJoin: (troops: Partial<Record<TroopKind, number>>, cityId?: string) => Promise<boolean>;
  onLeave: () => void;
  onKick: (accountId: string) => void;
  onDisband: () => void;
  onLaunch: () => void;
  onRecall: () => void;
  onLocate: (x: number, y: number) => void;
}

function RallyCard({
  rally,
  myId,
  isManager,
  city,
  busy,
  now,
  joining,
  onStartJoin,
  onCancelJoin,
  onJoin,
  onLeave,
  onKick,
  onDisband,
  onLaunch,
  onRecall,
  onLocate,
}: RallyCardProps) {
  const { ALLIANCE_COPY, TROOP_LABEL } = useCopy();
  const R = ALLIANCE_COPY.rally;
  const joined = rally.members.some((m) => m.accountId === myId);
  const full = rally.members.length >= rally.maxMembers;
  const isGathering = rally.status === 'gathering';
  const isMarching = rally.status === 'marching';
  const isCreator = rally.creatorId === myId;
  const countdownSec = isGathering
    ? Math.max(0, Math.ceil((Date.parse(rally.expiresAt) - now) / 1000))
    : rally.arriveAt
      ? Math.max(0, Math.ceil((Date.parse(rally.arriveAt) - now) / 1000))
      : 0;
  const ramPct = Math.round(rally.summary.ramCountRatio * 1000) / 10;

  return (
    <section role="联盟集结卡片" className="rounded border border-line-soft bg-panel p-2.5">
      <div role="联盟集结卡片-头部" className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${
              isGathering ? 'border-accent text-accent' : 'border-warn text-warn'
            }`}
          >
            {R.statusLabel[rally.status] ?? rally.status}
          </span>
          <span className="truncate text-[13px] font-semibold text-fg">{rally.targetName}</span>
          <button
            type="button"
            role="联盟集结卡片-定位"
            onClick={() => onLocate(rally.x, rally.y)}
            className="cursor-pointer font-mono text-[11px] text-accent hover:underline"
          >
            ({rally.x},{rally.y})
          </button>
          <span className="rounded bg-panel-2 px-1.5 py-0.5 text-[11px] text-dim">
            {R.taskLabel[rally.task] ?? rally.task}
          </span>
        </div>
        <span className="font-mono text-[11.5px] text-dim tabular-nums">
          {isGathering
            ? R.gatherCountdown(formatDurationText(countdownSec))
            : rally.arriveAt
              ? R.arriveCountdown(formatClock(rally.arriveAt), formatDurationText(countdownSec))
              : ''}
        </span>
      </div>

      <div role="联盟集结卡片-汇总" className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-dim">
        <span>{R.leader(rally.creatorUsername)}</span>
        <span>{R.memberCount(rally.members.length, rally.maxMembers)}</span>
        <span>{R.totalUnits(rally.summary.totalUnits)}</span>
        <span className={rally.summary.ramCount > 0 ? 'text-accent' : 'text-warn'}>
          {R.ramSummary(rally.summary.ramCount, ramPct, rally.summary.estimatedSiegeDamage, rally.summary.estimatedWavesCurrent ?? rally.summary.estimatedWavesFullWall)}
        </span>
        {isGathering && rally.summary.slowestTravelSeconds !== null ? (
          <span>{R.slowestTravel(formatDurationText(rally.summary.slowestTravelSeconds))}</span>
        ) : null}
      </div>

      <div role="联盟集结卡片-成员列表" className="mt-2 flex flex-col gap-1">
        {rally.members.length === 0 ? (
          <p className="text-[11.5px] text-faint">{R.noMembers}</p>
        ) : (
          rally.members.map((m) => (
            <div key={m.id} role="联盟集结卡片-成员项" className="flex items-center justify-between gap-2 rounded bg-panel-2 px-2 py-1 text-[11.5px]">
              <div className="min-w-0 truncate">
                <span className="font-medium text-fg">{m.username}</span>
                <span className="ml-1.5 text-faint">
                  {m.fromCityName} ({m.fromX},{m.fromY})
                </span>
                {m.heroName ? <span className="ml-1.5 text-accent">[{m.heroName}]</span> : null}
                <span className="ml-2 font-mono text-dim">
                  {TROOP_KINDS.filter((k) => (m.troops[k] ?? 0) > 0)
                    .map((k) => `${TROOP_LABEL[k].short}${m.troops[k]}`)
                    .join(' ')}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="font-mono text-[11px] text-faint">{formatDurationText(m.travelSeconds)}</span>
                {isGathering && isManager && m.accountId !== myId ? (
                  <button
                    type="button"
                    role="联盟集结卡片-踢出"
                    disabled={busy}
                    onClick={() => onKick(m.accountId)}
                    className="cursor-pointer text-[11px] text-st-error hover:underline disabled:opacity-40"
                  >
                    {R.kick}
                  </button>
                ) : null}
              </div>
            </div>
          ))
        )}
      </div>

      {joining ? (
        <AllianceRallyJoinForm
          rallyId={rally.id}
          isCreator={isCreator}
          city={city}
          busy={busy}
          onSubmit={onJoin}
          onCancel={onCancelJoin}
        />
      ) : null}

      <div role="联盟集结卡片-操作" className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
        {isGathering && !joined && !full && !joining ? (
          <button
            type="button"
            role="联盟集结卡片-加入"
            disabled={busy}
            onClick={onStartJoin}
            className="btn px-2.5 py-0.5 text-[11.5px] disabled:opacity-40"
          >
            {R.join}
          </button>
        ) : null}
        {isGathering && joined ? (
          <button
            type="button"
            role="联盟集结卡片-退出"
            disabled={busy}
            onClick={onLeave}
            className="cursor-pointer rounded border border-line px-2 py-0.5 text-[11.5px] text-dim hover:text-fg disabled:opacity-40"
          >
            {R.leave}
          </button>
        ) : null}
        {isGathering && isManager ? (
          <>
            <button
              type="button"
              role="联盟集结卡片-解散"
              disabled={busy}
              onClick={onDisband}
              className="cursor-pointer rounded border border-line px-2 py-0.5 text-[11.5px] text-st-error hover:bg-st-error/10 disabled:opacity-40"
            >
              {R.disband}
            </button>
            <button
              type="button"
              role="联盟集结卡片-总攻"
              disabled={busy || rally.members.length === 0}
              onClick={onLaunch}
              className="cursor-pointer rounded border border-warn bg-warn/15 px-2.5 py-0.5 text-[11.5px] font-medium text-warn hover:bg-warn/25 disabled:opacity-40"
            >
              {R.launch}
            </button>
          </>
        ) : null}
        {isMarching && isManager ? (
          <button
            type="button"
            role="联盟集结卡片-撤回"
            disabled={busy}
            onClick={onRecall}
            className="cursor-pointer rounded border border-st-error px-2.5 py-0.5 text-[11.5px] text-st-error hover:bg-st-error/10 disabled:opacity-40"
          >
            {R.recall}
          </button>
        ) : null}
      </div>
    </section>
  );
}
