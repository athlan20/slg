// 联盟资源求助与捐助会话切片（v168，AISLG-350）：查询、发起、取消、捐助，监听 PUSH_ALLIANCE_HELP 自动刷新。

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { ApiClient } from '../api/client';
import {
  Op,
  type ErrorCode,
  type GetAllianceHelpsResponseData,
  type HelpResource,
  type PushAllianceHelpData,
} from '../api/protocol';
import { getCopy } from '../i18n/bundle';

export interface AllianceHelpError {
  code?: ErrorCode;
  message?: string;
  data?: Record<string, unknown>;
}

export interface AllianceHelpSession {
  state: GetAllianceHelpsResponseData | null;
  busy: boolean;
  error: AllianceHelpError | null;
  done: string | null;
  badge: number;
  refresh: () => Promise<void>;
  requestHelp: (args: { resource: HelpResource; amount: number; cityId?: string }) => Promise<boolean>;
  cancelHelp: (requestId: string) => Promise<boolean>;
  donateHelp: (args: {
    requestId: string;
    amount?: number;
    donateAll?: boolean;
    cityId?: string;
  }) => Promise<boolean>;
  onPush: (data: PushAllianceHelpData) => void;
  clearFeedback: () => void;
  clear: () => void;
}

export function useAllianceHelpSession(
  clientRef: RefObject<ApiClient | null>,
  online: boolean,
  inAlliance: boolean,
  myId: string | null,
): AllianceHelpSession {
  const [state, setState] = useState<GetAllianceHelpsResponseData | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AllianceHelpError | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const onlineRef = useRef(online);
  onlineRef.current = online;

  const refresh = useCallback(async () => {
    const client = clientRef.current;
    if (!client || !onlineRef.current) return;
    const res = await client.request(Op.GET_ALLIANCE_HELPS, {});
    if (res.ok) {
      setState(res.data as unknown as GetAllianceHelpsResponseData);
    }
  }, [clientRef]);

  useEffect(() => {
    if (online && inAlliance) {
      void refresh();
    } else if (!online || !inAlliance) {
      setState(null);
    }
  }, [online, inAlliance, refresh]);

  const requestHelp = useCallback(
    async (args: { resource: HelpResource; amount: number; cityId?: string }): Promise<boolean> => {
      const client = clientRef.current;
      if (!client || !onlineRef.current) return false;
      setBusy(true);
      setError(null);
      setDone(null);
      try {
        const res = await client.request(Op.ALLIANCE_HELP_REQUEST, {
          resource: args.resource,
          amount: args.amount,
          ...(args.cityId ? { cityId: args.cityId } : {}),
        });
        if (!res.ok) {
          setError({ code: res.error?.code, message: res.error?.message, data: res.data });
          await refresh();
          return false;
        }
        setDone(getCopy().ALLIANCE_COPY.help.doneRequested);
        await refresh();
        return true;
      } finally {
        setBusy(false);
      }
    },
    [clientRef, refresh],
  );

  const cancelHelp = useCallback(
    async (requestId: string): Promise<boolean> => {
      const client = clientRef.current;
      if (!client || !onlineRef.current) return false;
      setBusy(true);
      setError(null);
      setDone(null);
      try {
        const res = await client.request(Op.ALLIANCE_HELP_CANCEL, { requestId });
        if (!res.ok) {
          setError({ code: res.error?.code, message: res.error?.message, data: res.data });
          await refresh();
          return false;
        }
        setDone(getCopy().ALLIANCE_COPY.help.doneCancelled);
        await refresh();
        return true;
      } finally {
        setBusy(false);
      }
    },
    [clientRef, refresh],
  );

  const donateHelp = useCallback(
    async (args: {
      requestId: string;
      amount?: number;
      donateAll?: boolean;
      cityId?: string;
    }): Promise<boolean> => {
      const client = clientRef.current;
      if (!client || !onlineRef.current) return false;
      setBusy(true);
      setError(null);
      setDone(null);
      try {
        const res = await client.request(Op.ALLIANCE_HELP_DONATE, {
          requestId: args.requestId,
          ...(args.donateAll ? { donateAll: true } : {}),
          ...(args.amount !== undefined ? { amount: args.amount } : {}),
          ...(args.cityId ? { cityId: args.cityId } : {}),
        });
        if (!res.ok) {
          setError({ code: res.error?.code, message: res.error?.message, data: res.data });
          await refresh();
          return false;
        }
        const payload = res.data as {
          delivered?: number;
          fee?: number;
          firstDonateRewardGold?: number;
        };
        const reward = Number(payload.firstDonateRewardGold ?? 0);
        const delivered = Number(payload.delivered ?? 0);
        setDone(getCopy().ALLIANCE_COPY.help.doneDonated(delivered, reward));
        await refresh();
        return true;
      } finally {
        setBusy(false);
      }
    },
    [clientRef, refresh],
  );

  const onPush = useCallback(
    (_data: PushAllianceHelpData) => {
      if (onlineRef.current) {
        void refresh();
      }
    },
    [refresh],
  );

  const clearFeedback = useCallback(() => {
    setError(null);
    setDone(null);
  }, []);

  const clear = useCallback(() => {
    setState(null);
    setError(null);
    setDone(null);
    setBusy(false);
  }, []);

  const badge = state?.requests.filter((r) => r.status === 'open' && r.requesterId !== myId).length ?? 0;

  return {
    state,
    busy,
    error,
    done,
    badge,
    refresh,
    requestHelp,
    cancelHelp,
    donateHelp,
    onPush,
    clearFeedback,
    clear,
  };
}
