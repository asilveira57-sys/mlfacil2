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
import { aderirItem, emParalelo, removerItem, type PedidoAdesao } from '../_shared/ml-promotions.ts';
// 02/dez: a busca (scan) foi para _shared/promo-scan.ts — o robô Ollie usa a mesma.
import { escanearConta } from '../_shared/promo-scan.ts';

const VERSAO = 'promo-engine-v3';
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json',
};
const responder = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: cors });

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

    if (acao === 'scan') return responder({ version: VERSAO, ...(await escanearConta(admin, token, sellerId, conta.nickname, Number(body.max_pct ?? 10))) });
    if (acao === 'aderir' || acao === 'remover') {
      return responder(await executar(admin, token, userId, sellerId, acao, body.itens ?? []));
    }
    return responder({ ok: false, error: 'Ação inválida' }, 400);
  } catch (e) {
    console.error('[promotions-engine]', e);
    return responder({ ok: false, error: String((e as Error)?.message ?? e) }, 500);
  }
});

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
