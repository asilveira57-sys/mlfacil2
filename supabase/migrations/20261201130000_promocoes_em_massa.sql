-- ============================================================================
-- 01/dez/2026 — Central de Promoções: adesão em massa com lucro esperado.
-- JÁ APLICADO no banco via query_database (este arquivo é o histórico).
--
-- promo_adesoes          histórico de cada tentativa de adesão/remoção feita pela
--                        tela "Aderir em massa" (função promotions-engine): preço,
--                        desconto, lucro esperado, ok/erro e a mensagem do ML.
-- promo_custos_itens(seller, [{item_id, sku}]) devolve, por anúncio, o que a função precisa para estimar
--                        o lucro na promoção: SKU, custo vigente (product_costs),
--                        frete médio pago pelo vendedor por unidade (pedidos de
--                        1 item nos últimos 120 dias), comissão histórica (%) e a
--                        alíquota de impostos da empresa da conta (sem DIFAL).
--                        Só a service_role chama (a edge function confere antes se
--                        a conta pertence ao usuário).
-- ============================================================================

create table if not exists public.promo_adesoes (
  id            bigint generated always as identity primary key,
  user_id       uuid not null,
  seller_id     text not null,
  promotion_id  text not null,
  promotion_type text not null,
  item_id       text not null,
  acao          text not null default 'aderir',   -- aderir | remover
  preco_promo   numeric,
  desconto_pct  numeric,                           -- desconto por conta do vendedor
  meli_pct      numeric,                           -- parte do ML (coparticipação)
  lucro_estimado numeric,
  ok            boolean not null,
  mensagem      text,
  created_at    timestamptz not null default now()
);
create index if not exists promo_adesoes_user_idx on public.promo_adesoes (user_id, created_at desc);
alter table public.promo_adesoes enable row level security;
drop policy if exists promo_adesoes_select on public.promo_adesoes;
create policy promo_adesoes_select on public.promo_adesoes for select to authenticated
  using (user_id = auth.uid() or public.owns_seller(seller_id));

create or replace function public.promo_custos_itens(p_seller text, p_itens jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $$
declare
  v_user uuid;
  v_company uuid;
  v_taxa numeric := 0;
  v_out jsonb;
begin
  select user_id, company_id into v_user, v_company from ml_accounts where ml_user_id = p_seller limit 1;
  select coalesce(das_icms_percent,0)+coalesce(pis_percent,0)+coalesce(cofins_percent,0)
         +coalesce(irpj_percent,0)+coalesce(csll_percent,0)
    into v_taxa from tax_configuration where company_id = v_company limit 1;

  -- p_itens = [{item_id, sku}] — sku lido do anúncio no ML (SELLER_SKU / seller_custom_field), pode vir nulo
  with ids as (select x->>'item_id' as item_id, nullif(x->>'sku','') as sku_ml from jsonb_array_elements(p_itens) x),
  sku_anuncio as (   -- SKU do cadastro do anúncio; se não houver, o das vendas
    select i.item_id,
           coalesce(
             i.sku_ml,
             (select l.sku from meli_listings_cache l where l.seller_id = p_seller and l.item_id = i.item_id
                and nullif(l.sku,'') is not null order by l.variation_id nulls first limit 1),
             (select coalesce(nullif(oi.sku,''), oi.product_key) from meli_order_items_cache oi
               where oi.seller_id = p_seller and oi.item_id = i.item_id
                 and coalesce(nullif(oi.sku,''), oi.product_key) is not null
               order by oi.created_at_meli desc limit 1)
           ) as sku
    from ids i
  ),
  vendas as (        -- pedidos de 1 linha só: frete e comissão por unidade sem rateio
    select oi.item_id,
           avg(b.shipping_cost_seller / nullif(oi.quantity,0)) filter (where b.shipping_cost_seller is not null) as frete_un,
           avg(oi.sale_fee / nullif(oi.unit_price,0)) filter (where oi.sale_fee > 0) as fee_pct,
           count(*) as n
    from meli_order_items_cache oi
    join order_cost_breakdown_cache b on b.seller_id = oi.seller_id and b.order_id = oi.order_id
    where oi.seller_id = p_seller
      and oi.item_id in (select item_id from ids)
      and oi.created_at_meli > now() - interval '120 days'
      and (select count(*) from meli_order_items_cache x where x.seller_id = oi.seller_id and x.order_id = oi.order_id) = 1
    group by oi.item_id
  )
  select coalesce(jsonb_object_agg(s.item_id, jsonb_build_object(
           'sku', s.sku,
           'custo', case when s.sku is not null then custo_vigente(v_user, s.sku, now()) end,
           'frete_un', round(v.frete_un, 2),
           'fee_pct_hist', round(v.fee_pct * 100, 2),
           'vendas_120d', coalesce(v.n, 0)
         )), '{}'::jsonb)
    into v_out
  from sku_anuncio s left join vendas v on v.item_id = s.item_id;

  return jsonb_build_object('taxa_pct', coalesce(v_taxa, 0), 'itens', v_out);
end $$;

revoke all on function public.promo_custos_itens(text, jsonb) from public, anon, authenticated;
grant execute on function public.promo_custos_itens(text, jsonb) to service_role;
