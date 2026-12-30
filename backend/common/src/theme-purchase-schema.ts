// Paid cosmetics belong to accounts. Season and game-account resets leave this table intact.
export const THEME_PURCHASE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS theme_purchases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  theme_id text NOT NULL,
  provider text NOT NULL,
  provider_product_id text NOT NULL,
  price_minor integer NOT NULL CHECK (price_minor > 0),
  currency text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'expired', 'reversed')),
  checkout_id text,
  checkout_url text,
  provider_order_id text,
  creating_until timestamptz,
  paid_at timestamptz,
  amount_paid_minor integer,
  refunded_minor integer NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS theme_purchase_live ON theme_purchases (account_id, theme_id)
  WHERE status IN ('pending', 'paid');
CREATE UNIQUE INDEX IF NOT EXISTS theme_purchase_checkout ON theme_purchases (provider, checkout_id);
CREATE UNIQUE INDEX IF NOT EXISTS theme_purchase_provider_order ON theme_purchases (provider, provider_order_id);
`;
