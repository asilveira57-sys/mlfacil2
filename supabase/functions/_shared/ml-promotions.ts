// ============================================================================
// Central de Promoções do Mercado Livre — regras compartilhadas (01/dez/2026)
//
// Usado por promotions-engine (tela "Aderir em massa"), promotions-action
// (botões da tela antiga), promotion-agent-run (agente) e promotions-sync.
//
// Por que existe: cada função montava a chamada ao ML do seu jeito e quase
// todas as adesões falhavam (histórico do agente: +1.100 falhas):
//   - DEAL/LIGHTNING iam com deal_price = preço cheio (0% de desconto)
//     → "The discounted price is not credible";
//   - LIGHTNING ia sem `stock` → "Stock must be greater than …";
//   - UNHEALTHY_STOCK/PRE_NEGOTIATED iam sem offer_id → "Offer id is required";
//   - a lista de itens só lia a 1ª página (50); o ML pagina com `searchAfter`;
//   - remover mandava os parâmetros no corpo do DELETE (o ML lê da URL).
// ============================================================================

const ML = 'https://api.mercadolibre.com';

/** Campanhas em que o VENDEDOR define o preço (desconto 100% dele). */
export const TIPOS_PRECO = new Set(['DEAL', 'SELLER_CAMPAIGN', 'DOD', 'LIGHTNING']);
/** Campanhas em que o ML define o preço e informa a parte de cada um (oferta pronta, entra com offer_id). */
export const TIPOS_OFERTA = new Set([
  'SMART', 'PRICE_MATCHING', 'PRICE_MATCHING_MELI_ALL', 'UNHEALTHY_STOCK', 'PRE_NEGOTIATED', 'MARKETPLACE_CAMPAIGN',
]);
/** Nomes amigáveis para a tela. */
export const NOME_TIPO: Record<string, string> = {
  DEAL: 'Campanha tradicional',
  SELLER_CAMPAIGN: 'Campanha do vendedor',
  DOD: 'Oferta do dia',
  LIGHTNING: 'Oferta relâmpago',
  SMART: 'Coparticipação automática',
  PRICE_MATCHING: 'Preço competitivo',
  PRICE_MATCHING_MELI_ALL: 'Preço competitivo',
  UNHEALTHY_STOCK: 'Liquidação Full',
  PRE_NEGOTIATED: 'Desconto pré-acordado',
  MARKETPLACE_CAMPAIGN: 'Campanha coparticipada',
  VOLUME: 'Desconto por volume',
};

export interface Promocao {
  id: string;
  type: string;
  name: string | null;
  status: string;
  start_date: string | null;
  finish_date: string | null;
}

// deno-lint-ignore no-explicit-any
export type ItemPromoML = Record<string, any>;

const dormir = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** fetch com 3 novas tentativas em 429/5xx (2s, 4s, 8s). */
export async function mlFetch(url: string, init: RequestInit, tentativas = 3): Promise<Response> {
  let espera = 2000;
  for (let i = 0; ; i++) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    if ((res.status === 429 || res.status >= 500) && i < tentativas) {
      await res.body?.cancel();
      await dormir(espera);
      espera *= 2;
      continue;
    }
    return res;
  }
}

const cab = (token: string) => ({ Authorization: `Bearer ${token}`, Accept: 'application/json' });

