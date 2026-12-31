import { startBatchSampling } from './batch-locks';
// Worker 进程入口：领取到期建造、征兵、行军任务，推进状态并保存，供 API 通知；两类队列的
// 队首激活也在完成事务内一并完成（征兵完成时把兵力累加进城内驻军 city_army）；
// 世界到期任务（行军结算与 NPC 袭击，v12）在 worker/src/world-tick.ts；队列完成在 queue-tick.ts；
// 换季（预告与到点重置，AISLG-134）在 season-tick.ts，换季期间本进程其余步骤暂停（见 season-busy.ts）。
// 设计（docs/phase-1-mvp.md「农场建造流程」）：
// - 纯 Node 进程，只用 pg，不引入 Web 框架；
// - 领取与完成在同一条 UPDATE 上做条件守卫（status 仍是 building 才写入 completed），
//   重启或重复领取不会重复完成；
// - 完成事件与状态在同一个事务内落库，pg_notify 在提交之后发出；
//   通知丢失由 API 的兜底轮询覆盖；
// - 完成时按完成前的建筑水平把城池生产结算到到期时刻（产量切分），再翻转状态；
// - FOR UPDATE SKIP LOCKED，为将来多 Worker 实例预留。

import { MarchSchedule, runWorkerTask } from './march-schedule';
import { diagEnabled } from '../../common/src/diag-log';
import { startPerfReporter } from '../../common/src/perf-db';
import { createPool, ensureSchema, readDbConfig } from '../../common/src/db';
import { readWorkerPoolMax } from './pool-config';
import { ensureWorld } from '../../common/src/world-db';
import { getTimeScale, refreshTimeScale, timeScaleStale } from '../../common/src/time-scale';
import { processDueBuilds, processDueDefenseCrafts, processDueRecruits } from './queue-tick';
import { processDueMarches } from './world-tick';
import { processFogExploration, resetFogBackoff } from './fog-tick';
import { fogConfigStale, refreshFogEnabled } from '../../common/src/fog-config';
import { processDueNpcAttacks } from './npc-attack';
import { startNpcRaidTimer } from './npc-raid-timer';
import { startFactionTimer } from './faction-tick';
import { startFactionSiegeTimer } from './faction-siege-tick';
import { startFactionLairTimer } from './faction-lair-tick';
import { factionConfigStale, refreshFactionEnabled } from '../../common/src/faction-config';
import { processDueResearch } from './tech-tick';
import { processMovingTargets } from './moving-tick';
import { processYellowTurban } from './yt-tick';
import { processStarvation, resetStarvationQueue } from './starvation-tick';
import { processTroopPools } from './troop-pool-tick';
import { processDueReserves } from './reserve-tick';
import { processDueHarvestOrders } from './harvest-tick';
import { processDueFacilities } from './facility-tick';
import { processHeroSalaries } from './hero-salary-tick';
import { processHeroTraining } from './hero-training-tick';
import { processHeroLoyalty } from './hero-loyalty-tick';
import { processArenaRewards } from './arena-tick';
import { processAlliances } from './alliance-tick';
import { processAllianceRallies } from './rally-tick';
import { processAllianceHelps } from './alliance-help-tick';
import { processInactiveTerritories } from './inactive-tick';
import { processBattlefield } from './battlefield-tick';
import { processMarketOrders } from './market-tick';
import { processTopupOrders } from './topup-tick';
import { processRedeemAttempts } from './redeem-tick';
import { processLuoyang } from './luoyang-tick';
import { processFamousTenure } from './famous-expire-tick';
import { refreshLuoyangHolder } from '../../common/src/luoyang-db';
import { LEADERBOARD_REFRESH_MS, refreshLeaderboards } from './leaderboard-tick';
import { processSeasonTick } from './season-tick';
import { startRetentionTimer } from './retention-tick';
import { drainWorkerJobs, isSeasonResetting, trackWorkerJob } from './season-busy';
import { startDbProbe, startLoopLagMonitor } from '../../common/src/diag-probe';
import { ALL_DUE, probeDueWork, type DueProbe } from './due-probe';
import { purgeExpiredStratagems } from '../../common/src/stratagem-db';
import { expirePendingCityTransfers, notifyCityTransfer } from '../../common/src/city-transfer-db';

