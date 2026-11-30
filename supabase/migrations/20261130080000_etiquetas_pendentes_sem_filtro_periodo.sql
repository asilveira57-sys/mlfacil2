-- ============================================================================
-- Etiquetas: abas de AÇÃO (Aguardando NF / Para imprimir / Prontas p/ enviar)
-- não dependem mais do filtro de período (data da venda).
--
-- PROBLEMA (cliente UPKIT / OLGA GEORGIA, 30/11/2026):
--   O filtro "7 dias" filtrava pela DATA DA VENDA. Vendas com envio AGENDADO
--   (buffered) são feitas 1 a 3 semanas antes e só liberam etiqueta perto do
--   dia da coleta. Quando ficavam "prontas para imprimir", já estavam fora dos
--   7 dias e SUMIAM da tela, embora estivessem no banco. O painel do ML mostra
--   todas as pendentes, independente da data da venda.
--
-- CORREÇÃO:
--   No modo 'date_range', um envio que ainda está pendente
--   (ready_to_ship / handling / pending) entra SEMPRE na lista, desde que a
--   venda seja dos últimos 45 dias. O período continua valendo para o resto.
--   O limite de 45 dias evita trazer de volta registros antigos (> 60 dias)
--   que ficaram parados no cache como "pendentes" e nunca foram atualizados.
--
-- Feito com replace() sobre a definição atual para não reescrever as
-- ~250 linhas da função (o resto continua idêntico).
-- ============================================================================
DO $mig$
DECLARE
  v_def   text;
  v_old   text := $o$(p_date_from IS NULL OR o.created_at_meli >= p_date_from)
            AND (p_date_to   IS NULL OR o.created_at_meli <= p_date_to)$o$;
  v_new   text := $n$(
              (
                (p_date_from IS NULL OR o.created_at_meli >= p_date_from)
                AND (p_date_to   IS NULL OR o.created_at_meli <= p_date_to)
              )
              -- Pendentes de ação aparecem sempre (venda dos últimos 45 dias),
              -- mesmo fora do período escolhido: agendadas vendidas há semanas.
              OR (
                s.shipment_status IN ('ready_to_ship','handling','pending')
                AND o.created_at_meli >= now() - interval '45 days'
              )
            )$n$;
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO v_def
  FROM pg_proc p
  WHERE p.proname = 'get_shipping_orders' AND p.pronamespace = 'public'::regnamespace;

  IF position('interval ''45 days''' in v_def) > 0 THEN
    RAISE NOTICE 'get_shipping_orders já corrigida, nada a fazer';
    RETURN;
  END IF;

  IF position(v_old in v_def) = 0 THEN
    RAISE EXCEPTION 'Trecho do filtro de data não encontrado em get_shipping_orders';
  END IF;

  EXECUTE replace(v_def, v_old, v_new);
END
$mig$;
