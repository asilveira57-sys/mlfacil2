// Magalu — pedidos e etiquetas (29/nov/2026).
// Ações (usuário logado, só nas lojas dele):
//   sync    {account_id, days?=30}   baixa os pedidos (GET /seller/v1/orders, mais novos primeiro) e grava
//                                    uma linha por entrega em magalu_orders, sem dados pessoais do comprador.
//   labels  {account_id, delivery_ids[], format?='pdf'|'zpl', type?='full'|'summary'}
//           gera a etiqueta do Magalu Entregas: POST /seller/v1/logistics/shipping-labels com
//           {deliveries:[{id}], label:{format, type}, channel:{id}} (schema confirmado pelas respostas 422 em 29/nov).
//           Até 20 entregas por vez. Nada é gravado além da data em que a etiqueta foi gerada.
// Valores da API vêm em centavos (normalizer 100): aqui viram reais.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { chamarMagalu, magaluConfigurada, tokenValido } from '../_shared/magalu.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const reais = (a: any) => (a && typeof a.total === 'number' ? a.total / (a.normalizer || 100) : (a && typeof a.value === 'number' ? a.value / (a.normalizer || 100) : null));

/** Converte uma entrega do pedido numa linha de magalu_orders (sem nome, CPF ou endereço do comprador). */
function linhaEntrega(userId: string, conta: any, o: any, d: any) {
  const s = d.shipping || {};
  return {
    user_id: userId, magalu_account_id: conta.id, tenant_id: conta.tenant_id,
    order_id: o.id, order_code: o.code, order_status: o.status,
    delivery_id: d.id, delivery_code: d.code ?? null, delivery_status: d.status ?? null,
    channel_id: o.channel?.id ?? d.order?.channel?.id ?? 'Magalu-Mktplace',
    purchased_at: o.purchased_at ?? null, updated_at: o.updated_at ?? null,
    limite_envio: s.handling_time?.limit_date ?? null, prazo_entrega: s.deadline?.limit_date ?? null,
    total: reais(d.amounts), frete: reais(d.amounts?.freight), desconto: reais(d.amounts?.discount),
    comissao: reais(d.amounts?.commission),
    modalidade: s.provider?.extras?.shipping_type ?? null,
    transportadora: s.provider?.extras?.shipping_name ?? s.provider?.description ?? null,
    uf_destino: s.recipient?.address?.state ?? null,
    itens: (d.items || []).map((i: any) => ({
      sku: i.info?.sku ?? null, nome: i.info?.name ?? '', quantidade: i.quantity ?? 1,
      preco: reais(i.unit_price), imagem: i.info?.images?.[0]?.url ?? null,
    })),
    synced_at: new Date().toISOString(),
  };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method === 'GET' && new URL(req.url).searchParams.has('version')) {
    return json({ fn: 'magalu-orders', version: 'magalu-orders-v2' });
  }
  try {
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const token = (req.headers.get('Authorization') || '').replace('Bearer ', '');
    const { data: { user } } = await supabase.auth.getUser(token);
    if (!user) return json({ error: 'Não autenticado' }, 401);
    if (!magaluConfigurada()) return json({ error: 'magalu_nao_configurada' });

    const body = await req.json().catch(() => ({}));
    const { action, account_id } = body as { action: string; account_id: string };
    const { data: conta } = await supabase.from('magalu_accounts').select('*')
      .eq('id', account_id).eq('user_id', user.id).single();
    if (!conta) return json({ error: 'Loja Magalu não encontrada' }, 404);
    const tk = await tokenValido(supabase, conta);
    if (!tk) return json({ error: 'token_expirado', details: 'A autorização da loja venceu. Conecte a loja de novo.' });

    switch (action) {
      case 'sync': {
        const dias = Math.min(Math.max(Number(body.days) || 30, 1), 366);   // até 12 meses, para o dashboard (29/nov)
        const corte = Date.now() - dias * 86400000;
        const linhas: any[] = [];
        // Mais novos primeiro; para quando passar do corte. A API limita 50 por página e offset de 5.000.
        for (let offset = 0; offset < 5000; offset += 50) {
          const r = await chamarMagalu('GET', '/seller/v1/orders', tk, { query: { _limit: 50, _offset: offset, _sort: 'purchased_at:desc' } });
          if (!r.ok) return json({ error: 'falha_lista', details: r.erro, gravados: linhas.length });
          const res: any[] = r.data?.results || [];
          let passou = false;
          for (const o of res) {
            if (o.purchased_at && new Date(o.purchased_at).getTime() < corte) { passou = true; break; }
            for (const d of o.deliveries || []) linhas.push(linhaEntrega(user.id, conta, o, d));
          }
          if (passou || res.length < 50) break;
        }
        for (let i = 0; i < linhas.length; i += 200) {
          const { error } = await supabase.from('magalu_orders')
            .upsert(linhas.slice(i, i + 200), { onConflict: 'magalu_account_id,delivery_id' });
          if (error) return json({ error: 'falha_ao_salvar', details: error.message });
        }
        return json({ success: true, gravados: linhas.length, dias });
      }

      case 'labels': {
        const ids: string[] = (body.delivery_ids || []).slice(0, 20);
        if (!ids.length) return json({ error: 'Selecione ao menos uma entrega' }, 400);
        const { data: entregas } = await supabase.from('magalu_orders').select('delivery_id, channel_id')
          .eq('magalu_account_id', conta.id).in('delivery_id', ids);
        if (!entregas?.length) return json({ error: 'Entregas não encontradas' }, 404);
        const format = body.format === 'zpl' ? 'zpl' : 'pdf';
        const type = body.type === 'summary' ? 'summary' : 'full';
        const r = await chamarMagalu('POST', '/seller/v1/logistics/shipping-labels', tk, {
          body: { deliveries: entregas.map((e) => ({ id: e.delivery_id })), label: { format, type }, channel: { id: entregas[0].channel_id || 'Magalu-Mktplace' } },
        });
        if (!r.ok) {
          console.error('[magalu-orders] labels', r.status, JSON.stringify(r.data));
          const det = Array.isArray(r.data?.details) ? r.data.details.map((x: any) => x.message).join('; ') : '';
          return json({ error: 'etiqueta_recusada', details: `A Magalu recusou: ${r.erro}${det ? ` (${det})` : ''}`, resposta: r.data });
        }
        // A resposta traz um link assinado (temporário) para o arquivo. Procuramos a URL onde ela estiver.
        const achaUrl = (x: any): string | null => {
          if (!x || typeof x !== 'object') return null;
          for (const k of ['signed_url', 'url', 'link', 'file_url']) if (typeof x[k] === 'string') return x[k];
          for (const v of Object.values(x)) { const u = achaUrl(v); if (u) return u; }
          return null;
        };
        await supabase.from('magalu_orders').update({ etiqueta_gerada_em: new Date().toISOString() })
          .eq('magalu_account_id', conta.id).in('delivery_id', entregas.map((e) => e.delivery_id));
        return json({ success: true, url: achaUrl(r.data), format, resposta: r.data });
      }

      default:
        return json({ error: `Ação desconhecida: ${action}` }, 400);
    }
  } catch (e) {
    console.error('[magalu-orders]', e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
