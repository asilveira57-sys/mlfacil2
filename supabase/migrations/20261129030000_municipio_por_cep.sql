-- 29/nov/2026 — Curva ABC: cidade oficial (IBGE) a partir do CEP. JÁ APLICADO no banco via query_database;
-- este arquivo guarda o histórico. Ver claude/curva-abc-diagnostico-29nov.md.
-- O ML às vezes manda um distrito como cidade (Aracê → Domingos Martins). Agora:
--  1) ibge_municipios: 5.571 municípios (API do IBGE, carregada uma vez);
--  2) se shipping_city + UF bate com um município do IBGE, grava a grafia oficial em meli_shipments_cache.municipio;
--  3) senão, o CEP entra na fila cep_municipio e o cron 'municipio-por-cep' (a cada 2 min, 60 CEPs por vez) consulta
--     a BrasilAPI (/api/cep/v1/{cep}, devolve o código IBGE do município) e preenche os envios;
--  4) o gatilho shipment_municipio faz 2–3 em todo envio novo ou alterado (e corrige UF "BR-SP" → "SP").
-- Sem edge function e sem crédito do Lovable: tudo em SQL + pg_net + pg_cron.

create or replace function public.chave_cidade(t text) returns text language sql immutable as $$
  select nullif(regexp_replace(lower(translate(trim(coalesce(t,'')),
    'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑáàâãäéèêëíìîïóòôõöúùûüçñ''’`´-', 'AAAAAEEEEIIIIOOOOOUUUUCNaaaaaeeeeiiiiooooouuuucn      ')), '\s+', ' ', 'g'), '')
$$;

create table if not exists public.ibge_municipios (
  ibge_id integer primary key, nome text not null, uf text not null, chave text not null
);
create index if not exists ibge_municipios_chave_idx on public.ibge_municipios (uf, chave);
alter table public.ibge_municipios enable row level security;
drop policy if exists ibge_municipios_leitura on public.ibge_municipios;
create policy ibge_municipios_leitura on public.ibge_municipios for select to authenticated using (true);
-- carga: net.http_get('https://servicodados.ibge.gov.br/api/v1/localidades/municipios?view=nivelado') e
-- insert ... select (m->>'municipio-id')::int, m->>'municipio-nome', m->>'UF-sigla', chave_cidade(m->>'municipio-nome')

create table if not exists public.cep_municipio (
  cep text primary key, municipio text, uf text, ibge_id integer,
  status text not null default 'pendente',   -- pendente | consultando | ok | nao_encontrado
  request_id bigint, tentativas int not null default 0, updated_at timestamptz not null default now()
);
create index if not exists cep_municipio_status_idx on public.cep_municipio (status) where status in ('pendente','consultando');
alter table public.cep_municipio enable row level security;

alter table public.meli_shipments_cache add column if not exists municipio text;
alter table public.meli_shipments_cache add column if not exists municipio_ibge integer;

-- funções public.municipio_processar(lote int) e public.trg_shipment_municipio(): ver definição no banco
-- (select pg_get_functiondef('public.municipio_processar(int)'::regprocedure)).
-- gatilho: create trigger shipment_municipio before insert or update on meli_shipments_cache
--          for each row execute function public.trg_shipment_municipio();
-- cron:    select cron.schedule('municipio-por-cep', '*/2 * * * *', $$select public.municipio_processar(60)$$);
