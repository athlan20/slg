// 导航外壳与公共件文案（页面标题 / 导航 / 分页 / 弹窗 / 账号菜单 / 底栏等）。

import type { PageKey } from './state/usePage';

/** 一个导航项的文案：label 是全尺寸文案（桌面侧栏、顶栏标题、tooltip 用）；
 *  shortLabel 只在手机（< 1024）底部导航用（那一行要放下 12 个入口，只改显示文字，不改桌面端），缺省回落到 label。 */
export type NavPageCopy = { label: string; icon: string; shortLabel?: string };

export const PAGED_COPY = {
  total: (n: number) => `共 ${n} 条`,
  prev: '上一页',
  next: '下一页',
  older: '更早',
  loading: '加载中…',
};

export const MODAL_COPY = {
  close: '关闭',
};

export const NAV_COPY = {
  // AISLG-214：手机底部导航 12 个入口平分一行，「将星塔」三个字放不下 → 手机短标签「将星」
  pages: {
    overview: { label: '总览', icon: '览' },
    map: { label: '地图', icon: '图' },
    city: { label: '城池', icon: '城' },
    army: { label: '军队', icon: '兵' },
    growth: { label: '养成', icon: '养' },
    starTower: { label: '将星塔', icon: '塔', shortLabel: '将星' },
    intel: { label: '情报', icon: '报' },
    agent: { label: 'Agent', icon: 'A' },
  } as Record<PageKey, NavPageCopy>,
  cityLoading: '加载中…',
  cityMain: '主城',
  citySearch: '搜索城名或坐标',
  cityNoMatch: '没有匹配的城池',
  cityBranch: '分城',
  cityFamous: '名城',
  citySwitching: '切换中…',
  cityMeta: (level: number, count: number) => `Lv${level} · 共 ${count} 城`,
  cityMetaSolo: (level: number) => `Lv${level}`,
  account: '账号',
  accountShort: '我',
  rename: '城池改名',
  discardBranch: '放弃分城',
  setCapital: '设为主城',
  settings: '账号设置',
  switchAccount: '切换账号',
  reset: '重置账号',
  exchangeMobile: '集市',
  leaderboardMobile: '排行榜',
  theme: '皮肤',
  /** 语言切换行（AISLG-137，账号菜单里紧挨皮肤行） */
  language: '语言',
  languageZh: '中文',
  languageEn: 'English',
};

export const TOP_COPY = {
  exchange: '集市',
  leaderboard: '榜',
  fullTip: (percent: number) => `仓库已满 ${percent}%`,
  net: (rate: number) => {
    const value = Math.round(rate);
    return `${value >= 0 ? '+' : ''}${value}/h`;
  },
  popLabel: '人口',
  popShort: '人',
  popCap: (cap: number) => `上限 ${cap}`,
  alertNpc: (target: string) => `NPC 来袭 · ${target}`,
  /** 玩家来袭（v38 AISLG-122，预警与 NPC 共用队列，按 attacker 区分） */
  alertPlayer: (target: string) => `玩家来袭 · ${target}`,
  alertNpcCity: '主城',
  alertTruce: (left: string) => `免战 ${left}`,
  alertItemTruce: (left: string) => `免战牌 ${left}`,
  loading: '加载中…',
};

export const FOOT_COPY = {
  running: '进行中',
  idle: '暂无进行中的事项',
  lane: { build: '建造', recruit: '征兵', tech: '研究', march: '行军' },
  feedTag: '全服',
  feedEmpty: '暂无全服播报',
  feedOpen: '点开查看全服播报历史',
  feedTitle: '全服播报',
  feedClose: '关闭',
};