const TICK_MS = Number(process.env.WORKER_TICK_MS || 1000);
/** 计谋过期行清理的最小间隔（读取侧惰性忽略，清理只为控表大小） */
const STRATAGEM_PURGE_MS = 60 * 1000;
let lastStratagemPurge = 0;

async function main(): Promise<void> {
  const { host, port, database } = readDbConfig();
  console.log(`slg-worker connecting to PostgreSQL ${host}:${port}/${database} ...`);
  const workerPoolMax = readWorkerPoolMax();
  const pool = createPool('slg-worker', workerPoolMax);
  // 启动迁移、世界生成与换季（整图重灌）跑长语句，走维护池（超时放宽）；其余 tick 仍用 pool
  const maintenancePool = createPool('slg-worker-maint', 2, { maintenance: true });
  await ensureSchema(maintenancePool);
  // v99（AISLG-239）：五方势力总开关要在世界生成前预热——ensureWorld 里按它决定放不放老巢
  await refreshFactionEnabled(pool).catch(() => undefined);
  // v12：世界生成幂等（与 API 并发由咨询锁串行化），Worker 只依赖已存在的表
  await ensureWorld(maintenancePool);
  const batchSampler = startBatchSampling();
  const stopPerf = startPerfReporter(maintenancePool);
  // v79（AISLG-200）：启动时刷新一次洛阳之主缓存（易主路径之外，兼容部署前已有的洛阳）
  await refreshLuoyangHolder(maintenancePool).catch(() => undefined);
  // v20：全局时间缩放从 settings 预热（AISLG-38），此后定期刷新（切换无需重启）
  await refreshTimeScale(pool).catch(() => undefined);
  console.log(`slg-worker started, tick=${TICK_MS}ms, time_scale=${getTimeScale()}, pool_max=${workerPoolMax}`);
  // 诊断（AISLG-173）：数据库链路探针（独立连接，不占池位）与事件循环卡顿监测；DIAG_LOG=0 时整体关闭
  const stopProbe = startDbProbe('slg-worker', { perfRole: 'worker' });
  const stopLoopLag = startLoopLagMonitor('slg-worker', 'worker');

  const tick = async (): Promise<void> => {
    // 全局时间缩放缓存过期则后台刷新（失败保旧值，下个 tick 再试）
    if (timeScaleStale()) {
      void refreshTimeScale(pool).catch(() => undefined);
    }
    // 战争迷雾开关缓存过期则后台刷新（AISLG-224）
    if (fogConfigStale()) {
      void refreshFogEnabled(pool).catch(() => undefined);
    }
    // 五方势力总开关（AISLG-239，v99）：缓存过期则后台刷新（失败保旧值，下个 tick 再试）
    if (factionConfigStale()) {
      void refreshFactionEnabled(pool).catch(() => undefined);
    }
    try {
      // AISLG-134：换季（到点重置 / 预告）。换季在本 tick 内串行执行；换季完成则结束本 tick
      if ((await runWorkerTask(schedule, 'season', () => processSeasonTick(pool, Date.now(), maintenancePool))) === 'reset') {
        resetStarvationQueue();
        resetFogBackoff();
        return;
      }
    } catch (err) {
      console.error('worker season tick failed:', err instanceof Error ? err.message : err);
    }
    // AISLG-208：一条合并探针代替逐队列空转。探针失败时取 ALL_DUE 兜底，退回改前的逐步骤自检。
    let due: DueProbe;
    try {
      due = await runWorkerTask(schedule, 'due_probe', () => probeDueWork(pool, schedule));
    } catch (err) {
      console.error('worker due probe failed, falling back to per-step checks:', err instanceof Error ? err.message : err);
      due = ALL_DUE;
    }
    if (due.builds) {
      try {
        const done = await runWorkerTask(schedule, 'builds', () => processDueBuilds(pool));
        if (done > 0) {
          console.log(`completed ${done} build(s)`);
        }
      } catch (err) {
        console.error('worker tick failed:', err instanceof Error ? err.message : err);
      }
    }
    if (due.recruits) {
      try {
        const recruitsDone = await runWorkerTask(schedule, 'recruits', () => processDueRecruits(pool));
        if (recruitsDone > 0) {
          console.log(`completed ${recruitsDone} recruit(s)`);
        }
      } catch (err) {
        console.error('worker recruit tick failed:', err instanceof Error ? err.message : err);
      }
    }
    if (due.defenseCrafts) {
      try {
        const defenseDone = await runWorkerTask(schedule, 'defense_crafts', () => processDueDefenseCrafts(pool));
        if (defenseDone > 0) {
          console.log(`completed ${defenseDone} defense craft(s)`);
        }
      } catch (err) {
        console.error('worker defense craft tick failed:', err instanceof Error ? err.message : err);
      }
    }
    try {
      // v34（AISLG-107）：断粮预警 / 哗变（粮食为 0 且净产量为负时城内驻军逐小时减员）
      await runWorkerTask(schedule, 'starvation', () => processStarvation(pool));
    } catch (err) {
      console.error('worker starvation tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v108（AISLG-251）：把超过 24 小时仍未支付的充值订单置 expired（内部节流到每分钟一次）
      await runWorkerTask(schedule, 'topup_orders', () => processTopupOrders(pool));
    } catch (err) {
      console.error('worker topup tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v109（AISLG-253）：清理超过 7 天保留期的兑换尝试记录（内部节流到每小时一次）
      await runWorkerTask(schedule, 'redeem_attempts', () => processRedeemAttempts(pool));
    } catch (err) {
      console.error('worker redeem tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v85（AISLG-212）：伤兵 / 俘虏 / 逃兵过期清理（读取侧也过滤，这里周期删行兜底）
      await runWorkerTask(schedule, 'troop_pools', () => processTroopPools(pool));
    } catch (err) {
      console.error('worker troop pool tick failed:', err instanceof Error ? err.message : err);
    }
    if (due.reserves) {
      try {
        // v61（AISLG-165）：野地储量到点采空——按预计采空时刻结算归属方城池（采空事件与推送在结算中产生）
        await runWorkerTask(schedule, 'reserves', () => processDueReserves(pool));
      } catch (err) {
        console.error('worker reserve tick failed:', err instanceof Error ? err.message : err);
      }
    }
    try {
      // v171（AISLG-364）：丰收令到点结算（按生效区间分段，到期后不多发；仅处理尚未 finalized 的记录）
      const harvestDone = await runWorkerTask(schedule, 'harvest_orders', () => processDueHarvestOrders(pool));
      if (harvestDone > 0) {
        console.log(`settled ${harvestDone} harvest order(s)`);
      }
    } catch (err) {
      console.error('worker harvest tick failed:', err instanceof Error ? err.message : err);
    }
    if (due.facilities) {
      try {
        // v97（AISLG-232）：望楼（野地设施）到点建成 / 升级完成（事件 facility_completed + 推送地块变化）
        const facilitiesDone = await runWorkerTask(schedule, 'facilities', () => processDueFacilities(pool));
        if (facilitiesDone > 0) {
          console.log(`completed ${facilitiesDone} facility build(s)`);
        }
      } catch (err) {
        console.error('worker facility tick failed:', err instanceof Error ? err.message : err);
      }
    }
    try {
      // v36（AISLG-114）：武将俸禄——每小时（随缩放）从主城扣，金币不足记欠饷
      await runWorkerTask(schedule, 'hero_salaries', () => processHeroSalaries(pool));
    } catch (err) {
      console.error('worker hero salary tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v94（AISLG-228）：名将忠诚度——每 24 小时（随缩放）−10，0 下野；囚禁到期未赎回则下野、胜方得结交资格
      await runWorkerTask(schedule, 'hero_loyalty', () => processHeroLoyalty(pool));
    } catch (err) {
      console.error('worker hero loyalty tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v54（AISLG-144）：武将历练到点结算——经验到账（离线也结算），升级得自由点数
      await runWorkerTask(schedule, 'hero_training', () => processHeroTraining(pool));
    } catch (err) {
      console.error('worker hero training tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v53（AISLG-145）：竞技场每日奖励——每个竞技日按当时名次给主城发金币
      await runWorkerTask(schedule, 'arena_rewards', () => processArenaRewards(pool));
    } catch (err) {
      console.error('worker arena reward tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v66（AISLG-181）：联盟——回收过期申请 / 邀请，盟主长期不活跃自动转让
      await runWorkerTask(schedule, 'alliances', () => processAlliances(pool));
    } catch (err) {
      console.error('worker alliance tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v167（AISLG-348）：联盟集结——超时解散退兵 / 同步总攻到达结算
      const ralliesDone = await runWorkerTask(schedule, 'alliance_rallies', () => processAllianceRallies(pool));
      if (ralliesDone.arrived > 0 || ralliesDone.expired > 0 || ralliesDone.resolved > 0) {
        console.log(`rallies arrived=${ralliesDone.arrived} expired=${ralliesDone.expired} resolved=${ralliesDone.resolved}`);
      }
    } catch (err) {
      console.error('worker alliance rally tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v168（AISLG-350）：联盟资源求助——每 10 秒清理过期未募满的求助单
      const expiredHelps = await runWorkerTask(schedule, 'alliance_helps', () => processAllianceHelps(pool));
      if (expiredHelps > 0) {
        console.log(`expired ${expiredHelps} alliance help request(s)`);
      }
    } catch (err) {
      console.error('worker alliance help tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v98（AISLG-238）：本人和 Agent 都 7 天没上线的账号，名下野地全部收回（内部节流到每小时）
      const reclaimed = await runWorkerTask(schedule, 'inactive_territories', () => processInactiveTerritories(pool));
      if (reclaimed.accounts > 0) {
        console.log(`reclaimed ${reclaimed.tiles} wilderness tile(s) from ${reclaimed.accounts} inactive account(s)`);
      }
    } catch (err) {
      console.error('worker inactive territory tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v79（AISLG-200）：洛阳窗口回满城防 / 预告 / 开始 / 结束播报（内部节流到 5 秒）
      await runWorkerTask(schedule, 'luoyang', () => processLuoyang(pool));
    } catch (err) {
      console.error('worker luoyang tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v111（AISLG-259）：名城任期——到期前 24 小时 / 1 小时提醒，到点掉城回 NPC（内部节流到 5 秒）
      const famous = await runWorkerTask(schedule, 'famous_tenure', () => processFamousTenure(pool));
      if (famous.expired > 0) {
        console.log(`expired ${famous.expired} famous city tenure(s)`);
      }
    } catch (err) {
      console.error('worker famous tenure tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v78（AISLG-196）：交易所 48 小时过期挂单自动撤单退款（内部节流到 10 秒）
      const expired = await runWorkerTask(schedule, 'market_orders', () => processMarketOrders(pool));
      if (expired > 0) {
        console.log(`expired ${expired} market order(s)`);
      }
    } catch (err) {
      console.error('worker market tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v75（AISLG-198）：剧本战场——日程 / 耗粮 / 积分 / 风向节流到 5 秒；行军按探针每秒结算
      await runWorkerTask(schedule, 'battlefield', () => processBattlefield(pool, due.battlefieldMovements));
    } catch (err) {
      console.error('worker battlefield tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v29（AISLG-76）：黄巾之乱——起事 / 坐大 / 大营发兵 / 到时限收场
      await runWorkerTask(schedule, 'yellow_turban', () => processYellowTurban(pool));
    } catch (err) {
      console.error('worker yellow turban tick failed:', err instanceof Error ? err.message : err);
    }
    try {
      // v28（AISLG-78）：移动目标——过期清理、流寇路过玩家野地的掠夺、按活跃玩家数补刷
      await runWorkerTask(schedule, 'moving_targets', () => processMovingTargets(pool));
    } catch (err) {
      console.error('worker moving target tick failed:', err instanceof Error ? err.message : err);
    }
    if (due.research) {
      try {
        // v27（AISLG-77）：到期的科技研究结算（等级账号共享，生效前按旧等级切分各城产量）
        const researchDone = await runWorkerTask(schedule, 'research', () => processDueResearch(pool));
        if (researchDone > 0) {
          console.log(`completed ${researchDone} research(es)`);
        }
      } catch (err) {
        console.error('worker research tick failed:', err instanceof Error ? err.message : err);
      }
    }
    if (due.marches) {
      try {
        const marchesDone = await processDueMarches(pool, schedule);
        if (marchesDone > 0) {
          console.log(`resolved ${marchesDone} march(es)`);
        }
      } catch (err) {
        console.error('worker march tick failed:', err instanceof Error ? err.message : err);
      }
    }
    try {
      // v92（AISLG-224）：行军去程结算后的探索写入与探索简报（开关关闭时同样记录，不丢数据）
      await runWorkerTask(schedule, 'fog_exploration', () => processFogExploration(pool));
    } catch (err) {
      console.error('worker fog tick failed:', err instanceof Error ? err.message : err);
    }
    if (due.npcAttacks) {
      try {
        // v23（AISLG-57）：到期的 NPC 袭击到达结算（预警期间增援的部队一并参战）
        const attacksDone = await runWorkerTask(schedule, 'npc_attacks', () => processDueNpcAttacks(pool));
        if (attacksDone > 0) {
          console.log(`resolved ${attacksDone} npc attack(s)`);
        }
      } catch (err) {
        console.error('worker npc attack tick failed:', err instanceof Error ? err.message : err);
      }
    }
    // v86（AISLG-211）：清理过期的计谋城效果与免疫行（每分钟最多一次）
    if (Date.now() - lastStratagemPurge >= STRATAGEM_PURGE_MS) {
      lastStratagemPurge = Date.now();
      try {
        await runWorkerTask(schedule, 'stratagem_purge', () => purgeExpiredStratagems(pool));
      } catch (err) {
        console.error('worker stratagem purge failed:', err instanceof Error ? err.message : err);
      }
      try {
        const expiredTransfers = await runWorkerTask(schedule, 'city_transfer_expire', () => expirePendingCityTransfers(pool));
        for (const item of expiredTransfers) {
          await runWorkerTask(schedule, 'city_transfer_notify', () => notifyCityTransfer(pool, [item.fromAccountId, item.toAccountId], {
            reason: 'expired',
            transferId: item.id,
            cityId: item.cityId,
            status: 'expired',
          }));
        }
      } catch (err) {
        console.error('worker city transfer expire failed:', err instanceof Error ? err.message : err);
      }
    }
  };

  // 不重叠：上一轮未结束（如换季进行中）时跳过本轮，各步骤与换季永远串行
  const schedule = diagEnabled() ? new MarchSchedule(TICK_MS) : undefined;
  let activeTick: Promise<void> | undefined;
  const runTick = (): Promise<void> => {
    schedule?.beginTick();
    activeTick = tick().finally(() => {
      schedule?.endTick();
      activeTick = undefined;
    });
    return activeTick;
  };
  const timer = setInterval(() => {
    schedule?.onTimer(!!activeTick);
    if (!activeTick) {
      void runTick();
    }
  }, TICK_MS);

  // NPC 袭击发起定时器（v23 AISLG-57）：见 npc-raid-timer.ts
  const stopRaidTimer = startNpcRaidTimer(pool);
  // 五方势力的吞城定时器（v99 AISLG-239）：见 faction-tick.ts（换季进行中不吞城）
  const stopFactionTimer = startFactionTimer(pool);
  // 五方势力的围攻定时器（v100 AISLG-240）：见 faction-siege-tick.ts（发起围攻与到期结算）
  const stopFactionSiegeTimer = startFactionSiegeTimer(pool);
  // 老巢定时器（v101 AISLG-241）：每天刷新每营战力 + 24 小时没人进攻恢复 1 营（见 faction-lair-tick.ts）
  const stopFactionLairTimer = startFactionLairTimer(pool);
  // AISLG-372：战报与事件保留 7 天，独立连接池分批清理。
  const stopRetentionTimer = startRetentionTimer();

  // 排行榜快照（v23 AISLG-61）：每 10 分钟整榜重算（数值与玩家页面同源，
  // 查询读快照，不做实时全表统计）；启动时先算一次，榜很快可用
  void trackWorkerJob(refreshLeaderboards(pool)).catch((err) => {
    console.error('leaderboard refresh failed:', err instanceof Error ? err.message : err);
  });
  const leaderboardTimer = setInterval(() => {
    if (isSeasonResetting()) {
      return;
    }
    void trackWorkerJob(refreshLeaderboards(pool)).catch((err) => {
      console.error('leaderboard refresh failed:', err instanceof Error ? err.message : err);
    });
  }, LEADERBOARD_REFRESH_MS);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(leaderboardTimer);
    console.log(`received ${signal}, worker shutting down`);
    clearInterval(timer);
    stopProbe.stop();
    stopLoopLag();
    stopRaidTimer();
    stopFactionTimer();
    stopFactionSiegeTimer();
    stopFactionLairTimer();
    // 停止接收新任务后再等本轮和独立清理收尾，避免下一步借到已关闭的池。
    await Promise.all([stopRetentionTimer(), activeTick, drainWorkerJobs()]);
    batchSampler.stop();
    await stopPerf();
    await Promise.all([pool.end(), maintenancePool.end()]);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await runTick();
}

main().catch((err) => {
  console.error('slg-worker failed to start:', err);
  process.exit(1);
});
