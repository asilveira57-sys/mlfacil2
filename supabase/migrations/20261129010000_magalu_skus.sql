-- Anúncios (SKUs) Magalu em cache (29/nov/2026). Preenchido pela função magalu-catalog (ação sync_skus),
-- que junta o SKU (/portfolios/skus) com preço (/portfolios/prices/{sku}) e estoque (/portfolios/stocks/{sku}).
-- Serve à tela "Anúncios Magalu" e, depois, ao replicador ML → Magalu (para não recriar SKU que já existe).
CREATE TABLE IF NOT EXISTS public.magalu_skus (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  magalu_account_id uuid NOT NULL REFERENCES public.magalu_accounts(id) ON DELETE CASCADE,
  sku text NOT NULL,
  group_id text,
  title text,
  status text,                 -- PUBLISHED | BLOCKED | ... (status de publicação na Magalu)
  active boolean,
  brand text,
  ean text,
  imagem text,
  url text,
  preco numeric,               -- preço de venda (reais)
  preco_de numeric,            -- preço "de" (list_price)
  estoque integer,
  updated_at_magalu timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (magalu_account_id, sku)
);
ALTER TABLE public.magalu_skus ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS magalu_skus_select_own ON public.magalu_skus;
CREATE POLICY magalu_skus_select_own ON public.magalu_skus FOR SELECT TO authenticated USING (user_id = auth.uid());
REVOKE ALL ON public.magalu_skus FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.magalu_skus FROM authenticated;
GRANT SELECT ON public.magalu_skus TO authenticated;
