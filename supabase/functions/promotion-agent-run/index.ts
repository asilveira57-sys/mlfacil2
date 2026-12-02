// ============================================================================
// promotion-agent-run — Robô "Ollie" (Agente de Adesão) — v2, 02/dez/2026
//
// O que faz: lê AO VIVO no Mercado Livre as campanhas abertas da conta (mesma
// busca da tela "Aderir em massa", _shared/promo-scan.ts), aplica as regras que
// o usuário configurou em promotion_agent_config e adere ao que passar.
//
// Quando roda:
//   - "manual"  → botão "Executar agora" na Central de Promoções (login do usuário,
//                 só nas contas que ele enxerga). Adere.
//   - "cron"    → toda madrugada (função promo_robo_disparar, pg_cron). Adere SÓ se
//                 a conta tiver adesao_automatica = true; senão só registra sugestões.
//   - outros    → (ex.: promotions-sync) só sugere.
//
// Uso pela API oficial do ML, com o app registrado (OAuth do vendedor), ritmo
// limitado (3 chamadas em paralelo, nova tentativa em 429) e registro de cada
// adesão em promo_adesoes + promotion_agent_logs.
//
// Por que foi reescrito (v1 até 01/dez):
//   - usava a foto da última sincronização (parada desde 29/ago), não o ML ao vivo;
//   - em DEAL lia 0% de desconto e mandava o preço cheio → recusado pelo ML;
//   - não olhava lucro/margem (min_margin existia na tela e era ignorado);
//   - não conferia quem chamava: qualquer um com a chave pública do app podia
//     disparar adesões em qualquer conta.
// ============================================================================
import { createClient } from 'npm:@supabase/supabase-js@2';
import { ensureFreshToken } from '../_shared/ml-token.ts';
import { aderirItem, emParalelo } from '../_shared/ml-promotions.ts';
import { escanearConta, type LinhaScan } from '../_shared/promo-scan.ts';

const VERSAO = 'ollie-v2';
const MAX_ADESOES_POR_EXECUCAO = 400; // limite de segurança por conta/execução

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-key',
  'Content-Type': 'application/json',
};
const responder = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: corsHeaders });

interface AgentConfig {
  workspace_id: string;
  seller_id: string;
  is_enabled: boolean;
  adesao_automatica: boolean | null;
  max_seller_discount: number;
  min_total_discount: number | null;
  require_copart: boolean;
  scope_type: string;
  scope_items: string[] | null;
  exclude_items: string[] | null;
  accepted_types: string[] | null;
  accept_unknown_type: boolean;
  min_stock: number;
  min_margin: number | null;
  allow_when_margin_unknown: boolean;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  if (req.method === 'GET' && new URL(req.url).searchParams.has('version')) {
    return responder({ fn: 'promotion-agent-run', version: VERSAO });
  }
  const inicio = Date.now();
  const url = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  // deno-lint-ignore no-explicit-any
  const admin: any = createClient(url, serviceKey);

