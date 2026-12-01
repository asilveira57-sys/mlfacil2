import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Admin emails allowed to manage billing
const ADMIN_EMAILS = (Deno.env.get("ADMIN_EMAILS") || "").split(",").map(e => e.trim().toLowerCase());

async function verifyAdmin(authHeader: string | null, supabaseUrl: string, serviceKey: string): Promise<boolean> {
  if (!authHeader) return false;
  
  const supabaseAuth = createClient(supabaseUrl, serviceKey);
  const token = authHeader.replace("Bearer ", "");
  const { data: { user }, error } = await supabaseAuth.auth.getUser(token);
  
  if (error || !user?.email) return false;
  
  return ADMIN_EMAILS.includes(user.email.toLowerCase());
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const authHeader = req.headers.get("Authorization");
    const isAdmin = await verifyAdmin(authHeader, supabaseUrl, supabaseServiceKey);

    if (!isAdmin) {
      return new Response(
        JSON.stringify({ error: "Unauthorized" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 401 }
      );
    }

    const url = new URL(req.url);
    const body = req.method === "POST" ? await req.json().catch(() => ({})) : null;
    const action = url.searchParams.get("action") || body?.action;

    if (req.method === "POST" && action === "list-activity") {
      const { data: subscriptionsRaw, error: subscriptionsError } = await supabase
        .from("tenant_entitlements")
        .select(`
          id,
          tenant_id,
          status,
          created_at,
          current_period_end,
          last_payment_id,
          plan_tiers(code, name),
          plan_addons(code, name),
          tenants!inner(owner_user_id)
        `)
        .order("created_at", { ascending: false })
        .limit(200);

      if (subscriptionsError) throw subscriptionsError;

      const { data: paymentsRaw, error: paymentsError } = await supabase
        .from("tenant_payments")
        .select(`
          id,
          tenant_id,
          payment_id,
          external_reference,
          amount_brl,
          status,
          created_at,
          paid_at,
          tenants!inner(owner_user_id)
        `)
        .order("created_at", { ascending: false })
        .limit(200);

      if (paymentsError) throw paymentsError;

      const ownerIds = Array.from(new Set([
        ...(subscriptionsRaw || []).map((item: any) => item.tenants?.owner_user_id).filter(Boolean),
        ...(paymentsRaw || []).map((item: any) => item.tenants?.owner_user_id).filter(Boolean),
      ]));

      const profileMap = new Map<string, { full_name: string | null; email: string | null }>();

      if (ownerIds.length > 0) {
        const { data: profiles, error: profilesError } = await supabase
          .from("profiles")
          .select("user_id, full_name, email")
          .in("user_id", ownerIds);

        if (profilesError) throw profilesError;

        for (const profile of profiles || []) {
          profileMap.set(profile.user_id, {
            full_name: profile.full_name,
            email: profile.email,
          });
        }
      }

      const subscriptions = (subscriptionsRaw || []).map((item: any) => {
        const ownerUserId = item.tenants?.owner_user_id || item.tenant_id;
        const profile = profileMap.get(ownerUserId) || { full_name: null, email: null };
        const tier = Array.isArray(item.plan_tiers) ? item.plan_tiers[0] : item.plan_tiers;
        const addon = Array.isArray(item.plan_addons) ? item.plan_addons[0] : item.plan_addons;

        return {
          id: item.id,
          mp_preapproval_id: item.last_payment_id || "—",
          user_id: ownerUserId,
          user_name: profile.full_name,
          user_email: profile.email,
          plan_id: tier?.code || addon?.code || null,
          plan_name: tier?.name || addon?.name || null,
          status: item.status || "unknown",
          created_at: item.created_at,
          current_period_end: item.current_period_end,
          tenant_id: item.tenant_id,
        };
      });

      const payments = (paymentsRaw || []).map((item: any) => {
        const ownerUserId = item.tenants?.owner_user_id || item.tenant_id;
        const profile = profileMap.get(ownerUserId) || { full_name: null, email: null };

        return {
          id: item.id,
          mp_payment_id: item.payment_id || "—",
          user_id: ownerUserId,
          user_name: profile.full_name,
          user_email: profile.email,
          amount: Number(item.amount_brl || 0),
          status: item.status || "unknown",
          created_at: item.created_at,
          paid_at: item.paid_at,
          external_reference: item.external_reference,
          tenant_id: item.tenant_id,
        };
      });

      return new Response(
        JSON.stringify({ subscriptions, payments }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // GET: List all plans with prices (including unpublished)
    if (req.method === "GET" && action === "list") {
      const { data: plans, error: plansError } = await supabase
        .from("billing_plans")
        .select(`
          id, slug, name, description, features, category, is_active, created_at, updated_at,
          billing_plan_prices (
            id, mode, period, amount_cents, currency, badge_text, label_sub, 
            ui_order, is_visible, published_at, version, created_at, updated_at
          )
        `)
        .order("category")
        .order("created_at");

      if (plansError) throw plansError;

      const { data: settings, error: settingsError } = await supabase
        .from("billing_settings")
        .select("*");

      if (settingsError) throw settingsError;

      const settingsMap: Record<string, unknown> = {};
      settings?.forEach(s => { settingsMap[s.key] = s.value; });

      return new Response(
        JSON.stringify({ plans, settings: settingsMap }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // POST: Update plan
    if (req.method === "POST" && action === "update-plan") {
      const { id, name, description, features, is_active } = body;

      const { error } = await supabase
        .from("billing_plans")
        .update({ name, description, features, is_active })
        .eq("id", id);

      if (error) throw error;

      return new Response(
        JSON.stringify({ success: true }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // POST: Update price
    if (req.method === "POST" && action === "update-price") {
      const { id, amount_cents, badge_text, label_sub, is_visible, ui_order } = body;

      const { error } = await supabase
        .from("billing_plan_prices")
        .update({ amount_cents, badge_text, label_sub, is_visible, ui_order })
        .eq("id", id);

      if (error) throw error;

      return new Response(
        JSON.stringify({ success: true }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // POST: Publish price
    if (req.method === "POST" && action === "publish-price") {
      const { id } = body;

      const { error } = await supabase
        .from("billing_plan_prices")
        .update({ published_at: new Date().toISOString() })
        .eq("id", id);

      if (error) throw error;

      return new Response(
        JSON.stringify({ success: true }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // POST: Unpublish price
    if (req.method === "POST" && action === "unpublish-price") {
      const { id } = body;

      const { error } = await supabase
        .from("billing_plan_prices")
        .update({ published_at: null })
        .eq("id", id);

      if (error) throw error;

      return new Response(
        JSON.stringify({ success: true }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // POST: Update settings
    if (req.method === "POST" && action === "update-settings") {
      const { key, value } = body;

      const { error } = await supabase
        .from("billing_settings")
        .upsert({ key, value, updated_at: new Date().toISOString() });

      if (error) throw error;

      return new Response(
        JSON.stringify({ success: true }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // POST: Reconcile Mercado Pago payments (call billing-reconcile-payments)
    if (req.method === "POST" && action === "reconcile") {
      const sinceDays = Number(body?.since_days) || 7;
      const reconcileRes = await fetch(`${supabaseUrl}/functions/v1/billing-reconcile-payments`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${supabaseServiceKey}`,
          apikey: supabaseServiceKey,
          "x-cron-key": Deno.env.get("CRON_KEY") || "",
        },
        body: JSON.stringify({ since_days: sinceDays }),
      });
      const text = await reconcileRes.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { json = { raw: text }; }

      return new Response(
        JSON.stringify({ success: reconcileRes.ok, status: reconcileRes.status, result: json }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // ─────────────────────────────────────────────────────────────────────────
    // 01/dez/2026 — Auditoria de frequência das assinaturas no Mercado Pago.
    // Até 23/11 o billing-checkout criava TODA assinatura com frequency = 1
    // (mensal). Trimestral (R$ 120) e semestral (R$ 216) passaram a ser
    // cobradas todo mês. O código foi corrigido, mas as assinaturas antigas
    // continuam mensais no MP. Estas ações listam e corrigem.
    // ─────────────────────────────────────────────────────────────────────────
    const mpToken = Deno.env.get("MERCADOPAGO_ACCESS_TOKEN") || "";
    const freqEsperada = async (externalRef: string | null) => {
      const offerCode = String(externalRef || "").split(":")[1] || "";
      if (!offerCode) return { offerCode, esperado: null as number | null };
      const { data } = await supabase.from("plan_offers").select("period_months, billing_mode")
        .eq("offer_code", offerCode).eq("billing_mode", "recurring").limit(1).maybeSingle();
      const meses = Number(data?.period_months) || null;
      // anual recorrente é cobrado mensalmente ×12 (regra do checkout)
      return { offerCode, esperado: meses === 12 ? 1 : meses };
    };
    const mascarar = (e: string | null) => (e ? e.replace(/^(.{2}).*(@.*)$/, "$1***$2") : null);

    // POST: lista assinaturas ativas/pausadas no MP e marca as com frequência errada
    if (req.method === "POST" && action === "mp-preapprovals-audit") {
      if (!mpToken) throw new Error("MERCADOPAGO_ACCESS_TOKEN ausente");
      const lista: any[] = [];
      for (const status of ["authorized", "paused"]) {
        for (let offset = 0; offset < 2000; offset += 100) {
          const r = await fetch(`https://api.mercadopago.com/preapproval/search?status=${status}&limit=100&offset=${offset}`,
            { headers: { Authorization: `Bearer ${mpToken}` } });
          if (!r.ok) throw new Error(`MP search HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
          const j = await r.json();
          const res = j.results || [];
          lista.push(...res);
          if (res.length < 100) break;
        }
      }
      const out = [];
      for (const pa of lista) {
        const { offerCode, esperado } = await freqEsperada(pa.external_reference);
        const freq = Number(pa.auto_recurring?.frequency) || null;
        out.push({
          id: pa.id, status: pa.status, reason: pa.reason, offer_code: offerCode,
          tenant_id: String(pa.external_reference || "").split(":")[2] || null,
          payer_email: mascarar(pa.payer_email),
          valor: pa.auto_recurring?.transaction_amount, frequencia: freq,
          tipo_frequencia: pa.auto_recurring?.frequency_type, esperado,
          errado: esperado != null && freq != null && freq !== esperado,
          proxima_cobranca: pa.next_payment_date, criado: pa.date_created,
          cobradas: pa.summarized?.charged_quantity ?? null,
        });
      }
      return new Response(JSON.stringify({ total: out.length, errados: out.filter((o) => o.errado).length, assinaturas: out }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // POST: corrige a frequência de UMA assinatura no MP ({id, dry_run?})
    if (req.method === "POST" && action === "mp-preapproval-fix-frequency") {
      if (!mpToken) throw new Error("MERCADOPAGO_ACCESS_TOKEN ausente");
      const id = String(body?.id || "");
      if (!id) throw new Error("id obrigatório");
      const g = await fetch(`https://api.mercadopago.com/preapproval/${id}`, { headers: { Authorization: `Bearer ${mpToken}` } });
      const pa = await g.json();
      if (!g.ok) throw new Error(`MP HTTP ${g.status}`);
      const { offerCode, esperado } = await freqEsperada(pa.external_reference);
      if (!esperado) throw new Error(`Oferta desconhecida (${offerCode})`);
      const antes = { frequencia: pa.auto_recurring?.frequency, proxima: pa.next_payment_date };
      if (body?.dry_run || Number(antes.frequencia) === esperado) {
        return new Response(JSON.stringify({ id, offer_code: offerCode, antes, esperado, alterado: false }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      const put = await fetch(`https://api.mercadopago.com/preapproval/${id}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${mpToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          auto_recurring: {
            frequency: esperado, frequency_type: "months",
            transaction_amount: pa.auto_recurring?.transaction_amount, currency_id: pa.auto_recurring?.currency_id || "BRL",
          },
        }),
      });
      const putTxt = await put.text();
      const g2 = await fetch(`https://api.mercadopago.com/preapproval/${id}`, { headers: { Authorization: `Bearer ${mpToken}` } });
      const pa2 = await g2.json();
      const depois = { frequencia: pa2.auto_recurring?.frequency, proxima: pa2.next_payment_date };
      return new Response(JSON.stringify({
        id, offer_code: offerCode, antes, esperado, depois,
        alterado: Number(depois.frequencia) === esperado, mp_status: put.status, mp_resposta: put.ok ? null : putTxt.slice(0, 400),
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // POST: pausa ou retoma UMA assinatura no MP ({id, status: "paused" | "authorized"}).
    // O MP não deixa trocar a frequência de assinatura existente (testado 01/dez):
    // a saída para as semestrais/trimestrais antigas é pausar e retomar depois.
    if (req.method === "POST" && action === "mp-preapproval-status") {
      if (!mpToken) throw new Error("MERCADOPAGO_ACCESS_TOKEN ausente");
      const id = String(body?.id || "");
      const novo = String(body?.status || "");
      if (!id || !["paused", "authorized"].includes(novo)) throw new Error("id e status (paused|authorized) obrigatórios");
      const put = await fetch(`https://api.mercadopago.com/preapproval/${id}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${mpToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ status: novo }),
      });
      const putTxt = await put.text();
      const g = await fetch(`https://api.mercadopago.com/preapproval/${id}`, { headers: { Authorization: `Bearer ${mpToken}` } });
      const pa = await g.json();
      return new Response(JSON.stringify({
        id, pedido: novo, status_atual: pa.status, proxima_cobranca: pa.next_payment_date,
        ok: pa.status === novo, mp_status: put.status, mp_resposta: put.ok ? null : putTxt.slice(0, 400),
      }), { headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    // POST: List unresolved payments (recorded but no entitlement linked)
    if (req.method === "POST" && action === "list-unresolved") {
      const { data: rows, error } = await supabase
        .from("tenant_payments")
        .select("id, tenant_id, payment_id, external_reference, amount_brl, status, paid_at, created_at, raw")
        .eq("status", "approved")
        .order("created_at", { ascending: false })
        .limit(500);
      if (error) throw error;

      const tenantIds = Array.from(new Set((rows || []).map((r: any) => r.tenant_id).filter(Boolean)));
      const linkedSet = new Set<string>();
      if (tenantIds.length > 0) {
        const { data: ents } = await supabase
          .from("tenant_entitlements")
          .select("tenant_id, last_payment_id")
          .in("tenant_id", tenantIds);
        for (const e of ents || []) {
          if (e.last_payment_id) linkedSet.add(`${e.tenant_id}:${e.last_payment_id}`);
        }
      }

      const unresolved = (rows || []).filter((r: any) => {
        if (!r.tenant_id || r.tenant_id === "00000000-0000-0000-0000-000000000000") return true;
        return !linkedSet.has(`${r.tenant_id}:${r.payment_id}`);
      });

      return new Response(
        JSON.stringify({ unresolved }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({ error: "Unknown action" }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
    );

  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    console.error("[billing-admin] Error:", errorMessage);
    return new Response(
      JSON.stringify({ error: errorMessage }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
    );
  }
});
