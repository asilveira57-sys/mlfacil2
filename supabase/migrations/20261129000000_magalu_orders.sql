-- Pedidos Magalu (29/nov/2026). Uma linha por ENTREGA (pacote): na Magalu a nota fiscal, a etiqueta e o envio
-- são por entrega, e um pedido pode ter mais de uma. Mesmo cuidado da Shopee: NÃO guardamos nome, CPF,
-- telefone nem endereço do comprador (a API devolve, mas só o necessário para operar fica gravado).
-- A etiqueta é gerada na hora pela função magalu-orders e aberta no navegador, sem ficar gravada.
CREATE TABLE IF NOT EXISTS public.magalu_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  magalu_account_id uuid NOT NULL REFERENCES public.magalu_accounts(id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  order_id text NOT NULL,
  order_code text NOT NULL,              -- número do pedido que aparece no Portal do Seller
  order_status text,                     -- new | approved | finished | cancelled ...
  delivery_id text NOT NULL,             -- id usado para NF-e, etiqueta e envio
  delivery_code text,                    -- LU-<pedido>-<n>
  delivery_status text,                  -- approved | invoiced | shipped | delivered | cancelled ...
  channel_id text,                       -- canal (ex.: Magalu-Mktplace), exigido na etiqueta
  purchased_at timestamptz,
  updated_at timestamptz,
  limite_envio date,                     -- shipping.handling_time.limit_date (data em UTC, como a Magalu manda)
  prazo_entrega date,                    -- shipping.deadline.limit_date
  total numeric,                         -- valores já em reais (a API manda em centavos)
  frete numeric,
  desconto numeric,
  comissao numeric,
  modalidade text,                       -- ex.: "Agência Magalu" (Magalu Entregas)
  transportadora text,                   -- ex.: Magalu Entregas
  uf_destino text,                       -- só a UF, para saber a região sem guardar o endereço
  itens jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{sku, nome, quantidade, preco, imagem}]
  etiqueta_gerada_em timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (magalu_account_id, delivery_id)
);
CREATE INDEX IF NOT EXISTS magalu_orders_conta_data_idx ON public.magalu_orders (magalu_account_id, purchased_at DESC);

ALTER TABLE public.magalu_orders ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS magalu_orders_select_own ON public.magalu_orders;
CREATE POLICY magalu_orders_select_own ON public.magalu_orders FOR SELECT TO authenticated USING (user_id = auth.uid());
REVOKE ALL ON public.magalu_orders FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.magalu_orders FROM authenticated;
GRANT SELECT ON public.magalu_orders TO authenticated;