  try {
    const body = await req.json().catch(() => ({}));
    const sellerId = String(body.seller_id ?? '');
    let triggeredBy = String(body.triggered_by ?? 'manual');
    if (!sellerId) return responder({ ok: false, error: 'seller_id obrigatório' }, 400);

    // ---------- quem está chamando ----------
    const auth = req.headers.get('Authorization') ?? '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const cronKey = req.headers.get('x-cron-key') ?? '';
    let sistema = bearer === serviceKey;
    if (!sistema && cronKey) {
      // mesma chave do vault usada pelos crons de cobrança (billing_cron_key)
      const { data: chave } = await admin.rpc('get_billing_cron_key');
      sistema = typeof chave === 'string' && chave.length > 0 && chave === cronKey;
    }
    let userId: string | null = null;
    if (!sistema) {
      // chamada da tela: precisa ser dono/colaborador da conta
      if (!bearer) return responder({ ok: false, error: 'Não autenticado' }, 401);
      const doUsuario = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: auth } } });
      const { data: claims } = await doUsuario.auth.getClaims(bearer);
      userId = (claims?.claims?.sub as string) ?? null;
      if (!userId) return responder({ ok: false, error: 'Não autenticado' }, 401);
      const { data: contas } = await doUsuario.rpc('get_accessible_ml_accounts');
      if (!((contas ?? []) as { ml_user_id: string }[]).some((c) => String(c.ml_user_id) === sellerId)) {
        return responder({ ok: false, error: 'Sem permissão para esta conta' }, 403);
      }
      triggeredBy = 'manual';
    } else if (triggeredBy === 'manual') {
      triggeredBy = 'sistema'; // chamada interna nunca vale como "manual"
    }

    // ---------- configuração ----------
    let q = admin.from('promotion_agent_config').select('*').eq('seller_id', sellerId);
    if (body.workspace_id) q = q.eq('workspace_id', body.workspace_id);
    const { data: cfgRows } = await q.order('updated_at', { ascending: false }).limit(1);
    const config = (cfgRows?.[0] ?? null) as AgentConfig | null;
    const workspaceId: string | null = config?.workspace_id ?? body.workspace_id ?? null;
    const runId = String(body.run_id ?? `${triggeredBy}-${Date.now()}-${sellerId}`);

    if (!config || !config.is_enabled) {
      await gravarLog(admin, workspaceId, sellerId, runId, triggeredBy, 0, 0, 0, 0, { reason: 'skipped_disabled', version: VERSAO });
      return responder({ ok: true, data: { skipped: true, reason: 'disabled' } });
    }
    const vaiAderir = triggeredBy === 'manual' || (triggeredBy === 'cron' && config.adesao_automatica === true);

    // ---------- token ----------
    const { data: conta } = await admin.from('ml_accounts')
      .select('id, ml_user_id, nickname, user_id, access_token, refresh_token, token_expires_at')
      .eq('ml_user_id', sellerId).eq('is_active', true).maybeSingle();
    if (!conta) {
      await gravarLog(admin, workspaceId, sellerId, runId, triggeredBy, 0, 0, 0, 0, { reason: 'no_ml_account', version: VERSAO });
      return responder({ ok: true, data: { skipped: true, reason: 'no_ml_account' } });
    }
    const token = await ensureFreshToken(admin, conta, '[ollie]');
    if (!token) {
      await gravarLog(admin, workspaceId, sellerId, runId, triggeredBy, 0, 0, 0, 0, { reason: 'token_expired', version: VERSAO });
      return responder({ ok: true, data: { skipped: true, reason: 'token_expired' } });
    }

    // ---------- busca ao vivo + regras ----------
    const maxPct = Number(config.max_seller_discount) || 0;
    const busca = await escanearConta(admin, token, sellerId, conta.nickname ?? sellerId, maxPct);
    const aprovados: LinhaScan[] = [];
    const pulados: { item_id: string; promotion_id: string; motivo: string }[] = [];
    for (const l of busca.itens) {
      const motivo = avaliar(l, config);
      if (motivo) pulados.push({ item_id: l.item_id, promotion_id: l.promotion_id, motivo });
      else aprovados.push(l);
    }
    const lote = aprovados.slice(0, MAX_ADESOES_POR_EXECUCAO);

    // ---------- só sugestão ----------
    if (!vaiAderir) {
      await gravarLog(admin, workspaceId, sellerId, runId, triggeredBy, new Set(lote.map((l) => l.promotion_id)).size, 0, 0, pulados.length, {
        reason: 'suggested_pending_confirmation', version: VERSAO, duration_ms: Date.now() - inicio,
        suggested: lote.map(resumo), skipped: pulados.slice(0, 500),
      });
      return responder({ ok: true, version: VERSAO, data: { items_adhered: 0, items_suggested: lote.length, items_skipped: pulados.length, reason: 'suggested_pending_confirmation' } });
    }

    // ---------- adesão ----------
    const resultados = await emParalelo(lote, 3, async (l) => {
      const r = await aderirItem(token, {
        item_id: l.item_id, promotion_id: l.promotion_id, promotion_type: l.promotion_type,
        preco_promo: l.preco_promo, offer_id: l.offer_id, stock: l.stock,
      });
      return { l, ok: r.ok, mensagem: r.mensagem };
    });
    const ok = resultados.filter((r) => r.ok);
    const falhas = resultados.filter((r) => !r.ok);

    // histórico por item (mesma tabela da tela "Aderir em massa")
    if (resultados.length) {
      const { error } = await admin.from('promo_adesoes').insert(resultados.map((r) => ({
        user_id: userId ?? conta.user_id, seller_id: sellerId, promotion_id: r.l.promotion_id,
        promotion_type: r.l.promotion_type, item_id: r.l.item_id, acao: `aderir:ollie:${triggeredBy}`,
        preco_promo: r.l.preco_promo, desconto_pct: r.l.desconto_pct, meli_pct: r.l.meli_pct,
        lucro_estimado: r.l.lucro, ok: r.ok, mensagem: r.mensagem,
      })));
      if (error) console.warn('[ollie] promo_adesoes:', error.message);
    }

    await gravarLog(admin, workspaceId, sellerId, runId, triggeredBy, new Set(ok.map((r) => r.l.promotion_id)).size,
      ok.length, falhas.length, pulados.length, {
        version: VERSAO, duration_ms: Date.now() - inicio, max_pct: maxPct,
        results: resultados.map((r) => ({ ...resumo(r.l), success: r.ok, error: r.mensagem })),
        skipped: pulados.slice(0, 500),
        limite_atingido: aprovados.length > lote.length,
      });

    // aviso no sino da conta
    if (ok.length > 0) {
      const campanhas = [...new Set(ok.map((r) => r.l.promotion_name || r.l.tipo_nome))];
      const { error } = await admin.from('mktpfacil_announcements').insert({
        title: `🤖 Ollie aderiu a ${ok.length} anúncio${ok.length !== 1 ? 's' : ''} em promoções`,
        content: `Conta ${conta.nickname}. Campanhas: ${campanhas.slice(0, 5).join(', ')}${campanhas.length > 5 ? ` e mais ${campanhas.length - 5}` : ''}\n` +
          `Aderidos: ${ok.length} | Recusados pelo ML: ${falhas.length} | Fora das regras: ${pulados.length}`,
        priority: 1, is_active: true, plan_target: 'all', target_seller_id: sellerId, published_at: new Date().toISOString(),
      });
      if (error) console.warn('[ollie] aviso:', error.message);
    }

    return responder({
      ok: true, version: VERSAO,
      data: { items_adhered: ok.length, items_failed: falhas.length, items_skipped: pulados.length, limite_atingido: aprovados.length > lote.length },
    });
  } catch (e) {
    console.error('[ollie] erro:', e);
    return responder({ ok: false, error: String((e as Error)?.message ?? e) }, 500);
  }
});

