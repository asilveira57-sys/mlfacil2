// ============================================================================
// promotions-engine — "Aderir em massa" da Central de Promoções (01/dez/2026)
//
// Ações (POST, com o login do usuário):
//   contas   → contas ML que o usuário pode usar (dono ou colaborador)
//   scan     → {seller_id, max_pct} lê AO VIVO no ML todas as promoções abertas da
//              conta, todos os candidatos (todas as páginas), calcula o preço pela
//              regra "até X% por minha conta" e o LUCRO ESPERADO de cada anúncio:
//              receita − comissão (listing_prices no preço da promoção) − frete
//              médio do vendedor − custo do produto (SKU) − impostos da empresa.
//   aderir   → {seller_id, itens[]} até 25 por chamada; corpo certo por tipo;
//              grava cada tentativa em promo_adesoes.
//   remover  → {seller_id, itens[]} tira itens de uma promoção.
// GET ?version → confere a versão publicada.
// ============================================================================
import { createClient } from 'npm:@supabase/supabase-js@2';
import { ensureFreshToken } from '../_shared/ml-token.ts';
import {
  NOME_TIPO, TIPOS_OFERTA, TIPOS_PRECO, aderirItem, emParalelo, listarItensPromocao, listarPromocoes,
  mlFetch, proporAdesao, removerItem, type PedidoAdesao,
} from '../_shared/ml-promotions.ts';

const VERSAO = 'promo-engine-v2';
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json',
};
const responder = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: cors });
const FRETE_GRATIS_MIN = 79; // abaixo disso o comprador paga o frete (regra do ML no Brasil)
const r2 = (v: number) => Math.round(v * 100) / 100;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method === 'GET' && new URL(req.url).searchParams.has('version')) {
    return responder({ fn: 'promotions-engine', version: VERSAO });
  }

  try {
    const auth = req.headers.get('Authorization') ?? '';
    if (!auth.startsWith('Bearer ')) return responder({ ok: false, error: 'Não autenticado' }, 401);
    const url = Deno.env.get('SUPABASE_URL')!;
    const doUsuario = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: auth } } });
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { data: claims, error: claimsErr } = await doUsuario.auth.getClaims(auth.slice(7));
    if (claimsErr || !claims?.claims?.sub) return responder({ ok: false, error: 'Não autenticado' }, 401);
    const userId = claims.claims.sub as string;

    const body = await req.json().catch(() => ({}));
    const acao = String(body.action ?? '');

    // Contas que o usuário enxerga (inclui colaborador) — mesma regra do resto do sistema.
    const { data: contas, error: contasErr } = await doUsuario.rpc('get_accessible_ml_accounts');
    if (contasErr) return responder({ ok: false, error: contasErr.message }, 500);
    // deno-lint-ignore no-explicit-any
    const acessiveis = ((contas ?? []) as any[]).filter((c) => c.is_active !== false);

    if (acao === 'contas') {
      return responder({ ok: true, contas: acessiveis.map((c) => ({ seller_id: c.ml_user_id, nickname: c.nickname })) });
    }

    const sellerId = String(body.seller_id ?? '');
    const conta = acessiveis.find((c) => String(c.ml_user_id) === sellerId);
    // Antes qualquer usuário logado podia aderir/remover em conta de outro (só mandava o seller_id).
    if (!conta) return responder({ ok: false, error: 'Conta não encontrada ou sem permissão' }, 403);

    const { data: mlAcc } = await admin.from('ml_accounts')
      .select('id, ml_user_id, access_token, refresh_token, token_expires_at')
      .eq('ml_user_id', sellerId).eq('is_active', true).maybeSingle();
    if (!mlAcc) return responder({ ok: false, error: 'Conta ML inativa' }, 400);
    // deno-lint-ignore no-explicit-any
    const token = await ensureFreshToken(admin, mlAcc as any, '[promotions-engine]');
    if (!token) return responder({ ok: false, error: 'Token do ML expirado. Reconecte a conta.' }, 401);

    if (acao === 'scan') return responder(await scan(admin, token, sellerId, conta.nickname, Number(body.max_pct ?? 10)));
    if (acao === 'aderir' || acao === 'remover') {
      return responder(await executar(admin, token, userId, sellerId, acao, body.itens ?? []));
    }
    return responder({ ok: false, error: 'Ação inválida' }, 400);
  } catch (e) {
    console.error('[promotions-engine]', e);
    return responder({ ok: false, error: String((e as Error)?.message ?? e) }, 500);
  }
});

