-- 29/nov/2026 — Custos, etapa 1: conta única do lucro por pedido. JÁ APLICADO no banco via query_database.
-- Antes havia 6 fórmulas diferentes (3 no cost-engine, ml-sync-real-costs, costs-nightly-sync, ajustes manuais) e a
-- principal não descontava o frete pago pelo vendedor nem o parcelamento; pedido sem custo de produto saía "ok".
-- Agora o gatilho recalcula cost_total / profit_total / margin_percent em todo insert/update, não importa quem grave.
create or replace function public.trg_custo_lucro_unico() returns trigger language plpgsql as $$
declare comissao numeric; frete numeric;
begin
  if new.status = 'cancelled' or new.fee_ml_source = 'cancelled' then return new; end if;
  comissao := coalesce(nullif(new.commission_cost, 0), new.fee_ml, 0);
  frete := coalesce(nullif(new.shipping_cost_seller, 0), new.cost_shipping, 0);
  new.cost_total := coalesce(new.cost_items_total,0) + coalesce(new.cost_packaging,0) + comissao
                  + coalesce(new.installments_cost,0) + frete + coalesce(new.tax_value,0) + coalesce(new.cost_other,0);
  -- lucro = venda dos produtos + frete recebido do comprador − todos os custos
  new.profit_total := coalesce(new.revenue_total,0) + coalesce(new.receita_envio,0) - new.cost_total;
  new.margin_percent := case when coalesce(new.revenue_total,0) > 0 then round(new.profit_total / new.revenue_total * 100, 2) else 0 end;
  new.profit_net := new.profit_total;
  new.margin_net := new.margin_percent;
  new.shipping_balance := coalesce(new.receita_envio,0) - frete;
  if coalesce(new.cost_items_total,0) = 0 then   -- sem custo de produto nunca é "ok"
    new.status := 'incompleto';
    if not ('sem_custo_produto' = any(coalesce(new.missing_fields, '{}'))) then
      new.missing_fields := array_append(coalesce(new.missing_fields, '{}'), 'sem_custo_produto');
    end if;
  end if;
  return new;
end $$;
drop trigger if exists custo_lucro_unico on public.order_cost_breakdown_cache;
create trigger custo_lucro_unico before insert or update on public.order_cost_breakdown_cache
  for each row execute function public.trg_custo_lucro_unico();
update public.order_cost_breakdown_cache set id = id;   -- recalcula o histórico (12.565 pedidos em 29/nov)