/** Promoções do vendedor que ainda aceitam adesão (pending/started). */
export async function listarPromocoes(token: string, sellerId: string): Promise<Promocao[]> {
  const res = await mlFetch(`${ML}/seller-promotions/users/${sellerId}?app_version=v2`, { headers: cab(token) });
  if (!res.ok) throw new Error(`ML promoções HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  // deno-lint-ignore no-explicit-any
  const lista: any[] = Array.isArray(j) ? j : (j.results ?? []);
  return lista
    .filter((p) => p?.id)
    .map((p) => ({
      id: String(p.id),
      type: String(p.type ?? 'DEAL'),
      name: p.name ?? null,
      status: String(p.status ?? ''),
      start_date: p.start_date ?? null,
      finish_date: p.finish_date ?? null,
    }))
    .filter((p) => p.status !== 'finished');
}

/**
 * TODOS os itens de uma promoção com o status pedido (paginando com searchAfter).
 * Antes só vinha a 1ª página (50): na 12.12 da ADECONEX eram 220 candidatos.
 */
export async function listarItensPromocao(
  token: string,
  sellerId: string,
  promo: Pick<Promocao, 'id' | 'type'>,
  status: 'candidate' | 'started' | 'pending' | null = 'candidate',
  maxPaginas = 40,
): Promise<ItemPromoML[]> {
  const itens: ItemPromoML[] = [];
  let searchAfter: string | null = null;
  for (let pag = 0; pag < maxPaginas; pag++) {
    const qs = new URLSearchParams({ promotion_type: promo.type, app_version: 'v2', limit: '50', seller_id: sellerId });
    if (status) qs.set('status', status);
    if (searchAfter) qs.set('search_after', searchAfter);
    const res = await mlFetch(`${ML}/seller-promotions/promotions/${promo.id}/items?${qs}`, { headers: cab(token) });
    if (!res.ok) {
      if (pag === 0) throw new Error(`ML itens ${promo.id} HTTP ${res.status}`);
      break; // páginas seguintes: fica com o que já veio
    }
    const j = await res.json();
    const lote = Array.isArray(j?.results) ? j.results : [];
    itens.push(...lote);
    searchAfter = j?.paging?.searchAfter ?? j?.paging?.search_after ?? null;
    if (!searchAfter || lote.length === 0) break;
  }
  return itens;
}

const piso2 = (v: number) => Math.floor(v * 100 + 1e-6) / 100;
const pct = (v: number) => Math.round(v * 10) / 10;

export interface Proposta {
  elegivel: boolean;
  motivo: string | null;
  preco_promo: number | null;   // preço que o comprador paga
  desconto_pct: number | null;  // parte do vendedor (% sobre o preço original)
  meli_pct: number;             // parte do ML (coparticipação)
  receita: number | null;       // o que o vendedor recebe antes das tarifas (preço + reembolso do ML)
  offer_id: string | null;
  stock: number | null;         // só LIGHTNING
}

/**
 * Regra única "até X% por minha conta".
 *  - Campanhas de preço (DEAL, LIGHTNING…): aplica exatamente X% sobre o preço original,
 *    desde que o ML aceite (max_discounted_price = maior preço aceito = desconto mínimo).
 *  - Ofertas coparticipadas (SMART…): o preço é do ML; entra se a parte do vendedor ≤ X%.
 *    A parte do ML vem por cima e é reembolsada ao vendedor.
 */
export function proporAdesao(
  item: ItemPromoML,
  tipo: string,
  maxPct: number,
  disponivel: number | null,
): Proposta {
  const orig = Number(item.original_price) || 0;
  const nao = (motivo: string): Proposta => ({
    elegivel: false, motivo, preco_promo: null, desconto_pct: null, meli_pct: Number(item.meli_percentage) || 0,
    receita: null, offer_id: item.offer_id ?? item.ref_id ?? null, stock: null,
  });
  if (orig <= 0) return nao('Sem preço original no ML');

  if (TIPOS_PRECO.has(tipo)) {
    const maiorAceito = Number(item.max_discounted_price) || null; // desconto mínimo exigido
    const menorAceito = Number(item.min_discounted_price) || null; // desconto máximo permitido
    let alvo = piso2(orig * (1 - maxPct / 100));
    if (maiorAceito && alvo > maiorAceito + 0.001) {
      return nao(`ML exige no mínimo ${pct((1 - maiorAceito / orig) * 100)}% (seu limite é ${maxPct}%)`);
    }
    if (menorAceito && alvo < menorAceito) alvo = menorAceito;
    let stock: number | null = null;
    if (tipo === 'LIGHTNING') {
      const min = Number(item.stock?.min) || 1;
      const max = Number(item.stock?.max) || min;
      const disp = disponivel ?? 0;
      stock = Math.min(disp, max);
      if (stock < min) return nao(`Relâmpago pede ${min} un. reservadas; disponível ${disp}`);
    }
    return {
      elegivel: true, motivo: null, preco_promo: alvo, desconto_pct: pct((1 - alvo / orig) * 100), meli_pct: 0,
      receita: alvo, offer_id: item.offer_id ?? item.ref_id ?? null, stock,
    };
  }

  if (TIPOS_OFERTA.has(tipo)) {
    const preco = Number(item.price) || Number(item.suggestion_final_price) || 0;
    if (preco <= 0) return nao('ML não informou o preço da oferta');
    const meli = Number(item.meli_percentage) || 0;
    const vendedor = item.seller_percentage != null
      ? Number(item.seller_percentage)
      : Math.max(0, (1 - preco / orig) * 100 - meli);
    if (vendedor > maxPct + 0.001) {
      return nao(`Sua parte seria ${pct(vendedor)}% (limite ${maxPct}%)${meli ? ` + ML ${pct(meli)}%` : ''}`);
    }
    const offerId = item.offer_id ?? item.ref_id ?? null;
    if (!offerId && tipo !== 'MARKETPLACE_CAMPAIGN') return nao('ML não enviou o código da oferta');
    return {
      elegivel: true, motivo: null, preco_promo: preco, desconto_pct: pct(vendedor), meli_pct: pct(meli),
      receita: Math.round((preco + orig * meli / 100) * 100) / 100, offer_id: offerId, stock: null,
    };
  }

  return nao(`Tipo ${tipo} não é aderido automaticamente`);
}

export interface PedidoAdesao {
  item_id: string;
  promotion_id: string;
  promotion_type: string;
  preco_promo?: number | null;
  offer_id?: string | null;
  stock?: number | null;
}

/** Monta o corpo certo para cada tipo (doc "Central de promoções", app_version v2). */
export function corpoAdesao(p: PedidoAdesao): Record<string, unknown> {
  const corpo: Record<string, unknown> = { promotion_id: p.promotion_id, promotion_type: p.promotion_type };
  if (TIPOS_PRECO.has(p.promotion_type)) {
    corpo.deal_price = p.preco_promo;
    if (p.promotion_type === 'LIGHTNING') corpo.stock = p.stock;
  } else if (p.offer_id) {
    corpo.offer_id = p.offer_id;
  }
  return corpo;
}

export interface ResultadoML { ok: boolean; status: number; mensagem: string | null }

async function lerErro(res: Response): Promise<string> {
  const txt = await res.text();
  try {
    const j = JSON.parse(txt);
    // deno-lint-ignore no-explicit-any
    const causas = Array.isArray(j?.cause) ? j.cause.map((c: any) => c?.message || c?.code).filter(Boolean).join('; ') : '';
    return [j?.message || j?.error, causas].filter(Boolean).join(' — ') || `HTTP ${res.status}`;
  } catch {
    return txt.slice(0, 300) || `HTTP ${res.status}`;
  }
}

export async function aderirItem(token: string, p: PedidoAdesao): Promise<ResultadoML> {
  if (TIPOS_PRECO.has(p.promotion_type) && !(Number(p.preco_promo) > 0)) {
    return { ok: false, status: 0, mensagem: 'Preço da promoção não calculado (não enviado ao ML)' };
  }
  const res = await mlFetch(`${ML}/seller-promotions/items/${p.item_id}?app_version=v2`, {
    method: 'POST',
    headers: { ...cab(token), 'Content-Type': 'application/json' },
    body: JSON.stringify(corpoAdesao(p)),
  });
  if (res.ok) { await res.body?.cancel(); return { ok: true, status: res.status, mensagem: null }; }
  return { ok: false, status: res.status, mensagem: await lerErro(res) };
}

/** Remove o item da promoção — parâmetros na URL, como a doc pede. */
export async function removerItem(token: string, p: PedidoAdesao): Promise<ResultadoML> {
  const qs = new URLSearchParams({ promotion_type: p.promotion_type, promotion_id: p.promotion_id, app_version: 'v2' });
  if (p.offer_id && TIPOS_OFERTA.has(p.promotion_type)) qs.set('offer_id', p.offer_id);
  const res = await mlFetch(`${ML}/seller-promotions/items/${p.item_id}?${qs}`, { method: 'DELETE', headers: cab(token) });
  if (res.ok) { await res.body?.cancel(); return { ok: true, status: res.status, mensagem: null }; }
  return { ok: false, status: res.status, mensagem: await lerErro(res) };
}

/** Roda `fn` sobre a lista com no máximo `n` em paralelo. */
export async function emParalelo<T, R>(lista: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(lista.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, lista.length) }, async () => {
    while (i < lista.length) {
      const k = i++;
      out[k] = await fn(lista[k]);
    }
  }));
  return out;
}
