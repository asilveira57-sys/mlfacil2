-- Magalu fase 2 (29/nov/2026): canal do preço/estoque (exigido no PATCH de preço e estoque) e motivo do bloqueio
-- (GET /seller/v1/portfolios/skus/{sku}/validation-info → errors[].message e errors[].rules[].field).
ALTER TABLE public.magalu_skus ADD COLUMN IF NOT EXISTS canal_id text;
ALTER TABLE public.magalu_skus ADD COLUMN IF NOT EXISTS bloqueio_motivo text;
ALTER TABLE public.magalu_skus ADD COLUMN IF NOT EXISTS bloqueio_campos text[];
