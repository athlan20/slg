// 已探索地块的驻军总数纯函数单测（AISLG-322）：无需数据库。
import assert from 'node:assert/strict';
import test from 'node:test';
import { exploredTileView, type OwnerRelation, type TileFacts } from '../api/src/fog-view';
import type { SeenRow } from '../common/src/fog-db';
import { TROOP_KINDS, type ArmyCounts } from '../common/src/protocol';

const relations = new Map<string, OwnerRelation>();
const famousAt = new Map<string, string>();
const emptyCounts = Object.fromEntries(TROOP_KINDS.map((kind) => [kind, 0])) as ArmyCounts;

function makeSeen(kind: SeenRow['kind'], ownerCityId: string | null = null): SeenRow {
  return {
    x: 100,
    y: 100,
    kind,
    level: kind === 'city' ? 0 : 3,
    ownerAccountId: ownerCityId ? 'acc-2' : null,
    ownerUsername: ownerCityId ? 'bob' : null,
    ownerCityId,
    ownerCityName: ownerCityId ? 'BobCity' : null,
    wildFamous: false,
    facilityLevel: 0,
    seenAt: new Date('2026-12-14T08:00:00.000Z'),
  };
}

function makeFacts(realKind: TileFacts['realKind']): TileFacts {
  return { x: 100, y: 100, terrain: 'plain', realKind, realLevel: realKind === 'city' ? 0 : 3, camp: null };
}

test('exploredTileView：已侦察的野地与玩家城返回侦察快照驻军总数（含精确与粗略范围中值）', () => {
  const scoutedAt = new Date('2026-12-14T08:30:00.000Z');
  const wildExact = exploredTileView(
    makeFacts('wilderness'),
    makeSeen('wilderness'),
    relations,
    famousAt,
    { garrison: { ...emptyCounts, militia: 12, archer: 8 }, defenses: null, npcStock: null, detail: 'exact', garrisonTotal: { min: 20, max: 20 }, scoutedAt },
  );
  assert.equal(wildExact.garrison, 20);

  const wildRough = exploredTileView(
    makeFacts('wilderness'),
    makeSeen('wilderness'),
    relations,
    famousAt,
    { garrison: emptyCounts, defenses: null, npcStock: null, detail: 'rough', garrisonTotal: { min: 10, max: 14 }, scoutedAt },
  );
  assert.equal(wildRough.garrison, 12);

  const cityExact = exploredTileView(
    makeFacts('city'),
    makeSeen('city', 'city-2'),
    relations,
    famousAt,
    { garrison: { ...emptyCounts, pikeman: 15, cavalry: 10 }, defenses: null, npcStock: null, detail: 'exact', garrisonTotal: { min: 25, max: 25 }, scoutedAt },
  );
  assert.equal(cityExact.garrison, 25);

  const cityRough = exploredTileView(
    makeFacts('city'),
    makeSeen('city', 'city-2'),
    relations,
    famousAt,
    { garrison: emptyCounts, defenses: null, npcStock: null, detail: 'rough', garrisonTotal: { min: 20, max: 30 }, scoutedAt },
  );
  assert.equal(cityRough.garrison, 25);
});

test('exploredTileView：未侦察的野地、玩家城与 NPC 城驻军保持为 0', () => {
  assert.equal(exploredTileView(makeFacts('wilderness'), makeSeen('wilderness'), relations, famousAt, undefined).garrison, 0);
  assert.equal(exploredTileView(makeFacts('city'), makeSeen('city', 'city-2'), relations, famousAt, undefined).garrison, 0);
  assert.equal(exploredTileView(makeFacts('npc_city'), makeSeen('npc_city'), relations, famousAt, undefined).garrison, 0);
});
