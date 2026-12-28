// 领取当季待领取名将（v172，AISLG-365）：服务端在同一事务内复核本赛季、账号、资格、名额与全服唯一归属，
// 原子完成「发将 + 核销待领资格」；任一失败回滚并保留原资格。锁序：账号咨询锁 → 名将咨询锁 → 待领行。
import type pg from 'pg';
import { FAMOUS_HERO_CAP, uniqueFamousHeroDefByName } from './hero';
import { attemptGrantFamousHero, type AccountHeroRow } from './hero-db';
import {
  deletePendingGrant,
  loadPendingGrantByName,
  loadPendingGrantForAccount,
  lockHeroAccount,
  lockHeroName,
  type HeroPendingGrantRow,
} from './hero-pending-db';
import { getCurrentSeason, type SeasonRow } from './season-db';

export type ClaimPendingResult =
  | { status: 'claimed'; hero: AccountHeroRow; pending: HeroPendingGrantRow; season: SeasonRow }
  | { status: 'not_found' }
  | { status: 'expired'; pending: HeroPendingGrantRow; seasonEndAt: Date | null }
  | { status: 'cap_full'; famousCount: number; famousCap: number; pending: HeroPendingGrantRow; season: SeasonRow }
  | { status: 'already_owned'; ownerAccountId: string; pending: HeroPendingGrantRow; season: SeasonRow }
  | { status: 'reserved'; pending: HeroPendingGrantRow | null };

/** 领取指定名将的待领取资格（调用方事务内；出错回滚即可保留原资格） */
export async function claimPendingFamousHero(
  client: pg.PoolClient,
  accountId: string,
  heroName: string,
): Promise<ClaimPendingResult> {
  const def = uniqueFamousHeroDefByName(heroName);
  if (!def) {
    return { status: 'not_found' };
  }
  await lockHeroAccount(client, accountId);
  await lockHeroName(client, def.name);
  const pending = await loadPendingGrantForAccount(client, accountId, def.name, true);
  if (!pending) {
    const other = await loadPendingGrantByName(client, def.name);
    return other ? { status: 'reserved', pending: other } : { status: 'not_found' };
  }
  const season = await getCurrentSeason(client);
  const nowRes = await client.query(`SELECT now() AS now`);
  const now = nowRes.rows[0].now as Date;
  if (!season || Number(pending.season_id) !== season.id || now.getTime() > season.endAt.getTime()) {
    return { status: 'expired', pending, seasonEndAt: season?.endAt ?? null };
  }
  const taken = await client.query(`SELECT owner_account_id FROM famous_heroes WHERE name = $1`, [def.name]);
  if (taken.rowCount) {
    return {
      status: 'already_owned',
      ownerAccountId: (taken.rows[0] as { owner_account_id: string }).owner_account_id,
      pending,
      season,
    };
  }
  const count = await client.query(
    `SELECT count(*)::int AS n FROM account_heroes WHERE account_id = $1 AND famous`,
    [accountId],
  );
  const famousCount = (count.rows[0] as { n: number }).n;
  if (famousCount >= FAMOUS_HERO_CAP) {
    return { status: 'cap_full', famousCount, famousCap: FAMOUS_HERO_CAP, pending, season };
  }
  const attempt = await attemptGrantFamousHero(client, accountId, def, undefined, { allowPendingId: pending.id });
  if (attempt.status !== 'granted') {
    if (attempt.status === 'cap_full') {
      return { status: 'cap_full', famousCount, famousCap: FAMOUS_HERO_CAP, pending, season };
    }
    if (attempt.status === 'reserved') {
      return { status: 'reserved', pending };
    }
    return { status: 'already_owned', ownerAccountId: '', pending, season };
  }
  if (!(await deletePendingGrant(client, pending.id))) {
    throw new Error('待领取资格核销失败');
  }
  return { status: 'claimed', hero: attempt.hero, pending, season };
}
