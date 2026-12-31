// AISLG-384：GET_MAP_OVERVIEW 的 includeNpc=false（小地图省略普通 NPC 城）在有 / 无战争迷雾下的完整口径。
// 需要 TEST_DATABASE_URL（一次性临时库，别指向开发库），否则跳过。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { ensureSchema } from '../common/src/db';
import { setTimeScaleCache } from '../common/src/time-scale';
import { setFogEnabledCache } from '../common/src/fog-config';
import { chunkIndexOf, newFogBits, setChunkExplored } from '../common/src/fog';
import { readFogBits } from '../common/src/fog-db';
import { Op, type InitiatorRole } from '../common/src/protocol';
import type { ConnectionRegistry, ConnInfo } from '../api/src/connections';
import { handleGetMapOverview, resetMapOverviewCache } from '../api/src/map-overview';
import { withFogRequest } from '../api/src/fog-view';
import type { HandlerContext } from '../api/src/handlers';
import { createTempDatabase, type TempDatabase } from './season-test-db';

const dbUrl = process.env.TEST_DATABASE_URL;

interface OverviewResponse {
  cities: Array<[number, number, string]>;
  exploredChunks?: string;
  exploredPercent?: number;
}

describe('小地图 includeNpc 过滤与迷雾口径（需 TEST_DATABASE_URL）', { skip: dbUrl ? false : '未设置 TEST_DATABASE_URL' }, () => {
  let pool: pg.Pool;
  let tmp: TempDatabase | undefined;
  let A: string;
  let B: string;
  let C: string;
  let D: string;
  let E: string;
  let cityA: string;
  let cityB: string;
  let cityC: string;
  let cityD: string;
  let cityE: string;
  const tag = `overview-npc-${Date.now()}`;
  const FAMOUS_NAME = '官渡';
  const SNAPSHOT_FAMOUS = '许昌';
  const HERO = '诸葛亮';

  async function tile(
    x: number,
    y: number,
    kind: string,
    opts: { ownerCity?: string | null; famousName?: string; wildHero?: string } = {},
  ) {
    await pool.query(
      `INSERT INTO world_tiles (x, y, terrain, kind, level, owner_city_id, npc, wild_hero)
       VALUES ($1, $2, 'plain', $3, 3, $4, $5, $6)
       ON CONFLICT (x, y) DO UPDATE SET terrain = 'plain', kind = EXCLUDED.kind, level = 3,
         owner_city_id = EXCLUDED.owner_city_id, npc = EXCLUDED.npc, wild_hero = EXCLUDED.wild_hero`,
      [
        x,
        y,
        kind,
        opts.ownerCity ?? null,
        opts.famousName ? JSON.stringify({ famous: { name: opts.famousName } }) : null,
        opts.wildHero ?? null,
      ],
    );
  }

  async function snapshot(
    x: number,
    y: number,
    kind: 'city' | 'npc_city',
    owner?: { account: string; city: string; name: string } | null,
  ) {
    await pool.query(
      `INSERT INTO fog_seen (account_id, x, y, kind, level, owner_account_id, owner_username, owner_city_id, owner_city_name, wild_famous, seen_at)
       VALUES ($1, $2, $3, $4, 3, $5, $6, $7, $8, false, now())
       ON CONFLICT (account_id, x, y) DO UPDATE SET kind = EXCLUDED.kind, owner_account_id = EXCLUDED.owner_account_id,
         owner_username = EXCLUDED.owner_username, owner_city_id = EXCLUDED.owner_city_id,
         owner_city_name = EXCLUDED.owner_city_name`,
      [A, x, y, kind, owner?.account ?? null, owner ? `${tag}-${owner.name}` : null, owner?.city ?? null, owner?.name ?? null],
    );
  }

  /** 把 A 的探索位图加上某格所在区块（首次调用会先做开局初始化；开局区块会落快照，之后我们再覆盖夹具） */
  async function explore(x: number, y: number) {
    await withFogRequest(pool, A, async () => undefined);
    const bits = (await readFogBits(pool, A)) ?? newFogBits();
    setChunkExplored(bits, chunkIndexOf(x, y));
    await pool.query(`UPDATE fog_explored SET bits = $2 WHERE account_id = $1`, [A, Buffer.from(bits)]);
  }

  async function overview(includeNpc?: boolean): Promise<OverviewResponse> {
    const sent: Array<{ ok?: boolean; data?: OverviewResponse; error?: { code: string } }> = [];
    const registry = {
      send: (_conn: ConnInfo, frame: { ok?: boolean; data?: OverviewResponse; error?: { code: string } }) => sent.push(frame),
    } as unknown as ConnectionRegistry;
    const ctx = { pool, registry } as unknown as HandlerContext;
    const conn = { accountId: A, role: 'player' as InitiatorRole } as unknown as ConnInfo;
    await handleGetMapOverview(ctx, conn, Op.GET_MAP_OVERVIEW, 1, includeNpc === undefined ? undefined : { includeNpc });
    const frame = sent[sent.length - 1];
    assert.equal(frame.ok, true, `overview 应成功：${JSON.stringify(frame)}`);
    return frame.data as OverviewResponse;
  }

  async function overviewPair(): Promise<{ full: OverviewResponse; trimmed: OverviewResponse }> {
    // 不清缓存：同一份数据下 full / trimmed 应复用同一份底表缓存，但结果互不污染
    const full = await overview();
    const trimmed = await overview(false);
    assert.equal(trimmed.exploredChunks, full.exploredChunks, '探索位图不随 includeNpc 改变');
    assert.equal(trimmed.exploredPercent, full.exploredPercent, '探索百分比不随 includeNpc 改变');
    assert.deepEqual(
      trimmed.cities,
      full.cities.filter(([, , side]) => side !== 'npc'),
      'includeNpc=false 必须严格等于完整结果剔除所有 side=npc 点位（保持原顺序）',
    );
    return { full, trimmed };
  }

  function sideAt(res: OverviewResponse, x: number, y: number): string | undefined {
    return res.cities.find(([px, py]) => px === x && py === y)?.[2];
  }

  before(async () => {
    setTimeScaleCache(1);
    setFogEnabledCache(true);
    resetMapOverviewCache();
    tmp = await createTempDatabase(dbUrl as string, 'map_overview_include_npc');
    pool = new pg.Pool({ connectionString: tmp.url, max: 6 });
    await ensureSchema(pool);
    const mkAccount = async (name: string) =>
      (await pool.query(`INSERT INTO accounts (username, password_hash) VALUES ($1, 'x') RETURNING id`, [`${tag}-${name}`])).rows[0].id as string;
    const mkCity = async (account: string, name: string, x: number, y: number) =>
      (await pool.query(
        `INSERT INTO cities (account_id, name, gold, wood, food, x, y) VALUES ($1, $2, 100000, 100000, 100000, $3, $4) RETURNING id`,
        [account, `${tag}-${name}`, x, y],
      )).rows[0].id as string;
    A = await mkAccount('a');
    B = await mkAccount('b');
    C = await mkAccount('c');
    D = await mkAccount('d');
    E = await mkAccount('e');
    cityA = await mkCity(A, 'a', 100, 100);
    cityB = await mkCity(B, 'b', 95, 100);
    cityC = await mkCity(C, 'c', 97, 100);
    cityD = await mkCity(D, 'd', 102, 100);
    cityE = await mkCity(E, 'e', 300, 300);

    const mkAlliance = async (name: string, leader: string) =>
      (await pool.query(`INSERT INTO alliances (name, leader_id) VALUES ($1, $2) RETURNING id`, [`${tag}-${name}`, leader])).rows[0].id as string;
    const allianceA = await mkAlliance('a', A);
    const allianceC = await mkAlliance('c', C);
    const allianceD = await mkAlliance('d', D);
    await pool.query(
      `INSERT INTO alliance_members (account_id, alliance_id, role) VALUES
         ($1, $2, 'leader'), ($3, $2, 'member'), ($4, $5, 'leader'), ($6, $7, 'leader')`,
      [A, allianceA, B, C, allianceC, D, allianceD],
    );
    await pool.query(
      `INSERT INTO alliance_relations (a_id, b_id, relation, no_attack_until)
       VALUES (LEAST($1::uuid, $3::uuid), GREATEST($1::uuid, $3::uuid), 'friendly', NULL),
              (LEAST($2::uuid, $4::uuid), GREATEST($2::uuid, $4::uuid), 'hostile', NULL)`,
      [allianceA, allianceA, allianceC, allianceD],
    );

    // 主城 (100,100) 的实时视野半径 12：可见范围内放齐各类城池 / 遗迹 / 名将 / NPC。
    await tile(100, 100, 'city', { ownerCity: cityA });
    await tile(95, 100, 'city', { ownerCity: cityB }); // 同联盟盟友
    await tile(97, 100, 'city', { ownerCity: cityC }); // 友盟
    await tile(102, 100, 'city', { ownerCity: cityD }); // 敌对
    await tile(110, 100, 'npc_city'); // 可见普通 NPC：full 有，trim 无
    await tile(105, 100, 'npc_city', { famousName: FAMOUS_NAME }); // 可见名城
    await tile(108, 100, 'wilderness');
    await pool.query(`INSERT INTO fog_relics (x, y, tier, kind) VALUES (108, 100, 'common', 'granary')`);
    await tile(112, 100, 'wilderness', { wildHero: HERO }); // 名将处所
    // 109,100 先有玩家城旧快照，当前世界格是普通 NPC 且在实时视野内：
    // trim 必须连旧快照一起压掉（不能漏出“玩家城变 NPC 前的旧归属”）。
    await tile(109, 100, 'npc_city');

    await pool.query(`INSERT INTO famous_cities (name, x, y) VALUES ($1, 105, 100), ($2, 540, 500)`, [FAMOUS_NAME, SNAPSHOT_FAMOUS]);

    // 开局初始化（会写入开局区块快照）；之后再放远一点的已探索快照夹具。
    await withFogRequest(pool, A, async () => undefined);
    await snapshot(109, 100, 'city', { account: D, city: cityD, name: 'd' });

    // 远离视野但已探索的区块：验证历史快照、名城快照、关系快照、玩家城变 NPC 后的快照。
    for (const [x, y] of [[500, 500], [520, 500], [540, 500], [560, 500], [580, 500]] as const) {
      await explore(x, y);
    }
    await snapshot(500, 500, 'npc_city');
    await snapshot(520, 500, 'city', { account: C, city: cityC, name: 'c' });
    await snapshot(540, 500, 'npc_city');
    await snapshot(560, 500, 'city', { account: D, city: cityD, name: 'd' });
    await snapshot(580, 500, 'city', { account: E, city: cityE, name: 'e' });
    // 560,500 当前世界格已变成普通 NPC（玩家城迁走后被 NPC 占据）：不在视野内时仍按历史快照展示。
    await tile(560, 500, 'npc_city');
    // 未探索的 NPC 与世界格都不应泄露到任何模式的小地图。
    await tile(600, 600, 'npc_city');
    await snapshot(620, 600, 'city', { account: D, city: cityD, name: 'd' });
  });

  after(async () => {
    setFogEnabledCache(null);
    resetMapOverviewCache();
    await pool?.end();
    await tmp?.drop();
  });

  test('开迷雾：trimmed === full 剔除 npc；名城易主、历史快照、玩家城变 NPC、遗迹 / 名将 / 联盟关系全部符合口径', async () => {
    setFogEnabledCache(true);
    resetMapOverviewCache();
    let pair = await overviewPair();
    const fullSides = new Map(pair.full.cities.map(([x, y, side]) => [`${x},${y}`, side]));
    const trimmedSides = new Map(pair.trimmed.cities.map(([x, y, side]) => [`${x},${y}`, side]));

    // 可见范围内各类点位
    assert.equal(fullSides.get('100,100'), 'own');
    assert.equal(trimmedSides.get('100,100'), 'own');
    assert.equal(fullSides.get('95,100'), 'ally');
    assert.equal(trimmedSides.get('95,100'), 'ally');
    assert.equal(fullSides.get('97,100'), 'friendly');
    assert.equal(trimmedSides.get('97,100'), 'friendly');
    assert.equal(fullSides.get('102,100'), 'hostile');
    assert.equal(trimmedSides.get('102,100'), 'hostile');
    assert.equal(trimmedSides.has('110,100'), false, '普通 NPC 在 trimmed 中省略');
    assert.equal(fullSides.get('110,100'), 'npc');
    assert.equal(fullSides.get('105,100'), 'famous');
    assert.equal(trimmedSides.get('105,100'), 'famous', '名城不能被当成普通 NPC 省略');
    assert.equal(trimmedSides.get('108,100'), 'relic', '遗迹保留');
    assert.equal(trimmedSides.get('112,100'), 'hero_site', '名将处所保留');

    // 109,100：实时看到普通 NPC 后，旧玩家城快照不能漏出
    assert.equal(fullSides.get('109,100'), 'npc');
    assert.equal(trimmedSides.has('109,100'), false, '实时普通 NPC 应压掉同格历史玩家城快照');

    // 已探索快照：普通 NPC 快照裁剪；名城快照保留；关系 / 玩家城变 NPC / 无关系快照保留
    assert.equal(fullSides.get('500,500'), 'npc');
    assert.equal(trimmedSides.has('500,500'), false, '普通 NPC 历史快照裁剪');
    assert.equal(fullSides.get('520,500'), 'friendly');
    assert.equal(trimmedSides.get('520,500'), 'friendly', '友盟快照保留');
    assert.equal(fullSides.get('540,500'), 'famous');
    assert.equal(trimmedSides.get('540,500'), 'famous', '名城 npc 快照（SQL 过滤后仍保留）');
    assert.equal(fullSides.get('560,500'), 'hostile');
    assert.equal(trimmedSides.get('560,500'), 'hostile', '玩家城变 NPC 后，已探索历史快照仍保留');
    assert.equal(fullSides.get('580,500'), 'enemy');
    assert.equal(trimmedSides.get('580,500'), 'enemy');

    // 未探索不泄露（完整与裁剪均不可见）
    assert.equal(fullSides.has('600,600'), false);
    assert.equal(trimmedSides.has('600,600'), false);
    assert.equal(fullSides.has('620,600'), false);
    assert.equal(trimmedSides.has('620,600'), false);

    // 名城归属变化：未占领（famous）→ 被玩家占领（按玩家关系着色，不再是 famous）→ 恢复未占领。
    await tile(105, 100, 'city', { ownerCity: cityD });
    resetMapOverviewCache();
    pair = await overviewPair();
    assert.equal(sideAt(pair.full, 105, 100), 'hostile');
    assert.equal(sideAt(pair.trimmed, 105, 100), 'hostile', '被占领名城按玩家城归属，且两个模式一致');
    assert.equal(sideAt(pair.trimmed, 105, 100) === 'famous', false);
    assert.equal(sideAt(pair.trimmed, 110, 100), undefined);

    await tile(105, 100, 'npc_city', { famousName: FAMOUS_NAME });
    resetMapOverviewCache();
    pair = await overviewPair();
    assert.equal(sideAt(pair.full, 105, 100), 'famous');
    assert.equal(sideAt(pair.trimmed, 105, 100), 'famous', '恢复未占领后重新按名城展示');
  });

  test('关迷雾：trimmed === full 剔除 npc；普通 NPC 全图省略但名城 / 玩家城 / 关系保留；缓存与模式隔离', async () => {
    setFogEnabledCache(false);
    resetMapOverviewCache();
    const { full, trimmed } = await overviewPair();
    const fullMap = new Map(full.cities.map(([x, y, side]) => [`${x},${y}`, side]));
    const trimmedMap = new Map(trimmed.cities.map(([x, y, side]) => [`${x},${y}`, side]));

    assert.equal(full.exploredChunks, undefined);
    assert.equal(trimmed.exploredChunks, undefined);
    assert.equal(trimmedMap.get('100,100'), 'own');
    assert.equal(trimmedMap.get('95,100'), 'ally');
    assert.equal(trimmedMap.get('97,100'), 'friendly');
    assert.equal(trimmedMap.get('102,100'), 'hostile');
    assert.equal(trimmedMap.get('105,100'), 'famous');
    assert.equal(fullMap.get('110,100'), 'npc');
    assert.equal(trimmedMap.has('110,100'), false);
    assert.equal(fullMap.get('109,100'), 'npc');
    assert.equal(trimmedMap.has('109,100'), false);
    assert.equal(fullMap.get('560,500'), 'npc');
    assert.equal(trimmedMap.has('560,500'), false);
    assert.equal(fullMap.get('600,600'), 'npc');
    assert.equal(trimmedMap.has('600,600'), false);

    // 同一底表缓存服务两种模式，再取一次完整结果仍完整（裁剪没有污染缓存）。
    const fullAgain = await overview();
    assert.deepEqual(fullAgain.cities, full.cities);
  });
});
