/** 情报页「动态」专用事件流（AISLG-347）：
 *  在服务端传入 excludeInitiator='agent' 查询（保留系统/战斗事件 initiator=null 与玩家事件），
 *  避免挂 Agent 的高频刷野账号在前端空翻几万条日志才能看到 pvp_raid 等关键动态。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toSessionEvent } from '../api/mapping';
import type { EventView } from '../api/protocol';
import type { SessionEvent } from '../types';
import type { GameSession } from './useGameSession';

const INTEL_EVENTS_PAGE_SIZE = 20;

export function useIntelEvents(session: Pick<GameSession, 'account' | 'connection' | 'events' | 'queryEvents'>) {
  const { account, connection, events: sessionEvents, queryEvents } = session;
  const accountId = account?.accountId ?? null;
  const [serverEvents, setServerEvents] = useState<SessionEvent[]>([]);
  const [exhausted, setExhausted] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const loadingRef = useRef(false);
  const cursorRef = useRef<number | null>(null);
  const serverEventsRef = useRef<SessionEvent[]>([]);
  useEffect(() => {
    serverEventsRef.current = serverEvents;
  }, [serverEvents]);

  const fetchInitial = useCallback(async () => {
    if (!accountId || connection !== 'online' || loadingRef.current) {
      return;
    }
    loadingRef.current = true;
    cursorRef.current = null;
    try {
      const views = await queryEvents({ limit: INTEL_EVENTS_PAGE_SIZE, excludeInitiator: 'agent' });
      if (views === null) {
        return;
      }
      setExhausted(views.length < INTEL_EVENTS_PAGE_SIZE);
      // 服务端按 id 倒序返回；EventsPanel 内部按正序存放、渲染时倒转
      setServerEvents(views.slice().reverse().map((v: EventView) => toSessionEvent(v)));
    } finally {
      loadingRef.current = false;
    }
  }, [accountId, connection, queryEvents]);

  useEffect(() => {
    setServerEvents([]);
    setExhausted(false);
    cursorRef.current = null;
    if (accountId && connection === 'online') {
      void fetchInitial();
    }
  }, [accountId, connection, fetchInitial]);

  const loadOlder = useCallback(async () => {
    if (!accountId || connection !== 'online' || loadingRef.current || exhausted) {
      return;
    }
    const ids = serverEventsRef.current.map((e) => e.id).filter((id) => id > 0);
    if (ids.length === 0) {
      return;
    }
    const beforeId = Math.min(...ids);
    if (cursorRef.current === beforeId) {
      return;
    }
    cursorRef.current = beforeId;
    loadingRef.current = true;
    setLoadingOlder(true);
    try {
      const views = await queryEvents({
        limit: INTEL_EVENTS_PAGE_SIZE,
        beforeId,
        excludeInitiator: 'agent',
      });
      if (views === null) {
        cursorRef.current = null;
        return;
      }
      if (views.length < INTEL_EVENTS_PAGE_SIZE) {
        setExhausted(true);
      }
      if (views.length === 0) {
        return;
      }
      const page = views.slice().reverse().map((v: EventView) => toSessionEvent(v));
      setServerEvents((prev) => {
        const known = new Set(prev.map((e) => e.id));
        const fresh = page.filter((e) => !known.has(e.id));
        return [...fresh, ...prev];
      });
    } catch {
      cursorRef.current = null;
    } finally {
      loadingRef.current = false;
      setLoadingOlder(false);
    }
  }, [accountId, connection, exhausted, queryEvents]);

  // 将会话里实时新到的非 agent 事件并入（保持时间正序、按 id 去重）
  const merged = useMemo(() => {
    const incoming = sessionEvents.filter((e) => e.actor !== 'agent' && e.id > 0);
    if (incoming.length === 0) {
      return serverEvents;
    }
    const maxServerId = serverEvents.reduce((max, e) => Math.max(max, e.id), 0);
    const newer = incoming.filter((e) => e.id > maxServerId);
    if (newer.length === 0) {
      return serverEvents;
    }
    const byId = new Map<number, SessionEvent>();
    for (const e of serverEvents) byId.set(e.id, e);
    for (const e of newer) byId.set(e.id, e);
    return [...byId.values()].sort((a, b) => a.id - b.id);
  }, [serverEvents, sessionEvents]);

  return {
    events: merged,
    hasMoreEvents: !exhausted,
    loadingOlder,
    loadOlder,
  };
}
