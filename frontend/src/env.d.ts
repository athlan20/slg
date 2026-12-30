/** 允许 `import './styles/index.css'` 这类副作用导入；样式由 Rsbuild 处理。 */
declare module '*.css';

declare module '*.webp' {
  const url: string;
  export default url;
}

/** 构建期常量：是否为微应用版本（普通构建为 false，微应用构建为 true） */
declare const __MAPP__: boolean;

/** 构建期常量：微应用的网关地址；只在微应用构建注入，须先判断 __MAPP__ 再读 */
declare const __MAPP_WSS_URL__: string;

/** 构建期常量：微应用构建戳（YYYY-MM-DD，可由 MAPP_BUILD 覆盖）；普通构建不注入，使用前需 typeof 判断 */
declare const __MAPP_BUILD__: string;

/** Rsbuild 在构建时注入的 PUBLIC_ 前缀环境变量（读取 frontend/.env、.env.local 等）。 */
interface ImportMetaEnv {
  /** 额外的站点 → WebSocket 网关映射（JSON），见 api/client.ts */
  readonly PUBLIC_WS_BY_HOST?: string;
  /** umami 统计脚本地址，见 analytics.ts */
  readonly PUBLIC_UMAMI_SCRIPT?: string;
  /** 页面域名 → umami website-id 映射（JSON），见 analytics.ts */
  readonly PUBLIC_UMAMI_BY_HOST?: string;
  /** 客服邮箱（AISLG-252）：登录页页脚与法务页 / 或 index.html 静态介绍；未配置时不显示邮箱项 */
  readonly PUBLIC_SUPPORT_EMAIL?: string;
  /** 淘宝券号购买入口（AISLG-255）：完整商品链接（https、taobao.com / tmall.com 或其子域）；未配置不显示入口 */
  readonly PUBLIC_TAOBAO_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** umami 自定义事件的数据键（字符串 / 数字 / 布尔） */
interface UmamiTrackProps {
  [key: string]: string | number | boolean | undefined;
}

/** umami 统计脚本挂到 window 上的接口（未配置 / 没加载完 / 被拦截时不存在） */
interface UmamiTracker {
  /** 事件名 + 数据（AISLG-278：track(name, data)） */
  track(eventName: string, data?: Record<string, string | number | boolean>): void;
  /** 函数式：在原事件属性上覆盖字段（AISLG-278：切页时覆盖 url） */
  track(resolver: (props: UmamiTrackProps) => UmamiTrackProps): void;
}

interface Window {
  umami?: UmamiTracker;
}
