// 地图页右侧「选中目标」面板里各表单共享的上下文（从 TargetPanel 传下来，避免逐个表单重复传一长串参数）。

import type { BranchInfoView, CityView, FixedCityView, PlunderDailyView, TileDetailView, TroopKind } from '../../../api/protocol';
import type { HeroPickState } from '../../../state/heroContext';
import type { WorldSession } from '../../../state/worldSession';

export type TroopInput = Partial<Record<TroopKind, number>>;

export interface TargetCtx {
  world: WorldSession;
  city: CityView;
  /** 选中的格与其详情（detail 可能还在加载） */
  x: number;
  y: number;
  detail: TileDetailView | null;
  /** 出发城坐标（AISLG-72）；未分配为 null（不给时长预估） */
  origin: { x: number; y: number } | null;
  /** 账号分城名额（旧名城上限 / 官府门槛仍用；AISLG-316 起分城数量不再受它限制）；未获取为 null */
  branch: BranchInfoView | null;
  /** 选中的格是本季固定城池时给出（AISLG-316）；普通 NPC / 野地为 null */
  fixed: FixedCityView | null;
  /** 今日掠夺次数（野地与 NPC 城合计）与下一次的收益倍数（v118 / v122）；未获取为 null */
  plunderDaily: PlunderDailyView | null;
  hero: HeroPickState | null;
  now: number;
  troops: TroopInput;
  setTroops: (value: TroopInput) => void;
  busy: boolean;
  /** 在 busy 状态下执行一个异步动作（防重复提交） */
  run: (action: () => Promise<unknown>) => Promise<void>;
}
