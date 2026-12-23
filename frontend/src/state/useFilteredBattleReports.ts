/** 情报页战报分类筛选与服务端分页（AISLG-347）：
 *  - 'all' 复用 worldSession.battleReports（保留未读角标与推送置顶行为）；
 *  - 'pvp' / 'city' 走 GET_BATTLE_REPORTS({ category, limit, beforeId })，挂 Agent 刷野也能一键翻出 PvP 战报。 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BattleReportCategory, BattleReportView } from '../api/protocol';
import type { WorldSession } from './worldSession';

const FILTERED_PAGE_SIZE = 20;

function matchesCategory(report: BattleReportView, category: Exclude<BattleReportCategory, 'all'>): boolean {
  if (category === 'pvp') {
    return report.kind === 'pvp_raid' || report.kind === 'pvp_conquest' || report.kind === 'pvp_wilderness';
  }
  return report.kind === 'pvp_raid' || report.kind === 'pvp_conquest' || report.kind === 'city_raid';
}

interface FilterState {
  reports: BattleReportView[];
  loading: boolean;
  loadingOlder: boolean;
  exhausted: boolean;
  loaded: boolean;
}

const EMPTY_STATE: FilterState = {
  reports: [],
  loading: false,
  loadingOlder: false,
  exhausted: false,
  loaded: false,
};

export function useFilteredBattleReports(world: WorldSession) {
  const [category, setCategory] = useState<BattleReportCategory>('all');
  const [states, setStates] = useState<Record<Exclude<BattleReportCategory, 'all'>, FilterState>>({
    pvp: EMPTY_STATE,
    city: EMPTY_STATE,
  });
  const statesRef = useRef(states);
  useEffect(() => {
    statesRef.current = states;
  }, [states]);

  const fetchCategory = useCallback(
    async (cat: Exclude<BattleReportCategory, 'all'>) => {
      setStates((prev) => ({ ...prev, [cat]: { ...prev[cat], loading: true } }));
      try {
        const reports = await world.queryBattleReports({ category: cat, limit: FILTERED_PAGE_SIZE });
        if (reports !== null) {
          setStates((prev) => ({
            ...prev,
            [cat]: {
              reports,
              loading: false,
              loadingOlder: false,
              exhausted: reports.length < FILTERED_PAGE_SIZE,
              loaded: true,
            },
          }));
        } else {
          setStates((prev) => ({ ...prev, [cat]: { ...prev[cat], loading: false } }));
        }
      } catch {
        setStates((prev) => ({ ...prev, [cat]: { ...prev[cat], loading: false } }));
      }
    },
    [world],
  );

  const loadOlderCategory = useCallback(
    async (cat: Exclude<BattleReportCategory, 'all'>) => {
      const current = statesRef.current[cat];
      if (current.loadingOlder || current.exhausted || current.reports.length === 0) {
        return;
      }
      setStates((prev) => ({ ...prev, [cat]: { ...prev[cat], loadingOlder: true } }));
      try {
        const beforeId = Math.min(...current.reports.map((r) => r.id));
        const reports = await world.queryBattleReports({
          category: cat,
          limit: FILTERED_PAGE_SIZE,
          beforeId,
        });
        if (reports !== null) {
          setStates((prev) => {
            const existing = prev[cat].reports;
            const known = new Set(existing.map((r) => r.id));
            const fresh = reports.filter((r) => !known.has(r.id));
            return {
              ...prev,
              [cat]: {
                ...prev[cat],
                reports: [...existing, ...fresh],
                loadingOlder: false,
                exhausted: reports.length < FILTERED_PAGE_SIZE,
                loaded: true,
              },
            };
          });
        } else {
          setStates((prev) => ({ ...prev, [cat]: { ...prev[cat], loadingOlder: false } }));
        }
      } catch {
        setStates((prev) => ({ ...prev, [cat]: { ...prev[cat], loadingOlder: false } }));
      }
    },
    [world],
  );

  // 切换到未加载过的分类 Tab 时立即拉首页
  useEffect(() => {
    if (category !== 'all' && !statesRef.current[category].loaded && !statesRef.current[category].loading) {
      void fetchCategory(category);
    }
  }, [category, fetchCategory]);

  // 推送到达的新战报若命中当前分类，实时并入（保持 id 倒序且去重）
  const activeReports = useMemo(() => {
    if (category === 'all') {
      return world.battleReports ?? [];
    }
    const base = states[category].reports;
    const pushed = (world.battleReports ?? []).filter((r) => matchesCategory(r, category));
    if (pushed.length === 0) {
      return base;
    }
    const byId = new Map<number, BattleReportView>();
    for (const r of base) byId.set(r.id, r);
    for (const r of pushed) byId.set(r.id, r);
    return [...byId.values()].sort((a, b) => b.id - a.id);
  }, [category, states, world.battleReports]);

  const refresh = useCallback(() => {
    if (category === 'all') {
      void world.fetchBattleReports();
      void world.fetchScoutRecords();
      return;
    }
    void fetchCategory(category);
  }, [category, fetchCategory, world]);

  const loadMore = useCallback(() => {
    if (category === 'all') {
      void world.loadOlderBattleReports();
      return;
    }
    void loadOlderCategory(category);
  }, [category, loadOlderCategory, world]);

  const currentMeta = category === 'all'
    ? {
        loading: world.battleReports === null && world.reportsLoading,
        refreshing: world.reportsLoading,
        hasMore: !world.reportsExhausted && world.battleReports !== null,
        loadingMore: world.reportsLoadingOlder,
      }
    : {
        loading: !states[category].loaded && states[category].loading,
        refreshing: states[category].loading,
        hasMore: states[category].loaded && !states[category].exhausted,
        loadingMore: states[category].loadingOlder,
      };

  return {
    category,
    setCategory,
    reports: activeReports,
    ...currentMeta,
    refresh,
    loadMore,
  };
}
