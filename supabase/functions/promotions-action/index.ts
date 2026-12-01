import { createClient } from 'npm:@supabase/supabase-js@2';
import { auditLog } from '../_shared/audit-log.ts';
import { ensureFreshToken } from '../_shared/ml-token.ts';
// 01/dez: adesão/remoção usam as regras compartilhadas (corpo certo por tipo, retry 429).
import { TIPOS_PRECO, aderirItem, removerItem } from '../_shared/ml-promotions.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Content-Type': 'application/json',
};

interface ActionItem {
  item_id: string;
  price?: number;
  offer_id?: string;
}

interface ActionRequest {
  action: 'adhere' | 'remove' | 'enrich';
  workspace_id?: string;
  seller_id?: string;
  promotion_id?: string;
  promotion_type?: string;
  items: ActionItem[];
}

interface ItemResult {
  item_id: string;
  success: boolean;
  error?: string;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    let body: ActionRequest;
    try {
      body = await req.json();
    } catch {
      return new Response(
        JSON.stringify({ ok: false, error: { code: 'INVALID_REQUEST', message: 'Invalid JSON' } }),
        { status: 400, headers: corsHeaders }
      );
    }

    const { action, workspace_id, seller_id, promotion_id, promotion_type, items } = body;

    if (!action || !items?.length) {
      return new Response(
        JSON.stringify({ ok: false, error: { code: 'MISSING_PARAMS', message: 'action and items are required' } }),
        { status: 400, headers: corsHeaders }
      );
    }

    // ===== ENRICH route: fetch title/thumbnail from ML API using seller's token =====
    if (action === 'enrich') {
      console.log(`[promotions-action] enrich ${items.length} items, seller_id=${seller_id}`);
      const enrichResult: Record<string, { title: string | null; thumbnail: string | null; permalink: string | null }> = {};
      const itemIds = items.map(i => i.item_id);

      // Get seller's access token for authenticated requests (with refresh if expired)
      let authHeaders: Record<string, string> = {};
      if (seller_id) {
        const { data: mlAcc } = await supabase
          .from('ml_accounts')
          .select('id, access_token, refresh_token, ml_user_id, token_expires_at')
          .eq('ml_user_id', seller_id)
          .eq('is_active', true)
          .maybeSingle();
        if (mlAcc) {
          const token = await ensureFreshToken(supabase, mlAcc as any, '[promotions-action]');
          if (token) authHeaders = { 'Authorization': `Bearer ${token}` };
        }
      }

      // Use multiget with auth token (batches of 20)
      const mlBatchSize = 20;
      for (let i = 0; i < itemIds.length; i += mlBatchSize) {
        const batch = itemIds.slice(i, i + mlBatchSize);
        try {
          const idsParam = batch.join(',');
          const res = await fetch(`https://api.mercadolibre.com/items?ids=${idsParam}&attributes=id,title,thumbnail,permalink`, {
            headers: authHeaders,
          });
          if (res.ok) {
            const results = await res.json() as { code: number; body: { id: string; title: string; thumbnail: string; permalink: string } }[];
            for (const r of results) {
              if (r.code === 200 && r.body) {
                enrichResult[r.body.id] = {
                  title: r.body.title || null,
                  thumbnail: r.body.thumbnail || null,
                  permalink: r.body.permalink || null,
                };
              }
            }
          } else {
            console.warn(`[promotions-action] enrich multiget status: ${res.status}`);
          }
        } catch (err) {
          console.warn('[promotions-action] enrich batch error:', err);
        }
      }

      return new Response(
        JSON.stringify({ ok: true, data: enrichResult }),
        { status: 200, headers: corsHeaders }
      );
    }

    // For adhere/remove, all params are required
    if (!workspace_id || !seller_id || !promotion_id || !promotion_type) {
      return new Response(
        JSON.stringify({ ok: false, error: { code: 'MISSING_PARAMS', message: 'workspace_id, seller_id, promotion_id, promotion_type are required for adhere/remove' } }),
        { status: 400, headers: corsHeaders }
      );
    }

    if (action !== 'adhere' && action !== 'remove') {
      return new Response(
        JSON.stringify({ ok: false, error: { code: 'INVALID_ACTION', message: 'action must be "adhere", "remove", or "enrich"' } }),
        { status: 400, headers: corsHeaders }
      );
    }

    console.log(`[promotions-action] ${action} ${items.length} items for promo ${promotion_id} (type: ${promotion_type})`);