/** Devolve o motivo de pular o item, ou null se pode aderir. */
function avaliar(l: LinhaScan, c: AgentConfig): string | null {
  if (!l.elegivel) return l.motivo ?? 'fora do limite';
  const tipos = (c.accepted_types ?? []).filter(Boolean);
  if (tipos.length > 0 && !tipos.includes(l.promotion_type) && !c.accept_unknown_type) return `tipo ${l.promotion_type} não aceito`;
  if ((c.exclude_items ?? []).includes(l.item_id)) return 'anúncio excluído';
  if (c.scope_type === 'items' && (c.scope_items ?? []).length > 0 && !(c.scope_items ?? []).includes(l.item_id)) return 'fora da lista de anúncios';
  if (c.min_stock > 0 && (l.estoque ?? 0) < c.min_stock) return `estoque ${l.estoque ?? 0} abaixo de ${c.min_stock}`;
  if (c.require_copart && !(l.meli_pct > 0)) return 'sem coparticipação do ML';
  if (c.min_total_discount != null && ((l.desconto_pct ?? 0) + (l.meli_pct ?? 0)) < Number(c.min_total_discount)) return 'desconto total abaixo do mínimo';
  // lucro: negativo conhecido nunca entra; sem custo só entra se a config permitir
  const incompleto = l.dados_faltando.includes('custo') || l.lucro == null;
  if (!incompleto && (l.lucro ?? 0) < 0) return `lucro esperado negativo (${l.lucro})`;
  if (incompleto && !c.allow_when_margin_unknown) return 'sem custo cadastrado';
  if (!incompleto && c.min_margin != null && (l.margem_pct ?? 0) < Number(c.min_margin)) return `margem ${l.margem_pct}% abaixo de ${c.min_margin}%`;
  return null;
}

function resumo(l: LinhaScan) {
  return {
    item_id: l.item_id, promotion_id: l.promotion_id, promotion_type: l.promotion_type, campanha: l.promotion_name,
    preco: l.preco_promo, desconto_pct: l.desconto_pct, meli_pct: l.meli_pct, lucro: l.lucro, margem_pct: l.margem_pct,
  };
}

// deno-lint-ignore no-explicit-any
async function gravarLog(admin: any, workspaceId: string | null, sellerId: string, runId: string, triggeredBy: string,
  promocoes: number, aderidos: number, falhas: number, pulados: number, details: Record<string, unknown>) {
  if (!workspaceId) return;
  const { error } = await admin.from('promotion_agent_logs').insert({
    workspace_id: workspaceId, seller_id: sellerId, run_id: runId, triggered_by: triggeredBy,
    promotions_affected: promocoes, items_adhered: aderidos, items_failed: falhas, items_skipped: pulados, details,
  });
  if (error) console.error('[ollie] log:', error.message);
}