// deno-lint-ignore no-explicit-any
async function scan(admin: any, token: string, sellerId: string, nickname: string, maxPct: number) {
  if (!(maxPct >= 0 && maxPct <= 90)) maxPct = 10;
  const promocoes = await listarPromocoes(token, sellerId);

  // 1) candidatos de todas as promoções (todas as páginas)
  // deno-lint-ignore no-explicit-any
  const brutos: { promo: typeof promocoes[number]; item: any }[] = [];
  const resumo: Record<string, unknown>[] = [];
  await emParalelo(promocoes, 3, async (promo) => {
    try {
      const itens = await listarItensPromocao(token, sellerId, promo, 'candidate');
      itens.forEach((item) => brutos.push({ promo, item }));
      resumo.push({ id: promo.id, tipo: promo.type, nome: promo.name, candidatos: itens.length, fim: promo.finish_date });
    } catch (e) {
      resumo.push({ id: promo.id, tipo: promo.type, nome: promo.name, erro: String((e as Error).message) });
    }
  });

  // 2) dados do anúncio (multiget com o token do vendedor, 20 por vez)
  const ids = [...new Set(brutos.map((b) => String(b.item.id ?? b.item.item_id)))];
  // deno-lint-ignore no-explicit-any
  const anuncios = new Map<string, any>();
  const lotes: string[][] = [];
  for (let i = 0; i < ids.length; i += 20) lotes.push(ids.slice(i, i + 20));
  await emParalelo(lotes, 4, async (lote) => {
    const attrs = 'id,title,thumbnail,permalink,price,category_id,listing_type_id,available_quantity,status,seller_custom_field,attributes,shipping';
    const res = await mlFetch(`https://api.mercadolibre.com/items?ids=${lote.join(',')}&attributes=${attrs}`,
      { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) { await res.body?.cancel(); return; }
    // deno-lint-ignore no-explicit-any
    for (const r of (await res.json()) as any[]) if (r?.code === 200 && r.body) anuncios.set(r.body.id, r.body);
  });
  // deno-lint-ignore no-explicit-any
  const skuDe = (a: any): string | null =>
    // deno-lint-ignore no-explicit-any
    a?.seller_custom_field || a?.attributes?.find((x: any) => x.id === 'SELLER_SKU')?.value_name || null;

  // 3) custo, frete médio, comissão histórica e impostos (banco)
  const { data: custos } = await admin.rpc('promo_custos_itens', {
    p_seller: sellerId, p_itens: ids.map((id) => ({ item_id: id, sku: skuDe(anuncios.get(id)) })),
  });
  const taxaPct = Number(custos?.taxa_pct ?? 0);
  // deno-lint-ignore no-explicit-any
  const custoDe = (id: string): any => custos?.itens?.[id] ?? {};

  // 4) proposta por item
  const linhas = brutos.map(({ promo, item }) => {
    const id = String(item.id ?? item.item_id);
    const a = anuncios.get(id);
    let p = proporAdesao(item, promo.type, maxPct, a?.available_quantity ?? null);
    if (p.elegivel && a && a.status !== 'active') p = { ...p, elegivel: false, motivo: `Anúncio ${a.status}` };
    return { promo, item, id, a, p };
  });

  // 5) comissão no preço da promoção (listing_prices), cache por categoria+tipo+preço
  const chave = (l: typeof linhas[number]) => `${l.a?.category_id}|${l.a?.listing_type_id}|${l.p.preco_promo}`;
  const comissoes = new Map<string, number | null>();
  const pend = [...new Set(linhas.filter((l) => l.p.preco_promo && l.a?.category_id).map(chave))];
  await emParalelo(pend, 6, async (k) => {
    const [cat, tipo, preco] = k.split('|');
    try {
      const qs = new URLSearchParams({ price: preco, category_id: cat });
      if (tipo && tipo !== 'undefined') qs.set('listing_type_id', tipo);
      const res = await mlFetch(`https://api.mercadolibre.com/sites/MLB/listing_prices?${qs}`, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) { await res.body?.cancel(); comissoes.set(k, null); return; }
      const j = await res.json();
      const o = Array.isArray(j) ? j.find((x) => x.listing_type_id === tipo) ?? j[0] : j;
      comissoes.set(k, o?.sale_fee_amount != null ? Number(o.sale_fee_amount) : null);
    } catch { comissoes.set(k, null); }
  });

  // 6) lucro esperado
  const itens = linhas.map(({ promo, item, id, a, p }) => {
    const c = custoDe(id);
    const faltando: string[] = [];
    let comissao: number | null = null, frete: number | null = null, imposto: number | null = null;
    let lucro: number | null = null, margem: number | null = null;
    if (p.preco_promo) {
      comissao = comissoes.get(chave({ promo, item, id, a, p })) ?? null;
      if (comissao == null && c.fee_pct_hist != null) comissao = r2(p.preco_promo * c.fee_pct_hist / 100);
      if (comissao == null) faltando.push('comissão');
      // frete grátis (vendedor paga) a partir de R$ 79; abaixo disso, o comprador paga
      if (p.preco_promo < FRETE_GRATIS_MIN) frete = 0;
      else if (c.frete_un != null) frete = Number(c.frete_un);
      else faltando.push('frete');
      if (c.custo == null) faltando.push('custo');
      imposto = r2(p.preco_promo * taxaPct / 100);
      lucro = r2((p.receita ?? p.preco_promo) - (comissao ?? 0) - (frete ?? 0) - Number(c.custo ?? 0) - imposto);
      margem = Math.round((lucro / p.preco_promo) * 1000) / 10;
    }
    return {
      seller_id: sellerId, nickname,
      promotion_id: promo.id, promotion_type: promo.type, tipo_nome: NOME_TIPO[promo.type] ?? promo.type,
      promotion_name: promo.name, fim: item.end_date ?? promo.finish_date,
      item_id: id, titulo: a?.title ?? null, thumbnail: a?.thumbnail ?? null, permalink: a?.permalink ?? null,
      sku: c.sku ?? skuDe(a), estoque: a?.available_quantity ?? null,
      preco_atual: a?.price ?? item.price ?? null, preco_original: item.original_price ?? null,
      preco_promo: p.preco_promo, desconto_pct: p.desconto_pct, meli_pct: p.meli_pct, receita: p.receita,
      offer_id: p.offer_id, stock: p.stock, elegivel: p.elegivel, motivo: p.motivo,
      custo: c.custo ?? null, comissao, frete, imposto, lucro, margem_pct: margem,
      dados_faltando: faltando, vendas_120d: c.vendas_120d ?? 0,
      tipo_preco: TIPOS_PRECO.has(promo.type), tipo_oferta: TIPOS_OFERTA.has(promo.type),
    };
  });

  // O ML às vezes devolve várias ofertas do MESMO anúncio na mesma campanha (ex.: SMART com
  // divisões diferentes entre vendedor e ML). Fica uma por anúncio: a elegível com a menor
  // parte do vendedor (e, no empate, a de maior lucro).
  const melhor = new Map<string, typeof itens[number]>();
  for (const it of itens) {
    const k = `${it.promotion_id}|${it.item_id}`;
    const atual = melhor.get(k);
    const pior = !atual
      || (it.elegivel && !atual.elegivel)
      || (it.elegivel === atual.elegivel && (it.desconto_pct ?? 999) < (atual.desconto_pct ?? 999))
      || (it.elegivel === atual.elegivel && it.desconto_pct === atual.desconto_pct && (it.lucro ?? -1e9) > (atual.lucro ?? -1e9));
    if (pior) melhor.set(k, it);
  }
  const unicos = [...melhor.values()];

  return { ok: true, version: VERSAO, seller_id: sellerId, nickname, max_pct: maxPct, taxa_pct: taxaPct, promocoes: resumo, itens: unicos };
}

async function executar(
  // deno-lint-ignore no-explicit-any
  admin: any, token: string, userId: string, sellerId: string, acao: 'aderir' | 'remover', itensIn: any[],
) {
  const itens = (Array.isArray(itensIn) ? itensIn : []).slice(0, 25);
  const resultados = await emParalelo(itens, 3, async (it) => {
    const pedido: PedidoAdesao = {
      item_id: String(it.item_id), promotion_id: String(it.promotion_id), promotion_type: String(it.promotion_type),
      preco_promo: it.preco_promo != null ? Number(it.preco_promo) : null,
      offer_id: it.offer_id ?? null, stock: it.stock != null ? Number(it.stock) : null,
    };
    const r = acao === 'aderir' ? await aderirItem(token, pedido) : await removerItem(token, pedido);
    return { ...pedido, ok: r.ok, mensagem: r.mensagem, desconto_pct: it.desconto_pct ?? null, meli_pct: it.meli_pct ?? null, lucro: it.lucro ?? null };
  });

  // histórico (best-effort)
  const { error } = await admin.from('promo_adesoes').insert(resultados.map((r) => ({
    user_id: userId, seller_id: sellerId, promotion_id: r.promotion_id, promotion_type: r.promotion_type,
    item_id: r.item_id, acao, preco_promo: r.preco_promo, desconto_pct: r.desconto_pct, meli_pct: r.meli_pct,
    lucro_estimado: r.lucro, ok: r.ok, mensagem: r.mensagem,
  })));
  if (error) console.warn('[promotions-engine] histórico:', error.message);

  // mantém a tela antiga coerente (snapshot do item)
  for (const r of resultados.filter((x) => x.ok)) {
    await admin.from('promotion_items_snapshots')
      .update({ item_status: acao === 'aderir' ? 'started' : 'candidate', updated_at: new Date().toISOString() })
      .eq('account_id', sellerId).eq('promotion_id', r.promotion_id).eq('item_id', r.item_id);
  }

  return {
    ok: true,
    sucesso: resultados.filter((r) => r.ok).length,
    falhas: resultados.filter((r) => !r.ok).length,
    resultados: resultados.map((r) => ({ item_id: r.item_id, promotion_id: r.promotion_id, ok: r.ok, mensagem: r.mensagem })),
  };
}
