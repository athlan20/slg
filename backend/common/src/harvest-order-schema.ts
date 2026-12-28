// 丰收令生效记录（AISLG-364，v171）：
// harvest_orders = 每个「账号 × 目标」的生效区间（单城或单块野地，支持同目标叠加延长）。
// 结算按 starts_at / ends_at 区间分段（见 harvest-order.ts / harvest-order-settle.ts）。
// 失去目标时由 world_tiles / cities 上的触发器立即把 ends_at 截到当前时刻：
// - 野地易主 / 变为城池 / 被删除：该坐标的野地丰收令立刻终止；
// - 城池易主（account_id 变化）：该城的单城丰收令立刻终止（新占领者不继承）。
// 换季时随 RESET_TABLES 清空。

export const HARVEST_ORDER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS harvest_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  target_type text NOT NULL CHECK (target_type IN ('city', 'tile')),
  city_id uuid NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
  x integer,
  y integer,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  finalized_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (target_type = 'city' AND x IS NULL AND y IS NULL) OR
    (target_type = 'tile' AND x IS NOT NULL AND y IS NOT NULL)
  ),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS idx_harvest_orders_city_range ON harvest_orders (city_id, starts_at, ends_at);
CREATE INDEX IF NOT EXISTS idx_harvest_orders_account_ends ON harvest_orders (account_id, ends_at);
CREATE INDEX IF NOT EXISTS idx_harvest_orders_tile ON harvest_orders (x, y) WHERE target_type = 'tile';
CREATE INDEX IF NOT EXISTS idx_harvest_orders_due_finalize ON harvest_orders (ends_at) WHERE finalized_at IS NULL;

CREATE OR REPLACE FUNCTION harvest_order_end_tile_effects() RETURNS trigger AS $$
DECLARE
  old_x integer;
  old_y integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    old_x := OLD.x;
    old_y := OLD.y;
  ELSE
    IF NEW.owner_city_id IS NOT DISTINCT FROM OLD.owner_city_id
       AND NEW.kind IS NOT DISTINCT FROM OLD.kind THEN
      RETURN NEW;
    END IF;
    old_x := OLD.x;
    old_y := OLD.y;
  END IF;
  UPDATE harvest_orders
     SET ends_at = LEAST(ends_at, now()), updated_at = now()
   WHERE target_type = 'tile' AND x = old_x AND y = old_y AND ends_at > now();
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 触发器替换放在单个 DO 块里，避免拆条执行时出现「已 DROP、尚未 CREATE」的可观察窗口。
DO $harvest_trigger$ BEGIN
  EXECUTE 'DROP TRIGGER IF EXISTS trg_harvest_order_tile_change ON world_tiles';
  EXECUTE 'CREATE TRIGGER trg_harvest_order_tile_change AFTER UPDATE OF owner_city_id, kind ON world_tiles FOR EACH ROW EXECUTE FUNCTION harvest_order_end_tile_effects()';
END $harvest_trigger$;

DO $harvest_trigger$ BEGIN
  EXECUTE 'DROP TRIGGER IF EXISTS trg_harvest_order_tile_delete ON world_tiles';
  EXECUTE 'CREATE TRIGGER trg_harvest_order_tile_delete BEFORE DELETE ON world_tiles FOR EACH ROW EXECUTE FUNCTION harvest_order_end_tile_effects()';
END $harvest_trigger$;

CREATE OR REPLACE FUNCTION harvest_order_end_city_effects() RETURNS trigger AS $$
BEGIN
  IF NEW.account_id IS DISTINCT FROM OLD.account_id THEN
    UPDATE harvest_orders
       SET ends_at = LEAST(ends_at, now()), updated_at = now()
     WHERE city_id = OLD.id AND account_id = OLD.account_id
       AND ends_at > now();
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $harvest_trigger$ BEGIN
  EXECUTE 'DROP TRIGGER IF EXISTS trg_harvest_order_city_owner ON cities';
  EXECUTE 'CREATE TRIGGER trg_harvest_order_city_owner AFTER UPDATE OF account_id ON cities FOR EACH ROW EXECUTE FUNCTION harvest_order_end_city_effects()';
END $harvest_trigger$;
`;
