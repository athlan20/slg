// API 进程入口：Fastify + @fastify/websocket。
// 职责边界（见 docs/phase-1-mvp.md「各目录交接边界」）：连接接入、登录注册、
// 协议分发、建造校验与保存、在线连接通知、按需查询。游戏规则全部来自 common。

import fastify from 'fastify';
import websocketPlugin from '@fastify/websocket';
import type { WebSocket } from 'ws';
import { startPerfReporter } from '../../common/src/perf-db';
import { createPool, ensureSchema, readDbConfig } from '../../common/src/db';
import { diagEnabled } from '../../common/src/diag-log';
import { ensureWorld } from '../../common/src/world-db';
import { seedArenaNpcs } from '../../common/src/arena-db';
import { getTimeScale, refreshTimeScale, timeScaleStale } from '../../common/src/time-scale';
import { fogConfigStale, refreshFogEnabled } from '../../common/src/fog-config';
import { factionConfigStale, refreshFactionEnabled } from '../../common/src/faction-config';
import { registerCors } from './cors';
import { readApiPoolMax, readApiReadPoolMax } from './pool-config';
import { startLoopMonitor } from './loop-monitor';
import { drainRateLimitPerfRows } from './rate-limit-perf';
import { startRequestStatsReporter } from './request-stats';
import { activeTimingPids, applyLockWaitSample, instrumentPool } from './request-timing';
import { startLockWaitSampler } from './lock-wait-sampler';
import { handleMessage, handleConnectionClosed, type HandlerContext } from './handlers';
import { createWxService, sweepWxTickets } from './handlers-wechat';
import { createWechatClient, readWechatConfig } from './wechat';
import { createGoogleService } from './handlers-google';
import { readGoogleConfig } from './google';
import { createGithubService, sweepGithubOauth } from './handlers-github';
import { createGithubClient } from './github';
import { initBannedWordFilter } from './chat-words';
import { startActiveHeartbeat } from './active-heartbeat';
import { startExtraSlotSweeper } from './agent-conn-limit';
import { startWsHeartbeat } from './ws-heartbeat';
import {
  githubSiteFor,
  hostFromHeaders,
  isPasswordLoginDisabled,
  readGithubSites,
  readPasswordDisabledHosts,
} from './site-config';
import { registerGithubCallbackRoute } from './github-callback';
import { createLinuxdoService, linuxdoEntryFor } from './handlers-linuxdo';
import { readLinuxdoSites } from './linuxdo-sites';
import { readLinuxdoMinTrustLevel } from './linuxdo';
import { registerLinuxdoCallbackRoute } from './linuxdo-callback';
import { createMappService } from './mapp';
import { registerPayWebhookRoute } from './pay-creem-webhook';
import { createPaymentService } from '../../common/src/payments';
import {
  httpRequestLogEnabled,
  registerAbnormalRequestLogging,
  requestLogSerializer,
} from './request-log';
import { startDbProbe, startLoopLagMonitor } from '../../common/src/diag-probe';
import { registerAgentApiRoutes } from './agent-api-routes';
import { registerAuthConfigRoute } from './auth-config-routes';
import { registerStaticRoutes, staticRoutesEnabled } from './static-routes';
import { ConnectionRegistry, type ConnInfo } from './connections';
import { CompletionNotifier } from './notify';
import { logConnClosed } from './conn-diag';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1';
/** 登录超时：连接建立后未登录则断开 */
const AUTH_TIMEOUT_MS = Number(process.env.AUTH_TIMEOUT_MS || 15000);
/** 单帧上限 */
const MAX_PAYLOAD = 64 * 1024;

/**
 * 反向代理场景的客户端 IP 解析（否则 request.ip 恒为代理地址）：
 * - 直连部署（默认）：不信任任何 X-Forwarded-For，取 TCP 对端地址，不可伪造；
 * - TRUST_PROXY=true：信任全部上游（仅当 API 只被自家代理可达时使用）；
 * - TRUST_PROXY=loopback / IP / CIDR：只信任对应代理跳（同机 Nginx 用 loopback）。
 */
