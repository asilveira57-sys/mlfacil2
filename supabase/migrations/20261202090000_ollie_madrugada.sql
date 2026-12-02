-- ============================================================================
-- 02/dez/2026 — Robô Ollie roda de madrugada e adere sozinho (quando autorizado).
-- JÁ APLICADO no banco via query_database (este arquivo é o histórico).
--
-- promotion_agent_config.adesao_automatica  chave por conta: true = o Ollie adere
--     sozinho na execução noturna; false = de madrugada ele só registra sugestões.
--     Começa false para todos (nenhum cliente passa a ter adesão automática sem
--     ligar a chave na tela).
-- promo_robo_disparar()  chama promotion-agent-run (triggered_by = 'cron') para cada
--     conta com is_enabled e adesao_automatica. Autentica com x-cron-key tirada do
--     vault (billing_cron_key) — a chave não fica escrita no comando do cron.
--     A chave pública (anon) vai no apikey só para passar pelo gateway.
-- cron "ollie-madrugada": todo dia 03:17 (horário de Brasília) = 06:17 UTC.
-- ============================================================================
alter table public.promotion_agent_config
  add column if not exists adesao_automatica boolean not null default false;

DO $mig$
DECLARE v_anon text;
BEGIN
  -- reaproveita a chave pública (anon) já usada por outro cron do projeto
  SELECT k INTO v_anon FROM (
    SELECT substring(command from 'apikey[''"]?\s*[:,]\s*[''"]?(eyJ[A-Za-z0-9._-]+)') AS k
    FROM cron.job WHERE command ILIKE '%apikey%eyJ%' ORDER BY jobid DESC) x
  WHERE k IS NOT NULL LIMIT 1;
  IF v_anon IS NULL THEN RAISE EXCEPTION 'chave anon não encontrada'; END IF;

  EXECUTE format($f$
    create or replace function public.promo_robo_disparar()
    returns jsonb language plpgsql security definer set search_path to 'public', 'net' as $b$
    declare r record; n int := 0; v_key text;
    begin
      select decrypted_secret into v_key from vault.decrypted_secrets where name = 'billing_cron_key' limit 1;
      if v_key is null then return jsonb_build_object('erro', 'billing_cron_key ausente'); end if;
      for r in select c.workspace_id, c.seller_id from promotion_agent_config c
               join ml_accounts a on a.ml_user_id = c.seller_id and a.is_active
               where c.is_enabled and c.adesao_automatica loop
        perform net.http_post(
          url := 'https://rfckrbqwdsejicjlxqdv.supabase.co/functions/v1/promotion-agent-run',
          headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', %L,
                                        'Authorization', 'Bearer ' || %L, 'x-cron-key', v_key),
          body := jsonb_build_object('seller_id', r.seller_id, 'workspace_id', r.workspace_id, 'triggered_by', 'cron',
                                     'run_id', 'cron-' || to_char(now(), 'YYYYMMDD') || '-' || r.seller_id),
          timeout_milliseconds := 300000);
        n := n + 1;
      end loop;
      return jsonb_build_object('disparados', n);
    end $b$;
  $f$, v_anon, v_anon);
END
$mig$;

revoke all on function public.promo_robo_disparar() from public, anon, authenticated;

select cron.unschedule('ollie-madrugada') where exists (select 1 from cron.job where jobname = 'ollie-madrugada');
select cron.schedule('ollie-madrugada', '17 6 * * *', $$select public.promo_robo_disparar()$$);
