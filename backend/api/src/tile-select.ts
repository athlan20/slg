import { effectiveLevelSql } from '../../common/src/production';
import { honorTitleJoinSql } from '../../common/src/honor-title';

// $1 恒为请求账号 id（NPC 城池的 garrison 掩蔽按其侦察快照判定，v17；null 匹配不到任何行）
function tileSelect(detail: boolean, observed = false) {
  return `
  SELECT wt.x, wt.y, wt.terrain, wt.kind, wt.level, wt.owner_city_id, wt.npc, wt.plundered_at,
         c.account_id AS owner_account_id, a.username AS owner_username, a.nobility AS owner_nobility, c.name AS owner_city_name,
         honor_title.owner_display_title, COALESCE(honor_champion.owner_champion, false) AS owner_champion,
         (c.created_at IS NOT NULL AND c.created_at = om.first_created) AS owner_is_main_city,
         (am_me.alliance_id IS NOT NULL AND am_me.alliance_id = am_o.alliance_id AND c.account_id <> $1) AS owner_is_ally,
         (c.account_id <> $1 AND ((am_me.alliance_id IS NOT NULL AND am_me.alliance_id = am_o.alliance_id) OR r.relation = 'friendly')) AS owner_can_assist,
         CASE
           WHEN c.account_id = $1 THEN 'self'
           WHEN am_me.alliance_id IS NOT NULL AND am_me.alliance_id = am_o.alliance_id THEN 'ally'
           WHEN r.relation = 'friendly' THEN 'friendly'
           WHEN r.relation = 'hostile' THEN 'hostile'
           WHEN r.relation = 'neutral' AND r.no_attack_until > now() THEN 'friendly'
           ELSE 'neutral'
         END AS owner_relation,
         c.truce_until AS owner_city_truce_until,
         CASE WHEN a.item_truce_city_id = c.id THEN a.item_truce_until END AS owner_item_truce_until, a.newbie_until AS owner_newbie_until, a.self_truce_until AS owner_shield_until,
         wt.owner_changed_until, c.durability, c.durability_settled_at,
         at.level AS owner_repair_level,
         c.created_at AS owner_created_at, om.first_created AS owner_main_created_at,
         COALESCE((SELECT sum(ta.count) FROM tile_army ta WHERE ta.x = wt.x AND ta.y = wt.y), 0)::int AS garrison,
         si.detail->'garrison' AS intel_garrison, si.detail->'npcStock' AS intel_stock, si.scouted_at AS intel_at,
         si.detail->'defenses' AS intel_defenses,
         si.detail->>'detail' AS intel_detail, si.detail->'garrisonTotal' AS intel_total,
         row_to_json(yc) AS camp_json,
         wt.wild_hero, wt.wild_lead, wt.wild_force, wt.wild_wit, wt.faction_lair,
         fl.destroyed_at AS lair_destroyed_at,
         wt.reserve, wt.reserve_at, c.settled_at AS owner_settled_at, c.famous_expires_at AS owner_famous_expires_at,
         (SELECT b.until FROM famous_expiry_bans b
           WHERE b.famous_name = COALESCE(c.famous_name, wt.npc->'famous'->>'name')
             AND b.account_id = $1 AND b.until > now()) AS requester_ban_until,
         wf.kind AS facility_kind, wf.level AS facility_level,
         EXISTS (SELECT 1 FROM famous_heroes fh WHERE fh.name = wt.wild_hero AND fh.owner_account_id = $1) AS wild_claimed
         ${observed ? ', wt.xmin::text AS world_revision' : ''}
         ${detail ? `, COALESCE((SELECT json_object_agg(t.troop, t.count) FROM tile_army t
                       WHERE t.x = wt.x AND t.y = wt.y), '{}'::json) AS army,
           ng.remaining, ng.updated_at, now() AS now, wf.building_to, wf.finish_at,
           fc.id AS fixed_city_id, c.famous_name AS owner_famous_name,
           COALESCE(${effectiveLevelSql('g.level', "'government'", 'c.famous_name')}, 0)::int AS owner_government,
           EXISTS (SELECT 1 FROM city_discards d WHERE d.x = wt.x AND d.y = wt.y AND d.account_id = $1 AND d.until > now()) AS discard_cooldown` : ''}
  FROM world_tiles wt
  ${detail ? 'LEFT JOIN native_garrison_state ng ON ng.x = wt.x AND ng.y = wt.y' : ''}
  LEFT JOIN cities c ON c.id = wt.owner_city_id
  ${detail ? "LEFT JOIN fixed_cities fc ON fc.x = wt.x AND fc.y = wt.y LEFT JOIN city_buildings g ON g.city_id = c.id AND g.kind = 'government'" : ''}
  LEFT JOIN accounts a ON a.id = c.account_id
  LEFT JOIN account_techs at ON at.account_id = c.account_id AND at.tech = 'repair'
  LEFT JOIN alliance_members am_me ON am_me.account_id = $1
  LEFT JOIN alliance_members am_o ON am_o.account_id = c.account_id
  LEFT JOIN alliance_relations r ON r.a_id = LEAST(am_me.alliance_id, am_o.alliance_id)
    AND r.b_id = GREATEST(am_me.alliance_id, am_o.alliance_id)
  LEFT JOIN LATERAL (
    SELECT MIN(c2.created_at) AS first_created
    FROM cities c2
    WHERE c2.account_id = c.account_id
  ) om ON c.account_id IS NOT NULL
  LEFT JOIN scout_intel si ON si.account_id = $1 AND si.x = wt.x AND si.y = wt.y
  LEFT JOIN yt_camps yc ON yc.x = wt.x AND yc.y = wt.y AND yc.status = 'active'
  LEFT JOIN wilderness_facilities wf ON wf.x = wt.x AND wf.y = wt.y
  LEFT JOIN faction_lairs fl ON fl.key = wt.faction_lair
  ${honorTitleJoinSql('c.account_id')}
`;
}

export const TILE_SELECT = tileSelect(false);
export const DETAIL_SELECT = tileSelect(true);

export const OBSERVED_TILE_SELECT = tileSelect(false, true);
export const OBSERVED_DETAIL_SELECT = tileSelect(true, true);
