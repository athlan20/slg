// 联盟集结会话切片（v167，AISLG-348）：查询、创建、加入、退出、踢出、解散、发起总攻、整体撤回，监听 PUSH_ALLIANCE_RALLY 自动刷新。

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ApiClient } from '../api/client';
import {
  Op,
  type ErrorCode,
  type GetAllianceRalliesResponseData,
  type PushAllianceRallyData,
  type RallyTask,
  type TroopKind,
} from '../api/protocol';
import { getCopy } from '../i18n/bundle';

export interface AllianceRallyError {
  code?: ErrorCode;
  message?: string;
  data?: Record<string, unknown>;
}

export interface AllianceRallySession {
  state: GetAllianceRalliesResponseData | null;
  busy: boolean;
  error: AllianceRallyError | null;
  done: string | null;
  badge: number;
  openOnTab: boolean;
  setOpenOnTab: (open: boolean) => void;
  refresh: () => Promise<void>;
  create: (args: {
    x: number;
    y: number;
    task: RallyTask;
    fromCityId?: string;
    cityId?: string;
    troops?: Partial<Record<TroopKind, number>>;
    heroId?: string | null;
  }) => Promise<boolean>;
  join: (args: {
    rallyId: string;
    cityId?: string;
    troops: Partial<Record<TroopKind, number>>;
    heroId?: string | null;
  }) => Promise<boolean>;
  leave: (rallyId: string) => Promise<boolean>;
  kick: (rallyId: string, accountId: string) => Promise<boolean>;
  disband: (rallyId: string) => Promise<boolean>;
  launch: (rallyId: string) => Promise<boolean>;
  recall: (rallyId: string) => Promise<boolean>;
  onPush: (data: PushAllianceRallyData) => void;
  clearFeedback: () => void;
  clear: () => void;
}

export function useAllianceRallySession(
  clientRef: RefObject<ApiClient | null>,
  online: boolean,
  inAlliance: boolean,
): AllianceRallySession {
  const [state, setState] = useState<GetAllianceRalliesResponseData | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AllianceRallyError | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [openOnTab, setOpenOnTab] = useState(false);
  const onlineRef = useRef(online);
  onlineRef.current = online;

  const refresh = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !onlineRef.current) return;
    const res = await client.request(Op.GET_ALLIANCE_RALLIES, {});
    if (res.ok) {
      setState(res.data as unknown as GetAllianceRalliesResponseData);
    }
  }, [clientRef]);

  useEffect(() => {
    if (online && inAlliance) {
      void refresh();
    } else if (!online || !inAlliance) {
      setState(null);
    }
  }, [online, inAlliance, refresh]);

  const runAction = useCallback(
    async (op: Op, payload: Record<string, unknown>, doneText: () => string): Promise<boolean> => {
      const client = clientRef.current;
      if (!client || !onlineRef.current) return false;
      setBusy(true);
      setError(null);
      setDone(null);
      try {
        const res = await client.request(op, payload);
        if (!res.ok) {
          setError({ code: res.error?.code, message: res.error?.message, data: res.data });
          await refresh();
          return false;
        }
        setDone(doneText());
        await refresh();
        return true;
      } finally {
        setBusy(false);
      }
    },
    [clientRef, refresh],
  );

  const create = useCallback(
    (args: {
      x: number;
      y: number;
      task: RallyTask;
      fromCityId?: string;
      cityId?: string;
      troops?: Partial<Record<TroopKind, number>>;
      heroId?: string | null;
    }) =>
      runAction(
        Op.ALLIANCE_RALLY_CREATE,
        {
          x: args.x,
          y: args.y,
          task: args.task,
          ...(args.fromCityId ? { fromCityId: args.fromCityId } : {}),
          ...(args.cityId ? { cityId: args.cityId } : {}),
          ...(args.troops ? { troops: args.troops } : {}),
          ...(args.heroId ? { heroId: args.heroId } : {}),
        },
        () => getCopy().ALLIANCE_COPY.rally.doneCreated,
      ),
    [runAction],
  );

  const join = useCallback(
    (args: {
      rallyId: string;
      cityId?: string;
      troops: Partial<Record<TroopKind, number>>;
      heroId?: string | null;
    }) =>
      runAction(
        Op.ALLIANCE_RALLY_JOIN,
        {
          rallyId: args.rallyId,
          ...(args.cityId ? { cityId: args.cityId } : {}),
          troops: args.troops,
          ...(args.heroId ? { heroId: args.heroId } : {}),
        },
        () => getCopy().ALLIANCE_COPY.rally.doneJoined,
      ),
    [runAction],
  );

  const leave = useCallback(
    (rallyId: string) =>
      runAction(Op.ALLIANCE_RALLY_LEAVE, { rallyId }, () => getCopy().ALLIANCE_COPY.rally.doneLeft),
    [runAction],
  );

  const kick = useCallback(
    (rallyId: string, accountId: string) =>
      runAction(Op.ALLIANCE_RALLY_KICK, { rallyId, accountId }, () => getCopy().ALLIANCE_COPY.rally.doneKicked),
    [runAction],
  );

  const disband = useCallback(
    (rallyId: string) =>
      runAction(Op.ALLIANCE_RALLY_DISBAND, { rallyId }, () => getCopy().ALLIANCE_COPY.rally.doneDisbanded),
    [runAction],
  );

  const launch = useCallback(
    (rallyId: string) =>
      runAction(Op.ALLIANCE_RALLY_LAUNCH, { rallyId }, () => getCopy().ALLIANCE_COPY.rally.doneLaunched),
    [runAction],
  );

  const recall = useCallback(
    (rallyId: string) =>
      runAction(Op.ALLIANCE_RALLY_RECALL, { rallyId }, () => getCopy().ALLIANCE_COPY.rally.doneRecalled),
    [runAction],
  );

  const onPush = useCallback(
    (_data: PushAllianceRallyData) => {
      void refresh();
    },
    [refresh],
  );

  const clearFeedback = useCallback(() => {
    setError(null);
    setDone(null);
  }, []);

  const clear = useCallback(() => {
    setState(null);
    setBusy(false);
    setError(null);
    setDone(null);
    setOpenOnTab(false);
  }, []);

  return {
    state,
    busy,
    error,
    done,
    badge: state?.rallies.filter((r) => r.status === 'gathering').length ?? 0,
    openOnTab,
    setOpenOnTab,
    refresh,
    create,
    join,
    leave,
    kick,
    disband,
    launch,
    recall,
    onPush,
    clearFeedback,
    clear,
  };
}