/** 顶栏赛季胶囊（v65，AISLG-134）：「S2 · 剩 18 天」；≤3 天改醒目色并显示时分秒。宽屏 / 窄屏两套写法 */
export const SEASON_COPY = {
  pillLong: (id: number, days: number) => `S${id} · 剩 ${days} 天`,
  pillShort: (id: number, days: number) => `S${id}·${days}天`,
  urgentLong: (id: number, days: number, clock: string) => (days > 0 ? `S${id} · 剩 ${days} 天 ${clock}` : `S${id} · 剩 ${clock}`),
  urgentShort: (id: number, days: number, clock: string) => (days > 0 ? `S${id}·${days}天${clock}` : `S${id}·${clock}`),
  ending: (id: number) => `S${id} · 换季中`,
  pillTitle: (id: number, endsAt: string) => `第 ${id} 赛季结束于 ${endsAt}（现实时间）`,
  /** 换季遮罩（PUSH_SEASON resetting / MAINTENANCE） */
  maskTitle: '换季中，请稍候…',
  maskHint: '服务端正在重置世界（地图、城池、军队、武将），几分钟后自动恢复；账号、令牌与第三方绑定保留。',
  maskRetry: '服务端维护中，稍后自动确认',
  /** 新赛季开始的提示（重连完成后） */
  startedToast: '新赛季开始',
  /** 换季预告弹窗（T-1d / T-1h / T-10m） */
  warning: {
    title: '换季预告',
    stage: { 'T-1d': '还剩 1 天', 'T-1h': '还剩 1 小时', 'T-10m': '还剩 10 分钟' } as Record<string, string>,
    body: (id: number, endsAt: string) =>
      `第 ${id} 赛季将于 ${endsAt} 结束，届时服务端会短暂停服并重置世界（地图、城池、军队、武将等）。账号、令牌与第三方绑定保留，各榜前列会留在名人堂。礼金将随换季清零。`,
    hint: '换季前请把行军、建造与征兵安排好',
    confirm: '知道了',
  },
  /** 全服播报（v112，AISLG-260）：赛季临近结束的四个阶段，进聊天「活动」页签 */
  broadcastEndingStage: { 'T-3d': '还剩 3 天', 'T-1d': '还剩 1 天', 'T-1h': '还剩 1 小时', 'T-10m': '还剩 10 分钟' } as Record<string, string>,
  broadcastEnding: (seasonId: number, stage: string, endsAt: string) =>
    `第 ${seasonId} 赛季${stage}，将于 ${endsAt} 结束（届时短暂停服并重置世界，账号与令牌保留）`,
  /** 换季预告 T-3d / T-1d 两档末尾补的一句（v119，AISLG-271）：称号 + 综合战力前 10 的元宝 + 名人堂 */
  broadcastEndingReward: '各榜前 3 名将获得本季称号，综合战力前 10 名另得 1000–100 元宝，前 50 名进名人堂',
  /** 我的荣誉（排行榜名人堂页签顶部） */
  honorsLabel: '我的荣誉',
  honorsNone: '暂无荣誉',
  /** 我的荣誉里的元宝奖励（v119，AISLG-271）：综合战力榜前 10 名换季拿到的元宝 */
  ingotReward: (seasonId: number, rank: number, amount: number) =>
    `第 ${seasonId} 季 综合战力第 ${rank} 名 · ${amount} 元宝`,
  /** 历史事件里那条元宝奖励（v119，AISLG-271）：ingot_granted，reason = season_power_reward */
  ingotRewardEvent: (seasonId: number, rank: number, amount: number) =>
    `第 ${seasonId} 赛季综合战力第 ${rank} 名，获得 ${amount} 元宝`,
};

/** 名人堂（v65，AISLG-134）：排行榜弹窗内的第二个视图 */
export const HALL_COPY = {
  switchLive: '实时榜',
  switchHall: '名人堂',
  seasonLabel: '赛季',
  seasonEnded: (endedAt: string) => `结束于 ${endedAt}`,
  /** 没有任何已结束赛季时的空态（不出现表格） */
  emptyNoSeason: '第 1 季结束后，这里会留下各榜前列',
  emptyRows: '这一榜暂无记录',
  loading: '加载中…',
  loadFailed: '名人堂加载失败，稍后再试',
  more: '更多',
  kinds: { power: '力量', territory: '领土', plunder: '掠夺', pvp: '战功', model: '模型', arena: '竞技场', starTower: '将星塔', alliance: '联盟', nobility: '爵位', exploration: '探索', luoyang: '洛阳' } as Record<string, string>,
  rankColumn: '名次',
  playerColumn: '玩家',
  modelColumn: '模型',
  modelPlayers: (n: number) => `${n} 人`,
  modelValueColumn: '均战力',
  agentModelBadge: '自报',
  modelRule: '模型榜：按自报模型归类，名次为该模型实力前 10 名的平均战力；统计本赛季内的数据，结算存档不影响实时榜。',
};
