// 固定城联盟转让的会话切片（v162，AISLG-343）：查询、发起、撤回、确认/拒绝，监听 PUSH_CITY_TRANSFER 自动刷新。

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ApiClient } from '../api/client';
import {
  Op,
  type ErrorCode,
  type GetCityTransfersResponseData,
  type PushCityTransferData,
} from '../api/protocol';
import { getCopy } from '../i18n/bundle';

export interface CityTransferError {
  code?: ErrorCode;
  message?: string;
  data?: Record<string, unknown>;
}

export interface CityTransferSession {
  state: GetCityTransfersResponseData | null;
  busy: boolean;
  error: CityTransferError | null;
  done: string | null;
  badge: number;
  /** 预选发起转让的固定城 id（从城池菜单快捷跳转时写入） */
  preselectCityId: string | null;
  setPreselectCityId: (id: string | null) => void;
  refresh: () => Promise<void>;
  create: (cityId: string, toAccountId: string) => Promise<boolean>;
  cancel: (transferId: string) => Promise<boolean>;
  respond: (transferId: string, accept: boolean) => Promise<boolean>;
  onPush: (data: PushCityTransferData) => void;
  clearFeedback: () => void;
  clear: () => void;
}

const EMPTY_STATE: GetCityTransfersResponseData = { incoming: [], sent: [], history: [] };

export function useCityTransferSession(
  clientRef: RefObject<ApiClient | null>,
  online: boolean,
  inAlliance: boolean,
): CityTransferSession {
  const [state, setState] = useState<GetCityTransfersResponseData | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<CityTransferError | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [preselectCityId, setPreselectCityId] = useState<string | null>(null);
  const onlineRef = useRef(online);
  onlineRef.current = online;

  const refresh = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !onlineRef.current) return;
    const res = await client.request(Op.GET_CITY_TRANSFERS, {});
    if (res.ok) {
      setState(res.data as unknown as GetCityTransfersResponseData);
    }
  }, [clientRef]);

  useEffect(() => {
    if (online && inAlliance) {
      void refresh();
    } else if (!online) {
      setState(null);
    }
  }, [online, inAlliance, refresh]);

  const runAction = useCallback(
    async (
      op: Op,
      payload: Record<string, unknown>,
      doneText: () => string,
    ): Promise<boolean> => {
      const client = clientRef.current;
      if (!client || !onlineRef.current) return false;
      setBusy(true);
      setError(null);
      setDone(null);
      try {
        const res = await client.request(op, payload);
        if (!res.ok) {
          setError({
            code: res.error?.code,
            message: res.error?.message,
            data: res.data,
          });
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
    (cityId: string, toAccountId: string) =>
      runAction(
        Op.CITY_TRANSFER_CREATE,
        { cityId, toAccountId },
        () => getCopy().ALLIANCE_COPY.transfer.doneCreated,
      ),
    [runAction],
  );

  const cancel = useCallback(
    (transferId: string) =>
      runAction(
        Op.CITY_TRANSFER_CANCEL,
        { transferId },
        () => getCopy().ALLIANCE_COPY.transfer.doneCancelled,
      ),
    [runAction],
  );

  const respond = useCallback(
    (transferId: string, accept: boolean) =>
      runAction(
        Op.CITY_TRANSFER_RESPOND,
        { transferId, accept },
        () => (accept ? getCopy().ALLIANCE_COPY.transfer.doneAccepted : getCopy().ALLIANCE_COPY.transfer.doneRejected),
      ),
    [runAction],
  );

  const onPush = useCallback(
    (_data: PushCityTransferData) => {
      void refresh();
    },
    [refresh],
  );

  const clearFeedback = useCallback(() => {
    setError(null);
    setDone(null);
  }, []);

  const clear = useCallback(() => {
    setState(EMPTY_STATE);
    setBusy(false);
    setError(null);
    setDone(null);
    setPreselectCityId(null);
  }, []);

  return {
    state,
    busy,
    error,
    done,
    badge: state?.incoming.length ?? 0,
    preselectCityId,
    setPreselectCityId,
    refresh,
    create,
    cancel,
    respond,
    onPush,
    clearFeedback,
    clear,
  };
}
