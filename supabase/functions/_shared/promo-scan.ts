// ============================================================================
// Busca de oportunidades na Central de Promoções (02/dez/2026)
//
// Lê AO VIVO no ML todas as campanhas abertas de uma conta, todos os candidatos
// (todas as páginas), calcula o preço pela regra "até X% por minha conta" e o
// LUCRO ESPERADO de cada anúncio. Usada pela tela "Aderir em massa"
// (promotions-engine) e pelo robô Ollie (promotion-agent-run).
// ============================================================================
import {
  NOME_TIPO, TIPOS_OFERTA, TIPOS_PRECO, emParalelo, listarItensPromocao, listarPromocoes, mlFetch, proporAdesao,
} from './ml-promotions.ts';

const FRETE_GRATIS_MIN = 79; // abaixo disso o comprador paga o frete (regra do ML no Brasil)
const r2 = (v: number) => Math.round(v * 100) / 100;

/** Uma linha da busca: anúncio × campanha, com proposta e lucro esperado. */
export type LinhaScan = Awaited<ReturnType<typeof escanearConta>>['itens'][number];

// deno-lint-ignore no-explicit-any
export async function escanearConta(admin: any, token: string, sellerId: string, nickname: string, maxPct: number) {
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

  return { ok: true, seller_id: sellerId, nickname, max_pct: maxPct, taxa_pct: taxaPct, promocoes: resumo, itens: unicos };
}

