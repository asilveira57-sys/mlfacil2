// Magalu — catálogo (29/nov/2026).
// Ações (usuário logado, só nas lojas dele):
//   sync_skus {account_id}  lista os SKUs (GET /seller/v1/portfolios/skus, 100 por página) e busca preço e estoque
//                           de cada um (GET /portfolios/prices/{sku} e /portfolios/stocks/{sku}, 10 em paralelo).
//                           Grava em magalu_skus. Valores da API em centavos (normalizer) viram reais.
//   set_active {account_id, skus[], active}  desativa (ou reativa) anúncios: PATCH /seller/v1/portfolios/skus/{sku}
//                           com {active}. A Open API NÃO tem DELETE de SKU (a doc lista só criar, consultar, PUT e PATCH),
//                           então "excluir" no MKTP Fácil = desativar na Magalu. Até 100 por chamada, 5 em paralelo.
// Paths confirmados na loja real em 29/nov: /portfolios/prices e /portfolios/stocks SEM o sku respondem 404.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { chamarMagalu, magaluConfigurada, tokenValido } from '../_shared/magalu.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const LIMITE_SKUS = 3000;

/** Roda tarefas com no máximo `n` ao mesmo tempo (para não estourar a API nem o tempo da função). */
async function emLotes<T, R>(itens: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(itens.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, itens.length) }, async () => {
    while (i < itens.length) { const k = i++; out[k] = await fn(itens[k]); }
  }));
  return out;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method === 'GET' && new URL(req.url).searchParams.has('version')) return json({ fn: 'magalu-catalog', version: 'magalu-catalog-v2' });
  try {
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const token = (req.headers.get('Authorization') || '').replace('Bearer ', '');
    const { data: { user } } = await supabase.auth.getUser(token);
    if (!user) return json({ error: 'Não autenticado' }, 401);
    if (!magaluConfigurada()) return json({ error: 'magalu_nao_configurada' });

    const body = await req.json().catch(() => ({}));
    const { action, account_id } = body as { action: string; account_id: string };
    const { data: conta } = await supabase.from('magalu_accounts').select('*').eq('id', account_id).eq('user_id', user.id).single();
    if (!conta) return json({ error: 'Loja Magalu não encontrada' }, 404);
    const tk = await tokenValido(supabase, conta);
    if (!tk) return json({ error: 'token_expirado', details: 'A autorização da loja venceu. Conecte a loja de novo.' });

    if (action === 'set_active') {
      const lista: string[] = (body.skus || []).slice(0, 100);
      const ativo = body.active === true;
      if (!lista.length) return json({ error: 'Selecione ao menos um anúncio' }, 400);
      const resultados = await emLotes(lista, 5, async (sku) => {
        const cod = encodeURIComponent(sku);
        const r = await chamarMagalu('PATCH', `/seller/v1/portfolios/skus/${cod}`, tk, { body: { active: ativo } });
        if (!r.ok) {
          const det = Array.isArray(r.data?.details) ? r.data.details.map((x: any) => `${x.field}: ${x.message}`).join('; ') : '';
          return { sku, ok: false, erro: `${r.erro}${det ? ` (${det})` : ''}` };
        }
        // Relê o SKU para gravar o estado real que a Magalu devolveu
        const g = await chamarMagalu('GET', `/seller/v1/portfolios/skus/${cod}`, tk);
        await supabase.from('magalu_skus').update({
          active: g.ok ? (g.data?.active ?? ativo) : ativo, status: g.ok ? (g.data?.status ?? null) : undefined,
          synced_at: new Date().toISOString(),
        }).eq('magalu_account_id', conta.id).eq('sku', sku);
        return { sku, ok: true, active: g.ok ? g.data?.active : ativo };
      });
      const falhas = resultados.filter((x) => !x.ok);
      if (falhas.length) console.error('[magalu-catalog] set_active falhas', JSON.stringify(falhas.slice(0, 5)));
      return json({ success: falhas.length === 0, ok: resultados.length - falhas.length, falhas });
    }
    if (action !== 'sync_skus') return json({ error: `Ação desconhecida: ${action}` }, 400);

    // 1) SKUs, 100 por página
    const skus: any[] = [];
    for (let offset = 0; offset < LIMITE_SKUS; offset += 100) {
      const r = await chamarMagalu('GET', '/seller/v1/portfolios/skus', tk, { query: { _limit: 100, _offset: offset } });
      if (!r.ok) return json({ error: 'falha_skus', details: r.erro });
      const res: any[] = r.data?.results || [];
      skus.push(...res);
      if (res.length < 100) break;
    }

    // 2) preço e estoque de cada SKU
    const extras = await emLotes(skus, 10, async (s) => {
      const cod = encodeURIComponent(s.sku);
      const [p, e] = await Promise.all([
        chamarMagalu('GET', `/seller/v1/portfolios/prices/${cod}`, tk),
        chamarMagalu('GET', `/seller/v1/portfolios/stocks/${cod}`, tk),
      ]);
      const pr = p.ok ? p.data?.results?.[0] : null;
      const norm = pr?.normalizer || 100;
      const est = e.ok ? (e.data?.results || []).filter((x: any) => !x.type || x.type === 'AVAILABLE')
        .reduce((t: number, x: any) => t + (Number(x.quantity) || 0), 0) : null;
      return { preco: pr?.price != null ? pr.price / norm : null, preco_de: pr?.list_price != null ? pr.list_price / norm : null, estoque: est };
    });

    const agora = new Date().toISOString();
    const linhas = skus.map((s, k) => ({
      user_id: user.id, magalu_account_id: conta.id, sku: s.sku, group_id: s.group?.id ?? null,
      title: s.title ?? null, status: s.status ?? null, active: s.active ?? null, brand: s.brand ?? null,
      ean: (s.identifiers || []).find((x: any) => x.type === 'ean' && x.value)?.value ?? null,
      imagem: s.images?.[0]?.reference ?? null, url: s.url_marketplace?.[0]?.url ?? null,
      ...extras[k],
      updated_at_magalu: s.updated_at ? `${s.updated_at}Z`.replace('ZZ', 'Z') : null,
      synced_at: agora,
    }));
    for (let i = 0; i < linhas.length; i += 300) {
      const { error } = await supabase.from('magalu_skus').upsert(linhas.slice(i, i + 300), { onConflict: 'magalu_account_id,sku' });
      if (error) return json({ error: 'falha_ao_salvar', details: error.message });
    }
    // SKU que sumiu da Magalu sai do cache
    await supabase.from('magalu_skus').delete().eq('magalu_account_id', conta.id).lt('synced_at', agora);
    return json({ success: true, total: linhas.length, truncado: skus.length >= LIMITE_SKUS });
  } catch (e) {
    console.error('[magalu-catalog]', e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
