import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  // Diagnóstico sem dados: confirma qual versão está publicada.
  if (req.method === 'GET' && new URL(req.url).searchParams.has('version')) {
    return new Response(JSON.stringify({ fn: 'ml-price-adjustment', version: 'price-fix-v6' }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      { global: { headers: { Authorization: authHeader } } }
    );

    const token = authHeader.replace('Bearer ', '');
    const { data: claimsData, error: claimsError } = await supabase.auth.getClaims(token);
    if (claimsError || !claimsData?.claims) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    const userId = claimsData.claims.sub as string;

    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    );

    // ML API Access Gate
    const { assertMlApiAccess } = await import("../_shared/ml-api-gate.ts");
    const gate = await assertMlApiAccess(supabaseAdmin, userId);
    if (!gate.allowed) {
      console.log(`[ml-price-adjustment] Access denied: ${gate.reason}`);
      return gate.response!;
    }

    const body = await req.json();
    const { action, sellerId: requestedSellerId } = body;

    // Get ML account + token — use sellerId from request to pick the right account
    let accountQuery = supabase
      .from('ml_accounts')
      .select('*')
      .eq('user_id', userId)
      .eq('is_active', true);

    if (requestedSellerId) {
      accountQuery = accountQuery.eq('ml_user_id', requestedSellerId);
    }

    const { data: mlAccount, error: accError } = await accountQuery.limit(1).single();

    if (accError || !mlAccount) {
      return new Response(JSON.stringify({ error: 'No Mercado Livre account connected', needsAuth: true }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    let accessToken = mlAccount.access_token;
    const tokenExpiry = new Date(mlAccount.token_expires_at);
    if (tokenExpiry <= new Date()) {
      console.log('[ml-price-adjustment] Refreshing token...');
      const refreshRes = await fetch('https://api.mercadolibre.com/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: Deno.env.get('ML_APP_ID') || '',
          client_secret: Deno.env.get('ML_SECRET_KEY') || '',
          refresh_token: mlAccount.refresh_token,
        }),
      });
      if (!refreshRes.ok) throw new Error('Failed to refresh token');
      const refreshData = await refreshRes.json();
      accessToken = refreshData.access_token;
      const newExpiry = new Date();
      newExpiry.setSeconds(newExpiry.getSeconds() + refreshData.expires_in);
      await supabase.from('ml_accounts').update({
        access_token: refreshData.access_token,
        refresh_token: refreshData.refresh_token,
        token_expires_at: newExpiry.toISOString(),
      }).eq('id', mlAccount.id);
    }

    const sellerId = mlAccount.ml_user_id;

    // ── ACTION: get_seller_categories ──
    if (action === 'get_seller_categories') {
      // Fetch items in batches to collect distinct category_ids
      const categoryMap = new Map<string, number>();
      let offset = 0;
      const batchLimit = 50;
      const maxItems = 1000;

      while (offset < maxItems) {
        const url = `https://api.mercadolibre.com/users/${sellerId}/items/search?offset=${offset}&limit=${batchLimit}&status=active`;
        const searchRes = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
        if (!searchRes.ok) break;
        const searchData = await searchRes.json();
        const itemIds: string[] = searchData.results || [];
        if (itemIds.length === 0) break;

        // Multiget to get category_id for each item
        for (let i = 0; i < itemIds.length; i += 20) {
          const batch = itemIds.slice(i, i + 20);
          const multiRes = await fetch(
            `https://api.mercadolibre.com/items?ids=${batch.join(',')}&attributes=id,category_id`,
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
          if (multiRes.ok) {
            const multiData = await multiRes.json();
            for (const entry of multiData) {
              if (entry.code === 200 && entry.body?.category_id) {
                const catId = entry.body.category_id;
                categoryMap.set(catId, (categoryMap.get(catId) || 0) + 1);
              }
            }
          }
        }

        offset += batchLimit;
        const total = searchData.paging?.total || 0;
        if (offset >= total) break;
      }

      // Resolve category names in batch
      const catIds = Array.from(categoryMap.keys());
      const categories: Array<{ id: string; name: string; results: number }> = [];

      for (let i = 0; i < catIds.length; i += 20) {
        const batch = catIds.slice(i, i + 20);
        const promises = batch.map(async (catId) => {
          try {
            const res = await fetch(`https://api.mercadolibre.com/categories/${catId}`);
            if (res.ok) {
              const data = await res.json();
              return { id: catId, name: data.name || catId, results: categoryMap.get(catId) || 0 };
            }
          } catch { /* skip */ }
          return { id: catId, name: catId, results: categoryMap.get(catId) || 0 };
        });
        const resolved = await Promise.all(promises);
        categories.push(...resolved);
      }

      // Sort by count descending
      categories.sort((a, b) => b.results - a.results);

      return new Response(JSON.stringify({ categories }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // ── ACTION: search_items ──
    // 29/nov: traz original_price (preço "cheio" quando há promoção) para o ajuste usar a base certa.
    // Modo scan (body.scan=true + scrollId) percorre além de 1.000 anúncios — usado em "Adicionar todos os resultados".
    if (action === 'search_items') {
      const { query, categoryId, status, offset = 0, limit = 50, scan, scrollId } = body;
      let url = `https://api.mercadolibre.com/users/${sellerId}/items/search?limit=${Math.min(limit, 100)}`;
      if (scan) {
        url += `&search_type=scan`;
        if (scrollId) url += `&scroll_id=${encodeURIComponent(scrollId)}`;
      } else {
        url += `&offset=${offset}`;
      }
      if (query) url += `&q=${encodeURIComponent(query)}`;
      if (categoryId) url += `&category=${categoryId}`;
      if (status) url += `&status=${status}`;

      const searchRes = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
      if (!searchRes.ok) {
        const err = await searchRes.text();
        return new Response(JSON.stringify({ error: 'Search failed', details: err, status: searchRes.status }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      const searchData = await searchRes.json();
      const itemIds: string[] = searchData.results || [];
      const total = searchData.paging?.total || 0;

      // Multiget in batches of 20
      const items: any[] = [];
      for (let i = 0; i < itemIds.length; i += 20) {
        const batch = itemIds.slice(i, i + 20);
        const multiRes = await fetch(`https://api.mercadolibre.com/items?ids=${batch.join(',')}&attributes=id,title,price,original_price,status,variations,sale_terms,seller_custom_field,category_id,thumbnail,available_quantity,sold_quantity`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (multiRes.ok) {
          const multiData = await multiRes.json();
          for (const entry of multiData) {
            if (entry.code === 200 && entry.body) {
              items.push(entry.body);
            }
          }
        }
      }

      return new Response(JSON.stringify({ items, total, offset, limit, scrollId: searchData.scroll_id || null }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // ── ACTION: get_item_full ──
    if (action === 'get_item_full') {
      const { itemId } = body;
      const res = await fetch(`https://api.mercadolibre.com/items/${itemId}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!res.ok) {
        return new Response(JSON.stringify({ error: 'Failed to fetch item', status: res.status }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      const item = await res.json();
      return new Response(JSON.stringify({ item }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // ── ACTION: apply_price ──
    if (action === 'apply_price') {
      const { itemId, newPrice, variations, empresaId, oldPrice, percentual, tipoAjuste, modo, arredondamento, possuiVariacao, possuiPxq, titulo } = body;

      // 29/nov: trava de segurança — anúncio em promoção não tem o preço normal alterado sem confirmação.
      // Motivo: o preço que aparece (promocional) não é o preço normal, e baixar o preço abaixo da oferta
      // faz o ML encerrar a promoção.
      if (!body.permitirPromocao) {
        const chk = await fetch(`https://api.mercadolibre.com/items/${itemId}?attributes=price,original_price`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (chk.ok) {
          const atual = await chk.json();
          if (atual?.original_price) {
            return new Response(JSON.stringify({
              success: false, itemId, status: 409,
              error: `Anúncio em promoção (preço cheio R$ ${atual.original_price}, promocional R$ ${atual.price}). Não alterado.`,
            }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
          }
        }
      }

      let payload: any;
      if (variations && variations.length > 0) {
        payload = { variations: variations.map((v: any) => ({ id: v.id, price: v.price })) };
      } else {
        payload = { price: newPrice };
      }

      console.log(`[ml-price-adjustment] Updating ${itemId} price -> ${newPrice} (mode: ${modo})`);

      const updateRes = await fetch(`https://api.mercadolibre.com/items/${itemId}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      const responseBody = await updateRes.json();

      // Log to database
      await supabaseAdmin.from('price_adjustment_logs').insert({
        empresa_id: empresaId || null,
        seller_id: sellerId,
        user_id: userId,
        item_id: itemId,
        titulo: titulo || null,
        preco_antigo: oldPrice,
        preco_novo: newPrice,
        percentual,
        tipo_ajuste: tipoAjuste,
        modo,
        arredondamento: arredondamento || 'nenhum',
        possui_variacao: possuiVariacao || false,
        possui_pxq: possuiPxq || false,
        request_payload: payload,
        response_status: updateRes.status,
        response_body: responseBody,
      });

      if (!updateRes.ok) {
        console.error(`[ml-price-adjustment] Update failed for ${itemId}:`, responseBody);
        return new Response(JSON.stringify({
          success: false,
          error: responseBody.message || 'Update failed',
          status: updateRes.status,
          responseBody,
          itemId,
        }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }

      return new Response(JSON.stringify({
        success: true,
        itemId,
        newPrice,
        responseBody,
      }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // ── Disponibilidade de estoque (MANUFACTURING_TIME) ──
    // sale_terms é array: sempre lemos os termos atuais e trocamos só o prazo,
    // para não apagar a garantia (WARRANTY_TIME). Unidade = dias corridos.
    // "Sem prazo" = deixar vazio (não existe 0 no ML).

    // ── ACTION: scan_manufacturing_candidates ──────────────────────────────────
    // Lista, AO VIVO no Mercado Livre, os anúncios elegíveis. Não escreve nada.
    // Usa search_type=scan (scroll_id) para não parar em 1.000 anúncios.
    if (action === 'scan_manufacturing_candidates') {
      const {
        terms,
        titleContains,
        excludeLogistic = ['fulfillment'],
        onlyActive = true,
        statuses,              // ex.: ['active','paused'] (Ações em lote)
        excludeUsed = true,    // prazo não vale para Usado; estoque/status vale
      } = body;
      const listaStatus: (string | null)[] = Array.isArray(statuses) && statuses.length
        ? statuses : (onlyActive ? ['active'] : [null]);

      const norm = (s: string) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
      const alvos: string[] = (Array.isArray(terms) ? terms : (titleContains ? [titleContains] : []))
        .map((t: string) => norm(t).trim()).filter(Boolean);
      const candidatos: any[] = [];
      const ignorados = { full: 0, usado: 0, sem_titulo: 0, inativo: 0 };

      for (const stBusca of listaStatus) {
      let scrollId: string | null = null;
      let paginas = 0;
      while (paginas++ < 200) {
        const searchUrl =
          `https://api.mercadolibre.com/users/${sellerId}/items/search?search_type=scan&limit=100` +
          (stBusca ? `&status=${stBusca}` : '') + (scrollId ? `&scroll_id=${encodeURIComponent(scrollId)}` : '');
        const searchRes = await fetch(searchUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
        if (!searchRes.ok) break;
        const searchData = await searchRes.json();
        const ids: string[] = searchData.results || [];
        scrollId = searchData.scroll_id || null;
        if (ids.length === 0) break;

        for (let i = 0; i < ids.length; i += 20) {
          const lote = ids.slice(i, i + 20);
          const multiRes = await fetch(
            `https://api.mercadolibre.com/items?ids=${lote.join(',')}` +
            `&attributes=id,title,status,sub_status,available_quantity,sale_terms,shipping,thumbnail,condition,catalog_listing,inventory_id,item_relations,variations`,
            { headers: { Authorization: `Bearer ${accessToken}` } },
          );
          if (!multiRes.ok) continue;

          for (const entry of await multiRes.json()) {
            if (entry.code !== 200 || !entry.body) continue;
            const it = entry.body;

            if (!listaStatus.includes(null) && !listaStatus.includes(it.status)) { ignorados.inativo++; continue; }
            // Full: pelo tipo logístico OU por ter estoque no Full (inventory_id)
            if (excludeLogistic.includes(it.shipping?.logistic_type) || it.inventory_id) { ignorados.full++; continue; }
            // ML não aceita prazo em anúncio "Usado"
            if (excludeUsed && it.condition === 'used') { ignorados.usado++; continue; }
            if (!it.title) { ignorados.sem_titulo++; continue; }
            if (alvos.length && !alvos.some((a) => norm(it.title).includes(a))) continue;

            const atual = (it.sale_terms || []).find((t: any) => t.id === 'MANUFACTURING_TIME');
            candidatos.push({
              itemId: it.id,
              title: it.title,
              logisticType: it.shipping?.logistic_type ?? null,
              prazoAtual: atual?.value_name ?? null,
              status: it.status, subStatus: it.sub_status ?? [],
              estoque: it.available_quantity ?? null,
              variacoes: Array.isArray(it.variations) ? it.variations.length : 0,
              thumbnail: it.thumbnail ?? null,
              catalogo: it.catalog_listing === true,
              vinculado: Array.isArray(it.item_relations) && it.item_relations.length > 0,
              outrosTermos: (it.sale_terms || [])
                .filter((t: any) => t.id !== 'MANUFACTURING_TIME')
                .map((t: any) => `${t.id}=${t.value_name}`),
            });
          }
        }
        if (!scrollId) break;
      }
      }

      return new Response(JSON.stringify({
        sellerId, total: candidatos.length, ignorados, candidatos,
      }), { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // ── ACTION: apply_manufacturing_time ───────────────────────────────────────
    // Aplica o prazo em UM anúncio (a tela chama em laço).
    // days vazio/null/0 → REMOVE o prazo (deixa vazio). dryRun → só mostra o payload.
    if (action === 'apply_manufacturing_time') {
      const { itemId, dryRun = false } = body;
      const json = (o: unknown) => new Response(JSON.stringify(o),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

      const diasNum = Number(body.days);
      const remover = body.days === null || body.days === undefined || body.days === '' || !(diasNum > 0);
      if (!itemId) return json({ success: false, error: 'itemId obrigatório' });
      if (!remover && (diasNum > 45 || !Number.isInteger(diasNum))) {
        return json({ success: false, itemId, error: 'Dias deve ser um número inteiro entre 1 e 45' });
      }
      const alvo: string | null = remover ? null : `${diasNum} dias`;

      const lerItem = async () => {
        const r = await fetch(
          `https://api.mercadolibre.com/items/${itemId}?attributes=id,title,status,sale_terms,shipping,condition,inventory_id`,
          { headers: { Authorization: `Bearer ${accessToken}` } });
        return r.ok ? await r.json() : null;
      };
      const prazoDe = (it: any) =>
        (it?.sale_terms || []).find((t: any) => t.id === 'MANUFACTURING_TIME')?.value_name ?? null;

      // 1. Lê o estado atual. Nunca montamos o array do zero.
      const item = await lerItem();
      if (!item) return json({ success: false, itemId, error: 'Falha ao ler o anúncio' });

      // 2. Travas: nunca mexe em Full, Usado nem inativo.
      if (item.shipping?.logistic_type === 'fulfillment' || item.inventory_id) {
        return json({ success: false, skipped: true, itemId, reason: 'fulfillment' });
      }
      if (item.condition === 'used') return json({ success: false, skipped: true, itemId, reason: 'usado' });
      if (item.status !== 'active') return json({ success: false, skipped: true, itemId, reason: `status=${item.status}` });

      const preserve = (t: any) =>
        t.value_id ? { id: t.id, value_id: t.value_id } : { id: t.id, value_name: t.value_name };
      const termosAtuais = Array.isArray(item.sale_terms) ? item.sale_terms : [];
      const outros = termosAtuais.filter((t: any) => t.id !== 'MANUFACTURING_TIME').map(preserve);
      const prazoAntes = prazoDe(item);

      // Já está como queremos? Não gasta chamada de escrita.
      if (prazoAntes === alvo) return json({ success: true, skipped: true, itemId, reason: 'ja_estava', prazoAntes });

      // Remover: 1ª tentativa manda o termo vazio; 2ª omite o termo (validado no Desfazer em 25/nov).
      const tentativas: any[] = remover
        ? [
            { sale_terms: [...outros, { id: 'MANUFACTURING_TIME', value_id: null, value_name: null }] },
            { sale_terms: outros },
          ]
        : [{ sale_terms: [...outros, { id: 'MANUFACTURING_TIME', value_name: alvo }] }];

      if (dryRun) {
        return json({
          success: true, dryRun: true, itemId, title: item.title,
          prazoAntes, prazoDepois: alvo, termosPreservados: outros.length, payload: tentativas[0],
        });
      }

      // 3. Escreve e confere lendo de novo.
      let putStatus = 0; let respBody: any = null; let payloadUsado: any = null; let depois: string | null = prazoAntes;
      for (const payload of tentativas) {
        const putRes = await fetch(`https://api.mercadolibre.com/items/${itemId}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        putStatus = putRes.status; respBody = await putRes.json().catch(() => null); payloadUsado = payload;
        // 409 = conflito (ex.: catálogo espelhado gravando junto). Espera e confere.
        if (putStatus === 409) await new Promise((r) => setTimeout(r, 1500));
        const conf = await lerItem();
        depois = prazoDe(conf);
        if (depois === alvo) break;
      }
      const ok = depois === alvo;

      // 4. Log com os sale_terms ANTES — é o que permite desfazer depois.
      const { error: logError } = await supabaseAdmin.from('sale_term_adjustment_logs').insert({
        seller_id: sellerId, user_id: userId, item_id: itemId, titulo: item.title || null,
        term_id: 'MANUFACTURING_TIME', acao: 'apply',
        valor_antes: prazoAntes, valor_depois: alvo, sale_terms_antes: termosAtuais,
        request_payload: payloadUsado, response_status: ok ? 200 : (putStatus || 500), response_body: respBody,
      });
      if (logError) console.error('[manufacturing-time] log falhou:', logError.message);

      if (!ok) {
        const causas: any[] = Array.isArray(respBody?.cause) ? respBody.cause : [];
        const txt = JSON.stringify(causas);
        const motivo = /used/i.test(txt) ? 'anúncio cadastrado como Usado'
          : /fulfillment/i.test(txt) ? 'anúncio no Full'
          : respBody?.message || `prazo ficou ${depois ?? 'vazio'}`;
        console.error(`[manufacturing-time] ${itemId} falhou:`, respBody);
        return json({ success: false, itemId, error: motivo, status: putStatus, responseBody: respBody });
      }

      return json({
        success: true, itemId, title: item.title, prazoAntes, prazoDepois: alvo,
        conferido409: putStatus === 409,
      });
    }

    // ── ACTION: revert_manufacturing_time ──
    // Desfaz o último apply bem-sucedido do anúncio, voltando ao valor anterior
    // (ou removendo o prazo, se antes não havia). Confere lendo o anúncio depois.
    if (action === 'revert_manufacturing_time') {
      const { itemId } = body;
      const json = (o: unknown) => new Response(JSON.stringify(o),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      if (!itemId) return json({ success: false, error: 'itemId obrigatório' });

      const { data: ultimo } = await supabaseAdmin.from('sale_term_adjustment_logs')
        .select('id, valor_antes, acao, response_status')
        .eq('seller_id', sellerId).eq('item_id', itemId).eq('term_id', 'MANUFACTURING_TIME')
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (!ultimo || ultimo.acao !== 'apply' || ultimo.response_status !== 200) {
        return json({ success: false, skipped: true, itemId, reason: 'nada_a_desfazer' });
      }

      const lerItem = async () => {
        const r = await fetch(`https://api.mercadolibre.com/items/${itemId}?attributes=id,title,sale_terms`,
          { headers: { Authorization: `Bearer ${accessToken}` } });
        return r.ok ? await r.json() : null;
      };
      const item = await lerItem();
      if (!item) return json({ success: false, itemId, error: 'Falha ao ler o anúncio' });

      const preserve = (t: any) =>
        t.value_id ? { id: t.id, value_id: t.value_id } : { id: t.id, value_name: t.value_name };
      const termos = Array.isArray(item.sale_terms) ? item.sale_terms : [];
      const outros = termos.filter((t: any) => t.id !== 'MANUFACTURING_TIME').map(preserve);
      const alvo: string | null = ultimo.valor_antes ?? null;

      const tentativas: any[] = alvo
        ? [{ sale_terms: [...outros, { id: 'MANUFACTURING_TIME', value_name: alvo }] }]
        : [
            { sale_terms: [...outros, { id: 'MANUFACTURING_TIME', value_id: null, value_name: null }] },
            { sale_terms: outros },
          ];

      let putStatus = 0; let putBody: any = null; let payloadUsado: any = null; let depois: string | null = null;
      for (const payload of tentativas) {
        const putRes = await fetch(`https://api.mercadolibre.com/items/${itemId}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        putStatus = putRes.status; putBody = await putRes.json().catch(() => null); payloadUsado = payload;
        const conf = await lerItem();
        depois = (conf?.sale_terms || []).find((t: any) => t.id === 'MANUFACTURING_TIME')?.value_name ?? null;
        if (depois === alvo) break;
      }
      const ok = depois === alvo;

      const { error: logError } = await supabaseAdmin.from('sale_term_adjustment_logs').insert({
        seller_id: sellerId, user_id: userId, item_id: itemId, titulo: item.title || null,
        term_id: 'MANUFACTURING_TIME', acao: 'revert',
        valor_antes: termos.find((t: any) => t.id === 'MANUFACTURING_TIME')?.value_name ?? null,
        valor_depois: depois, sale_terms_antes: termos, request_payload: payloadUsado,
        response_status: ok ? 200 : (putStatus || 500), response_body: putBody,
      });
      if (logError) console.error('[manufacturing-time] log revert falhou:', logError.message);

      return json(ok
        ? { success: true, itemId, title: item.title, prazoDepois: depois }
        : { success: false, itemId, error: putBody?.message || `prazo continua ${depois}`, responseBody: putBody });
    }


    // ── ACTION: apply_stock_status (Ações em lote) ──
    // quantity (opcional): novo estoque — em anúncio com variações aplica a todas as variações.
    // status (opcional): 'paused' | 'active'. Zerar o estoque já pausa no ML; mandamos o status
    // também para garantir. Grava o antes/depois em sale_term_adjustment_logs (term_id STOCK_STATUS).
    if (action === 'apply_stock_status') {
      const { itemId, quantity, status: novoStatus, dryRun = false } = body;
      const json = (o: unknown) => new Response(JSON.stringify(o),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      if (!itemId) return json({ success: false, error: 'itemId obrigatório' });
      const temQtd = quantity !== undefined && quantity !== null && quantity !== '';
      const qtd = Number(quantity);
      if (temQtd && (!Number.isInteger(qtd) || qtd < 0)) return json({ success: false, itemId, error: 'Estoque inválido' });
      if (novoStatus && !['paused', 'active'].includes(novoStatus)) return json({ success: false, itemId, error: 'Status inválido' });
      if (!temQtd && !novoStatus) return json({ success: false, itemId, error: 'Nada para alterar' });

      const ler = async () => {
        const r = await fetch(`https://api.mercadolibre.com/items/${itemId}?attributes=id,title,status,sub_status,available_quantity,variations,shipping,inventory_id`,
          { headers: { Authorization: `Bearer ${accessToken}` } });
        return r.ok ? await r.json() : null;
      };
      const item = await ler();
      if (!item) return json({ success: false, itemId, error: 'Falha ao ler o anúncio' });
      if (item.shipping?.logistic_type === 'fulfillment' || item.inventory_id) {
        return json({ success: false, skipped: true, itemId, reason: 'fulfillment' });
      }
      if (!['active', 'paused'].includes(item.status)) {
        return json({ success: false, skipped: true, itemId, reason: `status=${item.status}` });
      }
      const variacoes: any[] = Array.isArray(item.variations) ? item.variations : [];
      const antes = { estoque: item.available_quantity, status: item.status };

      const payloadQtd: any = !temQtd ? null : variacoes.length
        ? { variations: variacoes.map((v: any) => ({ id: v.id, available_quantity: qtd })) }
        : { available_quantity: qtd };
      // Ativar com estoque 0 não funciona no ML
      if (novoStatus === 'active' && ((temQtd && qtd === 0) || (!temQtd && item.available_quantity === 0))) {
        return json({ success: false, itemId, error: 'Para ativar, o anúncio precisa ter estoque' });
      }
      const jaEsta = (!temQtd || item.available_quantity === qtd) && (!novoStatus || item.status === novoStatus);
      if (jaEsta) return json({ success: true, skipped: true, itemId, reason: 'ja_estava', antes });

      if (dryRun) {
        return json({ success: true, dryRun: true, itemId, title: item.title, antes,
          depois: { estoque: temQtd ? qtd : item.available_quantity, status: novoStatus || (temQtd && qtd === 0 ? 'paused' : item.status) },
          variacoes: variacoes.length });
      }

      const put = async (payload: unknown) => {
        const r = await fetch(`https://api.mercadolibre.com/items/${itemId}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        return { ok: r.ok, status: r.status, data: await r.json().catch(() => null) };
      };
      const respostas: any[] = [];
      // Sempre estoque primeiro, depois status (para ativar, o estoque já precisa estar lá)
      if (payloadQtd) respostas.push(await put(payloadQtd));
      if (novoStatus) respostas.push(await put({ status: novoStatus }));
      const conf = await ler();
      const depois = { estoque: conf?.available_quantity ?? null, status: conf?.status ?? null };
      const ok = (!temQtd || depois.estoque === qtd) && (!novoStatus || depois.status === novoStatus);
      const erro = respostas.find((r) => !r.ok);

      const { error: logError } = await supabaseAdmin.from('sale_term_adjustment_logs').insert({
        seller_id: sellerId, user_id: userId, item_id: itemId, titulo: item.title || null,
        term_id: 'STOCK_STATUS', acao: 'apply',
        valor_antes: `estoque=${antes.estoque};status=${antes.status}`,
        valor_depois: `estoque=${depois.estoque};status=${depois.status}`,
        sale_terms_antes: { available_quantity: item.available_quantity, status: item.status,
          variations: variacoes.map((v: any) => ({ id: v.id, available_quantity: v.available_quantity })) },
        request_payload: { quantity: temQtd ? qtd : null, status: novoStatus ?? null },
        response_status: ok ? 200 : (erro?.status || 500), response_body: erro?.data ?? respostas.at(-1)?.data ?? null,
      });
      if (logError) console.error('[stock-status] log falhou:', logError.message);

      return json(ok
        ? { success: true, itemId, title: item.title, antes, depois }
        : { success: false, itemId, error: erro?.data?.message || `ficou estoque ${depois.estoque}, status ${depois.status}`, antes, depois });
    }

    return new Response(JSON.stringify({ error: 'Invalid action' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

  } catch (error) {
    console.error('[ml-price-adjustment] Error:', error);
    return new Response(JSON.stringify({ error: String(error) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
});