    // 01/dez: confere se a conta pertence a quem chama (antes bastava mandar o seller_id).
    const authHeader = req.headers.get('Authorization') ?? '';
    const doUsuario = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: authHeader } } });
    const { data: acessiveis } = await doUsuario.rpc('get_accessible_ml_accounts');
    if (!((acessiveis ?? []) as { ml_user_id: string }[]).some((c) => String(c.ml_user_id) === String(seller_id))) {
      return new Response(
        JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: 'Sem permissão para esta conta' } }),
        { status: 403, headers: corsHeaders }
      );
    }

    // Fetch ML account credentials
    const { data: mlAccount, error: mlError } = await supabase
      .from('ml_accounts')
      .select('id, access_token, refresh_token, ml_user_id, token_expires_at')
      .eq('ml_user_id', seller_id)
      .eq('is_active', true)
      .maybeSingle();

    if (mlError || !mlAccount) {
      console.error('[promotions-action] ML account not found:', mlError);
      return new Response(
        JSON.stringify({ ok: false, error: { code: 'NO_CONNECTED_ACCOUNT', message: 'Conta ML não encontrada ou inativa' } }),
        { status: 400, headers: corsHeaders }
      );
    }

    // 01/dez: token renovado quando vencido (antes usava o access_token cru e dava 401).
    const accessToken = await ensureFreshToken(supabase, mlAccount as any, '[promotions-action]');
    if (!accessToken) {
      return new Response(
        JSON.stringify({ ok: false, error: { code: 'TOKEN_EXPIRED', message: 'Token do ML expirado. Reconecte a conta.' } }),
        { status: 401, headers: corsHeaders }
      );
    }

    // Pre-fetch offer_ids from DB for items that don't have one (SMART/PRICE_MATCHING)
    // offer_id (ofertas prontas) e faixa de estoque (relâmpago) vêm do snapshot sincronizado
    const offerIdMap: Map<string, string> = new Map();
    const rawMap: Map<string, Record<string, any>> = new Map();
    {
      const itemsWithoutOfferId = items.map(i => i.item_id);
      if (itemsWithoutOfferId.length > 0) {
        const { data: rawRows } = await supabase
          .from('promotion_items_snapshots')
          .select('item_id, raw_item_data')
          .eq('workspace_id', workspace_id)
          .eq('promotion_id', promotion_id)
          .in('item_id', itemsWithoutOfferId);

        if (rawRows) {
          for (const row of rawRows) {
            const raw = row.raw_item_data as Record<string, any> | null;
            if (raw) rawMap.set(row.item_id, raw);
            const oid = (raw?.offer_id ?? raw?.ref_id) as string | undefined;
            if (oid) {
              offerIdMap.set(row.item_id, oid);
            }
          }
        }
      }
    }

    const results: ItemResult[] = [];
    let successCount = 0;
    let failedCount = 0;

    for (const item of items) {
      try {
        const raw = rawMap.get(item.item_id) ?? {};
        const original = Number(raw.original_price) || null;
        const pedido = {
          item_id: item.item_id,
          promotion_id: promotion_id!,
          promotion_type: promotion_type!,
          preco_promo: item.price ?? null,
          offer_id: item.offer_id || offerIdMap.get(item.item_id) || null,
          // relâmpago: reserva o mínimo pedido pelo ML
          stock: promotion_type === 'LIGHTNING' ? (Number(raw.stock?.min) || 1) : null,
        };
        // 01/dez: preço igual ao original = 0% de desconto → o ML recusa ("price is not credible").
        if (action === 'adhere' && TIPOS_PRECO.has(promotion_type!) && original && (!pedido.preco_promo || pedido.preco_promo >= original)) {
          results.push({ item_id: item.item_id, success: false, error: 'Informe um preço com desconto (menor que o original)' });
          failedCount++;
          continue;
        }
        const r = action === 'adhere' ? await aderirItem(accessToken, pedido) : await removerItem(accessToken, pedido);
        if (r.ok) {
          results.push({ item_id: item.item_id, success: true });
          successCount++;
        } else {
          results.push({ item_id: item.item_id, success: false, error: r.mensagem ?? `HTTP ${r.status}` });
          failedCount++;
          console.warn(`[promotions-action] ${action} FAILED for item ${item.item_id}: ${r.mensagem}`);
        }
      } catch (err) {
        results.push({ item_id: item.item_id, success: false, error: String(err) });
        failedCount++;
        console.error(`[promotions-action] ${action} ERROR for item ${item.item_id}:`, err);
      }
    }

    // Update item statuses in the database for successful operations
    for (const result of results) {
      if (!result.success) continue;
      const newStatus = action === 'adhere' ? 'started' : 'candidate';
      await supabase
        .from('promotion_items_snapshots')
        .update({ item_status: newStatus, updated_at: new Date().toISOString() })
        .eq('workspace_id', workspace_id)
        .eq('promotion_id', promotion_id)
        .eq('item_id', result.item_id);
    }

    // Update items_count in promotion_snapshots
    if (successCount > 0) {
      const { count } = await supabase
        .from('promotion_items_snapshots')
        .select('*', { count: 'exact', head: true })
        .eq('workspace_id', workspace_id)
        .eq('promotion_id', promotion_id);

      if (count !== null) {
        await supabase
          .from('promotion_snapshots')
          .update({ items_count: count, updated_at: new Date().toISOString() })
          .eq('workspace_id', workspace_id)
          .eq('promotion_id', promotion_id);
      }
    }

    console.log(`[promotions-action] Done: ${successCount} success, ${failedCount} failed`);
    if (failedCount > 0) {
      await auditLog(supabase, { level: 'warn', area: 'promotions', action: `${action}_partial`, userId: null, success: false, message: `${action}: ${successCount} ok, ${failedCount} falhas`, meta: { seller_id, promotion_id, success_count: successCount, failed_count: failedCount } });
    } else {
      await auditLog(supabase, { level: 'info', area: 'promotions', action: `${action}_completed`, userId: null, success: true, message: `${action}: ${successCount} itens processados`, meta: { seller_id, promotion_id, success_count: successCount } });
    }

    return new Response(
      JSON.stringify({
        ok: true,
        data: { success_count: successCount, failed_count: failedCount, results },
      }),
      { status: 200, headers: corsHeaders }
    );
  } catch (error) {
    console.error('[promotions-action] Unhandled error:', error);
    try {
      const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
      const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
      const svc = createClient(supabaseUrl, supabaseServiceKey);
      await auditLog(svc, { level: 'error', area: 'promotions', action: 'unhandled_error', userId: null, success: false, message: String(error), meta: {} });
    } catch (_) { /* fail-safe */ }
    return new Response(
      JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: String(error) } }),
      { status: 500, headers: corsHeaders }
    );
  }
});

