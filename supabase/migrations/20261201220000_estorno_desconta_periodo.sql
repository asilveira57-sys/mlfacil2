-- ============================================================================
-- 01/dez/2026 — Estorno passa a DESCONTAR o período que o pagamento tinha dado.
-- JÁ APLICADO no banco via query_database (este arquivo é o histórico).
--
-- PROBLEMA: rpc_process_mp_payment somava o período (rpc_renew_entitlement) quando
-- o pagamento era aprovado, mas quando o MESMO pagamento virava refunded/charged_back
-- só atualizava o status em tenant_payments. O acesso ficava com o período a mais
-- (caso 615fbcc0: semestral com acesso até 2028 depois de dois estornos).
--
-- CORREÇÃO: guarda o status anterior do pagamento; na transição
-- approved → refunded/charged_back, tira o período da oferta (period_months) do
-- current_period_end da assinatura (tier/addon) do tenant, sem passar do início.
-- Só acontece uma vez por pagamento (a partir daí o status anterior já é refunded).
--
-- Feito com replace() sobre a definição atual (o resto da função continua igual).
-- ============================================================================
DO $mig$
DECLARE
  v_def text;
BEGIN
  SELECT pg_get_functiondef('public.rpc_process_mp_payment'::regproc) INTO v_def;
  IF position('v_prev_status' in v_def) > 0 THEN
    RAISE NOTICE 'rpc_process_mp_payment já corrigida';
    RETURN;
  END IF;

  -- 1) variáveis novas
  v_def := replace(v_def, $o$  v_target_offer_id uuid;
BEGIN$o$, $n$  v_target_offer_id uuid;
  v_prev_status text;      -- status do pagamento antes deste aviso
  v_refund_ent record;     -- assinatura que perde o período no estorno
BEGIN$n$);

  -- 2) lê o status anterior antes de gravar o novo
  v_def := replace(v_def, $o$  IF v_tenant_id IS NULL THEN
    INSERT INTO public.tenant_payments ($o$, $n$  SELECT status INTO v_prev_status
  FROM public.tenant_payments
  WHERE provider = 'mercadopago' AND payment_id = p_payment_id
  LIMIT 1;

  IF v_tenant_id IS NULL THEN
    INSERT INTO public.tenant_payments ($n$);

  -- 3) estorno de um pagamento que estava aprovado: desconta o período
  v_def := replace(v_def, $o$  IF p_status <> 'approved' THEN
    RETURN jsonb_build_object($o$, $n$  IF p_status IN ('refunded', 'charged_back') AND v_prev_status = 'approved' THEN
    SELECT e.id, e.current_period_start, e.current_period_end,
           COALESCE(o.period_months, ao.period_months, 1) AS meses
      INTO v_refund_ent
    FROM public.tenant_entitlements e
    LEFT JOIN public.plan_offers o ON o.id = e.offer_id
    LEFT JOIN public.plan_addon_offers ao ON ao.id = e.offer_id
    WHERE e.tenant_id = v_tenant_id
      AND e.entitlement_type = v_entitlement_type
      AND e.status IN ('active', 'past_due')
      AND ((v_entitlement_type = 'tier' AND (v_target_tier_id IS NULL OR e.tier_id = v_target_tier_id))
        OR (v_entitlement_type = 'addon' AND (v_target_addon_id IS NULL OR e.addon_id = v_target_addon_id)))
      AND (v_target_offer_id IS NULL OR e.offer_id = v_target_offer_id)
    ORDER BY e.current_period_end DESC NULLS LAST
    LIMIT 1;

    IF v_refund_ent.id IS NOT NULL THEN
      UPDATE public.tenant_entitlements
         SET current_period_end = GREATEST(
               COALESCE(current_period_start, now()),
               current_period_end - (v_refund_ent.meses || ' months')::interval),
             updated_at = now()
       WHERE id = v_refund_ent.id;
      INSERT INTO public.audit_logs (tenant_id, action, entity_type, entity_id, metadata)
      VALUES (v_tenant_id, 'entitlement_refund_reversed', 'tenant_entitlements', v_refund_ent.id,
              jsonb_build_object('payment_id', p_payment_id, 'status', p_status, 'meses', v_refund_ent.meses,
                                 'fim_antes', v_refund_ent.current_period_end));
    END IF;
  END IF;

  IF p_status <> 'approved' THEN
    RETURN jsonb_build_object($n$);

  IF position('entitlement_refund_reversed' in v_def) = 0 OR position('SELECT status INTO v_prev_status' in v_def) = 0 THEN
    RAISE EXCEPTION 'Trecho não encontrado em rpc_process_mp_payment — nada alterado';
  END IF;

  EXECUTE v_def;
END
$mig$;
