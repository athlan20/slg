// 访问统计（umami）：脚本地址与各站点的 website-id 全部来自构建时环境变量，仓库里不存任何站点 ID。
// 配置放在 frontend/.env.local（已被 .gitignore 忽略），格式见 .env.example；没配置就什么都不做。
// 之所以不写进 index.html：部署流程会 stash / pop 对该文件的本地修改，需求一改 <head> 就冲突（AISLG-235）。
//
// AISLG-278：除首次 pageview 外补齐游戏内切页（hash）与转化 / 偏好事件。
// 事件名与数据键在此集中定义，组件只调用 track()——未配置、脚本没加载完、被广告拦截时一律静默。
// 事件数据只放方法名 / 档位 / 结果这类非个人信息；账号 id 只用于「本机只记一次」的 localStorage 键，不上报。

import { appStorage } from './storage.ts';

/** 事件数据：只允许字符串 / 数字 / 布尔（umami 支持的类型） */
export type TrackData = Record<string, string | number | boolean>;

/** 「本机只记一次」的存储键前缀（后面拼事件名与账号 id） */
const ONCE_KEY_PREFIX = 'slg.analytics.once.';

/** 拿 window.umami；服务端渲染 / 未加载 / 被拦截时返回 null */
function umami(): UmamiTracker | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const api = window.umami;
  return api && typeof api.track === 'function' ? api : null;
}

/**
 * 脚本已注入、还没加载完时的待发队列：OAuth / 充值跳转回来的 login_ok、topup_return 都在页面刚打开时触发，
 * 那时 defer 脚本多半还没就绪，直接丢掉就统计不到最关键的两步。脚本 onload 后按顺序补发；加载失败（被拦截）则丢弃。
 * pending 为 null 表示没在等（未配置统计，或已加载 / 已失败），此时直接发或静默。
 */
let pending: Array<() => void> | null = null;

/** 统计脚本在等加载时排队，否则立刻执行 */
function whenReady(job: () => void): void {
  if (pending) {
    pending.push(job);
  } else {
    job();
  }
}

/** 真正发一次事件；返回是否发出（统计未加载 / 脚本抛错时 false，调用方不报错） */
function send(event: string, data?: TrackData): boolean {
  const api = umami();
  if (!api) {
    return false;
  }
  try {
    if (data === undefined) {
      api.track(event);
    } else {
      api.track(event, data);
    }
    return true;
  } catch {
    // 统计脚本异常（被拦截 / 加载了半截）不影响业务
    return false;
  }
}

/** 上报一个自定义事件；window.umami 不存在时什么都不做，不报错 */
export function track(name: string, data?: TrackData): void {
  whenReady(() => {
    send(name, data);
  });
}

/**
 * 游戏内切页：umami 只监听 pushState / replaceState，改 location.hash 不统计，
 * 所以由这里主动把页面路径补成 /#<page>（overview / map / city / army / growth / starTower / intel / agent）。
 * 首次加载的 pageview 由 umami 脚本自己发，这里只处理 hashchange，不重复上报。
 */
export function trackPageView(page: string): void {
  whenReady(() => sendPageView(page));
}

function sendPageView(page: string): void {
  const api = umami();
  if (!api) {
    return;
  }
  try {
    // umami 的函数式 track：在原事件属性上覆盖 url
    api.track((props) => ({ ...props, url: `/#${page}` }));
  } catch {
    // 静默
  }
}

/** 本机「只记一次」的存储键（带账号 id；测试与排查用） */
export function analyticsOnceKey(name: string, accountId: string): string {
  return `${ONCE_KEY_PREFIX}${name}.${accountId}`;
}

/**
 * 本机按账号只记一次：localStorage 里已有该账号的键就不再上报。
 * 账号 id 只参与存储键，不进事件数据；读写都 try/catch（存储不可用时静默）。
 * 统计脚本没加载时不占用「只记一次」的名额——下次（脚本正常时）还能补上。
 */
export function trackOncePerAccount(accountId: string | null, name: string, event: string, data?: TrackData): void {
  if (!accountId) {
    return;
  }
  whenReady(() => sendOnce(accountId, name, event, data));
}

function sendOnce(accountId: string, name: string, event: string, data?: TrackData): void {
  const key = analyticsOnceKey(name, accountId);
  try {
    if (appStorage.getItem(key) !== null) {
      return;
    }
  } catch {
    return;
  }
  if (!send(event, data)) {
    return;
  }
  try {
    appStorage.setItem(key, '1');
  } catch {
    // 存不上就下次再记一次，不影响本次已上报的事件
  }
}

/** 解析「页面域名 → website-id」映射；格式不对时忽略并告警 */
function idByHost(): Record<string, string> {
  const raw = import.meta.env.PUBLIC_UMAMI_BY_HOST;
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw) as Record<string, string>;
  } catch {
    console.warn('PUBLIC_UMAMI_BY_HOST 不是合法 JSON，已忽略');
    return {};
  }
}

/** hash 变化后的页面路径：空 hash 视为默认页 overview */
function currentPageFromHash(): string {
  const raw = window.location.hash.replace(/^#/, '');
  return raw === '' ? 'overview' : raw;
}

/** 启动时调用（main.tsx / 微应用入口）：当前域名在映射里才加载统计脚本，本地开发和内网域名不上报 */
export function initAnalytics(): void {
  const src = import.meta.env.PUBLIC_UMAMI_SCRIPT;
  const websiteId = idByHost()[location.hostname];
  if (!src || !websiteId) {
    return;
  }
  const script = document.createElement('script');
  script.defer = true;
  script.src = src;
  script.setAttribute('data-website-id', websiteId);
  pending = [];
  const flush = (ok: boolean) => {
    const jobs = pending ?? [];
    pending = null;
    if (ok) {
      jobs.forEach((job) => job());
    }
  };
  script.addEventListener('load', () => flush(true));
  script.addEventListener('error', () => flush(false));
  document.head.appendChild(script);
  // 游戏内切页靠改 hash（state/usePage.ts）：补一条 pageview，让每页成为独立路径。
  // 首次加载的 pageview 已由脚本自己发出，这里只在 hashchange 时上报，不会重复。
  window.addEventListener('hashchange', () => trackPageView(currentPageFromHash()));
}