const TRUST_PROXY_ENV = process.env.TRUST_PROXY;
const TRUST_PROXY =
  TRUST_PROXY_ENV === undefined || TRUST_PROXY_ENV === ''
    ? false
    : TRUST_PROXY_ENV === 'true' || TRUST_PROXY_ENV === '1'
      ? true
      : TRUST_PROXY_ENV;

async function main(): Promise<void> {
  // fastify 日志要等 ensureSchema 之后才建，这里先用 console 提示启动阶段，
  // 避免数据库不可达时（连接超时 10s）终端长时间无输出、误以为服务已就绪。
  const { host, port, database } = readDbConfig();
  console.log(`slg-api connecting to PostgreSQL ${host}:${port}/${database} ...`);
  const pool = createPool('slg-api', readApiPoolMax());
  const readPool = createPool('slg-api-read', readApiReadPoolMax());
  if (diagEnabled()) {
    instrumentPool(pool); // AISLG-293：计量请求等池连接耗时
    instrumentPool(readPool);
  }
  // 启动迁移与世界生成可能跑十几秒的整表语句，走维护池（超时放宽），运行期请求仍走上面的 pool
  const maintenancePool = createPool('slg-api-maint', 2, { maintenance: true });
  await ensureSchema(maintenancePool);
  console.log('slg-api database schema ready');
  // v53（AISLG-145）：竞技场系统守擂者启动时补齐（只读路径不再为补种抢锁；幂等，咨询锁串行化）
  startRequestStatsReporter();
  startLoopMonitor(pool); // AISLG-294：事件循环延迟与进程 CPU
  await seedArenaNpcs(pool);
  // v99（AISLG-239）：五方势力总开关要在世界生成前预热——ensureWorld 里按它决定放不放老巢
  await refreshFactionEnabled(pool).catch(() => undefined);
  // v12：首次启动生成世界并回填存量城池坐标（幂等；与 Worker 并发由咨询锁串行化）
  await ensureWorld(maintenancePool);
  const stopPerf = startPerfReporter(maintenancePool, drainRateLimitPerfRows);
  console.log('slg-api world ready');
  // v51（AISLG-138）：聊天屏蔽词表在启动时读入（配置了 CHAT_BANNED_WORDS_FILE 却读不到则启动失败）
  initBannedWordFilter();
  // v20：全局时间缩放从 settings 预热（AISLG-38）；定期刷新，切换无需重启
  await refreshTimeScale(pool).catch(() => undefined);
  setInterval(() => {
    if (timeScaleStale()) {
      void refreshTimeScale(readPool).catch(() => undefined);
    }
  }, 5_000);
  // v92（AISLG-224）：战争迷雾开关预热；默认关闭，切换 10 秒内生效
  await refreshFogEnabled(pool).catch(() => undefined);
  setInterval(() => {
    if (fogConfigStale()) {
      void refreshFogEnabled(readPool).catch(() => undefined);
    }
  }, 5_000);
  // v99（AISLG-239）：五方势力总开关已在世界生成前预热过；这里只维护定期刷新（切换后随缓存生效）
  setInterval(() => {
    if (factionConfigStale()) {
      void refreshFactionEnabled(readPool).catch(() => undefined);
    }
  }, 5_000);
  console.log(`slg-api time_scale=${getTimeScale()}`);

  const registry = new ConnectionRegistry();
  // 微信扫码登录（v43）：没配 WX_APPID / WX_APPSECRET 时整体关闭，WX_QR_CREATE 返回 WX_UNAVAILABLE
  const wechatConfig = readWechatConfig();
  const wxTtl = Number(process.env.WX_TICKET_TTL_SECONDS || 180);
  const wx = createWxService(wechatConfig ? createWechatClient(wechatConfig) : null, Number.isFinite(wxTtl) && wxTtl > 0 ? wxTtl : 180);
  const ctx: HandlerContext = { pool, readPool, registry, wx, passwordDisabledHosts: readPasswordDisabledHosts() };
  // 充值（v108，AISLG-251）：没配 CREEM_* 时整体关闭——CREATE_TOPUP 返回 TOPUP_UNAVAILABLE，
  // 回调路由回 503，其余功能（含礼金买道具）照常
  ctx.payments = createPaymentService();
  console.log(
    ctx.payments
      ? `slg-api topup enabled (provider=${ctx.payments.provider.provider})`
      : 'slg-api topup disabled (CREEM_API_KEY / CREEM_WEBHOOK_SECRET / CREEM_PRODUCT_TOPUP_1000 not all set)',
  );
  if (ctx.payments?.provider.provider === 'fake') {
    console.warn('slg-api topup uses the FAKE payment provider (PAYMENT_PROVIDER=fake): 只允许测试环境');
  }
  console.log(
    wechatConfig
      ? `slg-api wechat qr login enabled (env=${wechatConfig.envVersion}, ticket ttl=${wxTtl}s)`
      : 'slg-api wechat qr login disabled (WX_APPID / WX_APPSECRET not set)',
  );
  const wxSweeper = setInterval(() => {
    sweepWxTickets(ctx);
    sweepGithubOauth(ctx.github);
    if (ctx.linuxdo) {
      const now = ctx.linuxdo.now();
      ctx.linuxdo.states.sweep(now);
      ctx.linuxdo.codes.sweep(now);
      ctx.linuxdo.limiter.prune(now);
    }
  }, 5_000);
  // v66（AISLG-181）：在线心跳，刷新 last_active_at（联盟盟主不活跃判断）；AISLG-236 起 Agent 连接同样算在线
  const activeHeartbeat = startActiveHeartbeat(ctx);
  // WS 存活巡检（AISLG-284）：30 秒一轮，两轮无响应的连接 terminate
  const wsHeartbeat = startWsHeartbeat();
  // 幕僚令到期踢人（AISLG-291）：20 秒一轮，只在内存里找在线 Agent 超过基础上限的账号才查库
  const extraSlotSweeper = startExtraSlotSweeper(pool, registry);

  // Google 一键登录（v44）：没配 GOOGLE_CLIENT_ID 时整体关闭，GOOGLE_LOGIN 返回 GOOGLE_UNAVAILABLE
  const googleConfig = readGoogleConfig();
  const google = createGoogleService(googleConfig);
  ctx.google = google;
  console.log(googleConfig ? 'slg-api google login enabled' : 'slg-api google login disabled (GOOGLE_CLIENT_ID not set)');

  // GitHub 一键登录（v45，v47 起按站点分套）：GITHUB_SITES 以 Host 为键各配一套
  //（GitHub OAuth App 的回调地址只能填一个，两站各建一个）；旧四变量作为 default 套
  const githubSites = readGithubSites();
  const github = createGithubService(githubSites);
  ctx.github = github;
  const linuxdoMinTrustLevel = readLinuxdoMinTrustLevel();
  if (linuxdoMinTrustLevel === null) {
    console.error('LINUXDO_MIN_TRUST_LEVEL 配置非法（应为非负整数），Linux.do 登录已关闭');
  }
  const linuxdo = createLinuxdoService(readLinuxdoSites(), linuxdoMinTrustLevel);
  ctx.linuxdo = linuxdo;
  const mapp = await createMappService(process.env);
  if (mapp?.enabled) {
    ctx.mapp = mapp;
    console.log(
      `slg-api linuxdo mapp enabled (channel: ${mapp.config.channel}, issuer: ${mapp.config.issuer})`,
    );
  } else {
    console.log('slg-api linuxdo mapp disabled (MAPP_ENABLED not true or config missing)');
  }
  console.log(
    githubSites.defaultSite || githubSites.byHost.size > 0
      ? `slg-api github login enabled (sites: ${[...githubSites.byHost.keys()].join(', ') || 'default'})`
      : 'slg-api github login disabled (GITHUB_* / FRONTEND_URL not all set)',
  );
  // 双站点（v47）：PASSWORD_LOGIN_DISABLED_HOSTS 列出的 Host（如国际站 slg.yuntianyou.cc）
  // 整站关闭密码登录；国内站照旧。/auth/config 也按请求 Host 下发 passwordLogin
  //（构造 ctx 时已读取，LOGIN 处理器用它拦截；此处仅打日志）
  const passwordDisabledHosts = ctx.passwordDisabledHosts;
  console.log(
    passwordDisabledHosts.size > 0
      ? `slg-api password login disabled for hosts: ${[...passwordDisabledHosts].join(', ')}`
      : 'slg-api password login enabled on all hosts',
  );

  // 推送 eventId 起点下限 = 事件表当前最大 id（v21 AISLG-37）：API 重启后 eventId
  // 不回退，客户端「已见最大 eventId」的幂等去重在重启后依然成立
  // 换季（AISLG-134）会清空 events 表，因此起点同时取 events 序列的当前值（序列不随 DELETE / TRUNCATE 回退）
  const seed = await pool.query(
    `SELECT GREATEST(
       COALESCE((SELECT MAX(id) FROM events), 0),
       COALESCE((SELECT last_value FROM pg_sequences WHERE schemaname = current_schema() AND sequencename = 'events_id_seq'), 0)
     ) AS m`,
  );
  registry.setEventIdFloor(Number(seed.rows[0].m));

  const notifier = new CompletionNotifier(pool, registry);
  await notifier.start();

  // 请求日志对敏感查询串脱敏（见 request-log.ts）；默认关闭逐条常规访问日志，仅记录异常与慢请求
  const enableHttpReqLog = httpRequestLogEnabled();
  const app = fastify({
    logger: { level: process.env.LOG_LEVEL || 'info', serializers: { req: requestLogSerializer } },
    disableRequestLogging: !enableHttpReqLog,
    trustProxy: TRUST_PROXY,
  });
  if (!enableHttpReqLog) {
    registerAbnormalRequestLogging(app);
  }
  // 跨域：生产站点（slg.example.cn）与 API 网关不同源，HTTP 路由放开跨域读
  // （来源策略见 cors.ts；WebSocket /ws 不受同源策略约束）
  await registerCors(app);
  await app.register(websocketPlugin, { options: { maxPayload: MAX_PAYLOAD } });

  app.get('/health', async () => ({ ok: true, service: 'slg-api' }));

  // Agent API 文档只读路由（GET /agent-api.md、GET /agent-api.json）
  registerAgentApiRoutes(app);
  // 登录入口配置（v44）：前端据此决定显示 Google / 微信入口；v45 加 GitHub；v47 起按请求
  // Host 下发 passwordLogin / githubEnabled（双站点，国际站无密码表单）
  registerAuthConfigRoute(app, {
    googleClientId: google.clientId,
    wechatEnabled: wechatConfig !== null,
    trustProxy: TRUST_PROXY !== false,
    isPasswordLoginDisabled: (host) => isPasswordLoginDisabled(host, passwordDisabledHosts),
    githubSiteForHost: (host) => githubSiteFor(host, githubSites),
    linuxdoEnabledForHost: (host) => linuxdoEntryFor(linuxdo, host) !== null,
  });
  // GitHub OAuth 回调（v45）：302 回前端；此路由不能被 CDN 缓存（README 部署注意）
  registerGithubCallbackRoute(app, { github, ctx });
  registerLinuxdoCallbackRoute(app, { linuxdo, ctx });
  // 充值回调（v108，AISLG-251）：POST /pay/creem/webhook，验签用原始请求体；此路由不能被 CDN 缓存
  registerPayWebhookRoute(app, { ctx });
  if (staticRoutesEnabled()) {
    registerStaticRoutes(app);
  }

  app.get(
    '/ws',
    {
      websocket: true,
      preValidation: async (request, reply) => {
        const rawUrl = request.raw.url ?? request.url ?? '';
        const search = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?') + 1) : '';
        const hasMappToken = /(?:^|[&?])mini_app_token(?:=|$)/.test(search);
        if (!hasMappToken) {
          return;
        }
        (request.raw as unknown as Record<string, unknown>).mappTokenPresent = true;
        if (!ctx.mapp?.enabled) {
          reply.code(401).send('Unauthorized');
          return;
        }
        try {
          const identity = await ctx.mapp.verifyUpgrade(request);
          (request.raw as unknown as Record<string, unknown>).mappIdentity = identity;
        } catch {
          reply.code(401).send('Unauthorized');
          return;
        }
      },
    },
    (socket: WebSocket, request) => {
      const rawReq = request.raw as unknown as Record<string, unknown>;
      const conn: ConnInfo = {
        socket,
        ip: request.ip || null,
        host: hostFromHeaders(request.headers, TRUST_PROXY !== false),
        origin: typeof request.headers.origin === 'string' ? request.headers.origin : null,
        accountId: null,
        username: null,
        role: null,
        sessionId: null,
        connectedAt: new Date(),
        authDeadlineAt: Date.now() + AUTH_TIMEOUT_MS,
        mappIdentity: (rawReq.mappIdentity as ConnInfo['mappIdentity']) ?? null,
        mappTokenPresent: (rawReq.mappTokenPresent as boolean) ?? false,
      };
    registry.add(conn);
    wsHeartbeat.track(socket, () => conn.accountId);

    // 登录超时：等人扫微信码的连接会把 authDeadlineAt 往后延，到点时按最新截止时刻复查
    let authTimer: NodeJS.Timeout;
    const checkAuth = (): void => {
      if (conn.accountId) {
        return;
      }
      const remaining = (conn.authDeadlineAt ?? 0) - Date.now();
      if (remaining > 0) {
        authTimer = setTimeout(checkAuth, remaining);
        return;
      }
      socket.close(4001, 'login timeout');
    };
    authTimer = setTimeout(checkAuth, AUTH_TIMEOUT_MS);

    socket.on('message', (data: unknown, isBinary: boolean) => {
      if (isBinary) {
        void handleMessage(ctx, conn, '');
        return;
      }
      const raw = Array.isArray(data)
        ? Buffer.concat(data as Buffer[]).toString('utf8')
        : String(data);
      handleMessage(ctx, conn, raw).catch((err) => {
        app.log.error(err, 'unhandled message error');
      });
    });

    socket.on('close', (code: number, reasonBuf: Buffer) => {
      clearTimeout(authTimer);
      wsHeartbeat.untrack(socket);
      logConnClosed(conn, code, reasonBuf ? reasonBuf.toString('utf8') : '');
      void handleConnectionClosed(ctx, conn);
    });

    socket.on('error', (err: Error) => {
      app.log.warn({ err: err.message }, 'socket error');
    });
  });

  await app.listen({ port: PORT, host: HOST });
  app.log.info(`slg-api listening on ${HOST}:${PORT}`);
  // 诊断（AISLG-173）：数据库链路探针（独立连接，不占池位）与事件循环卡顿监测；DIAG_LOG=0 时整体关闭
  const stopProbe = startDbProbe('slg-api');
  const stopLoopLag = startLoopLagMonitor('slg-api');
  // AISLG-327：锁等待采样（只查当前借出连接的后端 pid；DIAG_LOG=0 时不建连接不起定时器）
  const lockSampler = startLockWaitSampler({
    name: 'slg-api',
    activePids: activeTimingPids,
    onSample: applyLockWaitSample,
  });

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info(`received ${signal}, shutting down`);
    clearInterval(wxSweeper);
    clearInterval(activeHeartbeat);
    clearInterval(extraSlotSweeper);
    wsHeartbeat.stop();
    stopProbe.stop();
    stopLoopLag();
    lockSampler.stop();
    mapp?.stop();
    await notifier.stop();
    registry.closeAll(1001, 'server shutdown');
    await app.close();
    await stopPerf();
    await pool.end();
    await readPool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('slg-api failed to start:', err);
  process.exit(1);
});
