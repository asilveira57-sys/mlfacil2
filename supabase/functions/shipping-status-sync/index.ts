import { createClient } from "npm:@supabase/supabase-js@2";
import { ensureFreshToken } from "../_shared/ml-token.ts";
import { isLabelAvailable } from "../_shared/label-availability.ts";

// UF de 2 letras a partir do estado do ML: state.id vem como "BR-SP"; state.name como "São Paulo" (29/nov/2026)
const UF_POR_NOME: Record<string, string> = {
  'acre': 'AC', 'alagoas': 'AL', 'amapa': 'AP', 'amazonas': 'AM', 'bahia': 'BA', 'ceara': 'CE', 'distrito federal': 'DF',
  'espirito santo': 'ES', 'goias': 'GO', 'maranhao': 'MA', 'mato grosso': 'MT', 'mato grosso do sul': 'MS',
  'minas gerais': 'MG', 'para': 'PA', 'paraiba': 'PB', 'parana': 'PR', 'pernambuco': 'PE', 'piaui': 'PI',
  'rio de janeiro': 'RJ', 'rio grande do norte': 'RN', 'rio grande do sul': 'RS', 'rondonia': 'RO', 'roraima': 'RR',
  'santa catarina': 'SC', 'sao paulo': 'SP', 'sergipe': 'SE', 'tocantins': 'TO',
};
function ufDe(state: { id?: string | null; name?: string | null } | null | undefined): string | null {
  const id = String(state?.id || '').toUpperCase();
  if (/^BR-[A-Z]{2}$/.test(id)) return id.slice(3);
  const nome = String(state?.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  if (UF_POR_NOME[nome]) return UF_POR_NOME[nome];
  return /^[A-Za-z]{2}$/.test(nome) ? nome.toUpperCase() : null;
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const CRON_SECRET = Deno.env.get("CRON_JOB_SECRET") || "default-cron-secret";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const MAX_SHIPMENTS_PER_ACCOUNT = 250;
const MAX_STALE_PER_ACCOUNT = 50;
const MAX_SHIPPED_RECHECK_PER_ACCOUNT = 30;
const MAX_SEED_PER_ACCOUNT = 80; // Pass 0: novos pedidos sem shipment_cache
const DELAY_BETWEEN_CALLS_MS = 200;
const DELAY_BETWEEN_ACCOUNTS_MS = 2000;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// Statuses that may still change and need periodic checking
const ACTIVE_STATUSES = ["ready_to_ship", "handling", "pending"];
const TERMINAL_STATUSES = new Set(["delivered", "not_delivered", "cancelled"]);

function isAuthorized(req: Request): boolean {
  const cronKey = req.headers.get("x-cron-key");
  if (cronKey && cronKey === CRON_SECRET) return true;

  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.replace("Bearer ", "").trim();
  if (token && SUPABASE_ANON_KEY && token === SUPABASE_ANON_KEY) return true;
  if (token && SUPABASE_SERVICE_ROLE_KEY && token === SUPABASE_SERVICE_ROLE_KEY) return true;

  console.warn(
    `[shipping-status-sync] Unauthorized: cronKeyPresent=${!!cronKey} tokenLen=${token.length} anonLen=${SUPABASE_ANON_KEY.length} svcLen=${SUPABASE_SERVICE_ROLE_KEY.length}`
  );
  return false;
}

interface ShipmentRow {
  shipment_id: string | number;
  shipment_status: string | null;
  shipment_substatus: string | null;
  tracking_number?: string | null;
  logistic_type?: string | null;
  label_available?: boolean | null;
  estimated_handling_limit?: string | null;
  estimated_schedule_limit?: string | null;
}

interface CheckContext {
  supabase: any;
  accessToken: string;
  sellerId: string | number;
  touchIds: string[];
  stats: { checked: number; updated: number; errors: number };
}

/** Carimba last_sync_at em lote, evitando 1 UPDATE por remessa sem mudança. */
async function flushTouches(ctx: CheckContext): Promise<void> {
  if (ctx.touchIds.length === 0) return;
  const ids = [...new Set(ctx.touchIds)];
  ctx.touchIds = [];
  for (let i = 0; i < ids.length; i += 200) {
    await ctx.supabase
      .from("meli_shipments_cache")
      .update({ last_sync_at: new Date().toISOString() })
      .eq("seller_id", ctx.sellerId)
      .in("shipment_id", ids.slice(i, i + 200));
  }
}

/** Returns true to continue processing, false to break (token expired / rate limit). */
async function checkAndUpdateShipment(
  ctx: CheckContext,
  shipment: ShipmentRow
): Promise<boolean> {
  ctx.stats.checked++;

  try {
    const response = await fetch(
      `https://api.mercadolibre.com/shipments/${shipment.shipment_id}`,
      { headers: { Authorization: `Bearer ${ctx.accessToken}` } }
    );

    if (response.status === 401) {
      console.warn(`[shipping-status-sync] Token expired for ${ctx.sellerId}`);
      return false;
    }

    if (response.status === 429) {
      console.warn(`[shipping-status-sync] Rate limited for ${ctx.sellerId}`);
      await sleep(5000);
      return false;
    }

    if (!response.ok) {
      ctx.stats.errors++;
      await sleep(DELAY_BETWEEN_CALLS_MS);
      return true;
    }

    const data = await response.json();

    // Extract estimated_handling_limit from multiple paths
    let estimatedHandlingLimit: string | null = null;
    if (data.shipping_option?.estimated_handling_limit?.date) {
      estimatedHandlingLimit = data.shipping_option.estimated_handling_limit.date;
    } else if (data.lead_time?.estimated_handling_limit?.date) {
      estimatedHandlingLimit = data.lead_time.estimated_handling_limit.date;
    } else if (data.estimated_handling_limit?.date) {
      estimatedHandlingLimit = data.estimated_handling_limit.date;
    } else if (data.shipping_option?.estimated_delivery_time?.handling && data.date_created) {
      const created = new Date(data.date_created);
      const handlingHours = data.shipping_option.estimated_delivery_time.handling;
      const deadline = new Date(created.getTime() + handlingHours * 3600000);
      estimatedHandlingLimit = deadline.toISOString();
    }

    let estimatedScheduleLimit: string | null = null;
    if (data.shipping_option?.estimated_schedule_limit?.date) {
      estimatedScheduleLimit = data.shipping_option.estimated_schedule_limit.date;
    } else if (data.lead_time?.estimated_schedule_limit?.date) {
      estimatedScheduleLimit = data.lead_time.estimated_schedule_limit.date;
    } else if (data.estimated_schedule_limit?.date) {
      estimatedScheduleLimit = data.estimated_schedule_limit.date;
    }

    const statusChanged = data.status !== shipment.shipment_status ||
      data.substatus !== shipment.shipment_substatus;

    const labelAvailable = isLabelAvailable(data.substatus, data.logistic_type);
    const novoHandling = estimatedHandlingLimit ?? shipment.estimated_handling_limit ?? null;
    const novoSchedule = estimatedScheduleLimit ?? shipment.estimated_schedule_limit ?? null;

    const mudou =
      data.status !== shipment.shipment_status ||
      (data.substatus || null) !== (shipment.shipment_substatus ?? null) ||
      (data.tracking_number || null) !== (shipment.tracking_number ?? null) ||
      (data.logistic_type || null) !== (shipment.logistic_type ?? null) ||
      labelAvailable !== (shipment.label_available ?? null) ||
      novoHandling !== (shipment.estimated_handling_limit ?? null) ||
      novoSchedule !== (shipment.estimated_schedule_limit ?? null);

    if (mudou) {
      const receiverAddress = data.receiver_address || {};

      const updateData: Record<string, any> = {
        shipment_status: data.status,
        shipment_substatus: data.substatus || null,
        tracking_number: data.tracking_number || null,
        receiver_name: receiverAddress.receiver_name || null,
        logistic_type: data.logistic_type || null,
        label_available: labelAvailable,
        last_sync_at: new Date().toISOString(),
      };

      if (estimatedHandlingLimit) updateData.estimated_handling_limit = estimatedHandlingLimit;
      if (estimatedScheduleLimit) updateData.estimated_schedule_limit = estimatedScheduleLimit;

      await ctx.supabase
        .from("meli_shipments_cache")
        .update(updateData)
        .eq("seller_id", ctx.sellerId)
        .eq("shipment_id", shipment.shipment_id);

      if (statusChanged) {
        ctx.stats.updated++;
        const reachedTerminal = TERMINAL_STATUSES.has(data.status);
        const tag = reachedTerminal ? "TERMINAL" : "UPDATE";
        console.log(
          `[shipping-status-sync] [${tag}] ${shipment.shipment_id}: ${shipment.shipment_status}/${shipment.shipment_substatus} → ${data.status}/${data.substatus}`
        );
      }
    } else {
      // Carimbo de last_sync_at em lote (ver flushTouches)
      ctx.touchIds.push(String(shipment.shipment_id));
    }

    await sleep(DELAY_BETWEEN_CALLS_MS);
    return true;
  } catch (err) {
    console.error(`[shipping-status-sync] Error checking ${shipment.shipment_id}:`, err);
    ctx.stats.errors++;
    return true;
  }
}

/**
 * Pass 0: Seed shipments that exist in meli_orders_cache but are missing
 * from meli_shipments_cache. Fixes the gap where new orders are imported
 * by orders-hourly-sync but their shipment row is never created — which
 * left the UI stuck showing "Sincronizando…" indefinitely.
 */
async function seedMissingShipments(
  ctx: CheckContext,
  userId: string,
): Promise<void> {
  // Pull recent orders with shipment_id for this seller
  const { data: recentOrders, error: ordErr } = await ctx.supabase
    .from("meli_orders_cache")
    .select("order_id, shipment_id, pack_id")
    .eq("seller_id", String(ctx.sellerId))
    .not("shipment_id", "is", null)
    .order("created_at_meli", { ascending: false })
    .limit(MAX_SEED_PER_ACCOUNT * 3);

  if (ordErr || !recentOrders || recentOrders.length === 0) return;

  const shipmentIds = [...new Set(recentOrders.map((o: any) => String(o.shipment_id)))];

  // Find which already exist in cache
  const { data: existing } = await ctx.supabase
    .from("meli_shipments_cache")
    .select("shipment_id")
    .eq("seller_id", String(ctx.sellerId))
    .in("shipment_id", shipmentIds);

  const existingSet = new Set((existing || []).map((s: any) => String(s.shipment_id)));
  const missing = recentOrders
    .filter((o: any) => !existingSet.has(String(o.shipment_id)))
    .slice(0, MAX_SEED_PER_ACCOUNT);

  if (missing.length === 0) return;

  console.log(`[shipping-status-sync] ${ctx.sellerId}: SEED pass — ${missing.length} novos shipments a popular`);

  for (const order of missing) {
    ctx.stats.checked++;
    try {
      const response = await fetch(
        `https://api.mercadolibre.com/shipments/${order.shipment_id}`,
        { headers: { Authorization: `Bearer ${ctx.accessToken}` } }
      );
      if (response.status === 401) {
        console.warn(`[shipping-status-sync] Token expired (seed) for ${ctx.sellerId}`);
        return;
      }
      if (response.status === 429) {
        console.warn(`[shipping-status-sync] Rate limited (seed) for ${ctx.sellerId}`);
        await sleep(5000);
        return;
      }
      if (!response.ok) {
        ctx.stats.errors++;
        await sleep(DELAY_BETWEEN_CALLS_MS);
        continue;
      }
      const data = await response.json();
      const receiverAddress = data.receiver_address || {};
      const labelAvailable = isLabelAvailable(data.substatus, data.logistic_type);

      let estimatedHandlingLimit: string | null = null;
      if (data.shipping_option?.estimated_handling_limit?.date) estimatedHandlingLimit = data.shipping_option.estimated_handling_limit.date;
      else if (data.lead_time?.estimated_handling_limit?.date) estimatedHandlingLimit = data.lead_time.estimated_handling_limit.date;
      else if (data.estimated_handling_limit?.date) estimatedHandlingLimit = data.estimated_handling_limit.date;

      let estimatedScheduleLimit: string | null = null;
      if (data.shipping_option?.estimated_schedule_limit?.date) estimatedScheduleLimit = data.shipping_option.estimated_schedule_limit.date;
      else if (data.lead_time?.estimated_schedule_limit?.date) estimatedScheduleLimit = data.lead_time.estimated_schedule_limit.date;
      else if (data.estimated_schedule_limit?.date) estimatedScheduleLimit = data.estimated_schedule_limit.date;

      const row: Record<string, any> = {
        user_id: userId,
        seller_id: String(ctx.sellerId),
        order_id: String(order.order_id),
        shipment_id: String(order.shipment_id),
        shipment_status: data.status || null,
        shipment_substatus: data.substatus || null,
        tracking_number: data.tracking_number || null,
        receiver_name: receiverAddress.receiver_name || null,
        // 29/nov/2026: antes gravava o JSON inteiro do endereço (com nome e telefone do comprador) e a UF como "BR-SP".
        // Isso dividia a Curva ABC por estado em "SP" e "BR-SP". Agora grava no mesmo formato texto das outras syncs.
        receiver_address: [receiverAddress.address_line, receiverAddress.city?.name, receiverAddress.state?.name, receiverAddress.zip_code]
          .filter(Boolean).join(', ') || null,
        logistic_type: data.logistic_type || null,
        label_available: labelAvailable,
        shipping_state_uf: ufDe(receiverAddress.state),
        shipping_city: receiverAddress.city?.name || null,
        shipping_neighborhood: receiverAddress.neighborhood?.name || null,
        shipping_zipcode: receiverAddress.zip_code ? String(receiverAddress.zip_code).replace(/\D/g, '') : null,
        estimated_handling_limit: estimatedHandlingLimit,
        estimated_schedule_limit: estimatedScheduleLimit,
        last_sync_at: new Date().toISOString(),
      };

      const { error: upErr } = await ctx.supabase
        .from("meli_shipments_cache")
        .upsert(row, { onConflict: "seller_id,shipment_id" });

      if (upErr) {
        console.error(`[shipping-status-sync] SEED upsert error ${order.shipment_id}:`, upErr.message);
        ctx.stats.errors++;
      } else {
        ctx.stats.updated++;
      }
      await sleep(DELAY_BETWEEN_CALLS_MS);
    } catch (err) {
      console.error(`[shipping-status-sync] SEED error ${order.shipment_id}:`, err);
      ctx.stats.errors++;
    }
  }
}


Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  if (!isAuthorized(req)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  const url = new URL(req.url);
  const manualShipmentId = url.searchParams.get("shipment_id");

  // ===== Manual single-shipment recovery =====
  if (manualShipmentId) {
    console.log(`[shipping-status-sync] Manual recovery for shipment ${manualShipmentId}`);
    const { data: cached, error: cacheErr } = await supabase
      .from("meli_shipments_cache")
      .select("shipment_id, shipment_status, shipment_substatus, tracking_number, logistic_type, label_available, estimated_handling_limit, estimated_schedule_limit, seller_id")
      .eq("shipment_id", manualShipmentId)
      .maybeSingle();

    if (cacheErr || !cached) {
      return new Response(JSON.stringify({ error: "Shipment not found in cache", shipment_id: manualShipmentId }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: account } = await supabase
      .from("ml_accounts")
      .select("id, ml_user_id, access_token, refresh_token, token_expires_at")
      .eq("ml_user_id", cached.seller_id)
      .eq("is_active", true)
      .maybeSingle();

    if (!account) {
      return new Response(JSON.stringify({ error: "Active ML account not found for seller", seller_id: cached.seller_id }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const stats = { checked: 0, updated: 0, errors: 0 };
    const manualToken = await ensureFreshToken(supabase, account as any, "[shipping-status-sync]");
    const manualCtx: CheckContext = {
      supabase,
      accessToken: manualToken || account.access_token,
      sellerId: account.ml_user_id,
      touchIds: [],
      stats,
    };
    const ok = await checkAndUpdateShipment(manualCtx, cached as ShipmentRow);
    await flushTouches(manualCtx);

    const { data: after } = await supabase
      .from("meli_shipments_cache")
      .select("shipment_status, shipment_substatus, last_sync_at")
      .eq("shipment_id", manualShipmentId)
      .maybeSingle();

    return new Response(JSON.stringify({ status: ok ? "completed" : "aborted", before: cached, after, stats }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  // Parse manual flag from body — manual runs bypass the window check
  let isManual = false;
  try {
    const body = await req.json();
    if (body?.manual === true || body?.source === "manual") isManual = true;
  } catch { /* no body */ }

  // === Janela horária 07:00–17:00 BRT (apenas para execuções automáticas) ===
  if (!isManual) {
    const brtHour = new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo", hour: "2-digit", hour12: false });
    const hour = parseInt(brtHour, 10);
    if (hour < 7 || hour >= 17) {
      console.log(`[shipping-status-sync] Outside window (BRT hour=${hour}); skipping auto run.`);
      return new Response(JSON.stringify({ status: "skipped", reason: "outside_window", brt_hour: hour }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  }

  const startTime = Date.now();
  const stats = { accounts: 0, accounts_skipped_inactive: 0, checked: 0, updated: 0, errors: 0, skipped: 0, stale_checked: 0, shipped_rechecked: 0 };

  try {
    // Acquire lock via sync_scheduler
    const { data: scheduler } = await supabase
      .from("sync_scheduler")
      .select("status, last_run_at")
      .eq("job_name", "shipping-status-sync")
      .maybeSingle();

    if (scheduler?.status === "running") {
      const lastRun = scheduler.last_run_at ? new Date(scheduler.last_run_at).getTime() : 0;
      // 20 min stale lock window (alinhado com reset_stale_sync_locks)
      if (Date.now() - lastRun < 20 * 60 * 1000) {
        console.log("[shipping-status-sync] Already running, skipping");
        return new Response(JSON.stringify({ status: "skipped", reason: "already_running" }), {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      console.log("[shipping-status-sync] Stale lock detected, resetting and continuing");
    }

    await supabase
      .from("sync_scheduler")
      .upsert({
        job_name: "shipping-status-sync",
        status: "running",
        last_run_at: new Date().toISOString(),
      }, { onConflict: "job_name" });

    const { data: allAccounts, error: accError } = await supabase
      .from("ml_accounts")
      .select("id, ml_user_id, user_id, access_token, refresh_token, token_expires_at")
      .eq("is_active", true);

    if (accError || !allAccounts || allAccounts.length === 0) {
      console.log("[shipping-status-sync] No active accounts found");
      await markDone(supabase);
      return new Response(JSON.stringify({ status: "idle", stats }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // === Filtrar sellers com titular ativo (last_login_at < 3 dias) ===
    const titularIds = [...new Set(allAccounts.map((a: any) => a.user_id).filter(Boolean))];
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
    const { data: activeProfiles } = await supabase
      .from("profiles")
      .select("user_id, last_login_at")
      .in("user_id", titularIds)
      .gte("last_login_at", threeDaysAgo);
    const activeUserIds = new Set((activeProfiles || []).map((p: any) => p.user_id));

    const accounts = allAccounts.filter((a: any) => activeUserIds.has(a.user_id));
    stats.accounts_skipped_inactive = allAccounts.length - accounts.length;

    if (accounts.length === 0) {
      console.log(`[shipping-status-sync] All ${allAccounts.length} accounts skipped (inactive titulars)`);
      await markDone(supabase);
      return new Response(JSON.stringify({ status: "idle", stats, reason: "all_inactive" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    console.log(`[shipping-status-sync] Processing ${accounts.length} active accounts (${stats.accounts_skipped_inactive} skipped as inactive)`);



    const now = Date.now();
    const stale24hCutoff = new Date(now - 24 * 3600 * 1000).toISOString();
    // note: meli_shipments_cache has no date_created column; use last_sync_at as staleness signal
    const shipped7dCutoff = new Date(now - 7 * 24 * 3600 * 1000).toISOString();

    for (const account of accounts) {
      stats.accounts++;
      // Token expirado = 401 silencioso; renovar antes de tocar na API do ML.
      const freshToken = await ensureFreshToken(supabase, account as any, "[shipping-status-sync]");
      if (!freshToken) {
        console.warn(`[shipping-status-sync] Skipping ${account.ml_user_id}: connection revoked`);
        continue;
      }
      const ctx: CheckContext = {
        supabase,
        accessToken: freshToken,
        sellerId: account.ml_user_id,
        touchIds: [],
        stats: { checked: 0, updated: 0, errors: 0 },
      };

      try {
        // ===== Pass 0: seed shipments faltantes (novos pedidos sem cache) =====
        await seedMissingShipments(ctx, account.user_id);

        // ===== Pass 1: stale stuck shipments (ready_to_ship/printed-or-ready_for_pickup) =====
        const { data: staleShipments } = await supabase
          .from("meli_shipments_cache")
          .select("shipment_id, shipment_status, shipment_substatus, tracking_number, logistic_type, label_available, estimated_handling_limit, estimated_schedule_limit")
          .eq("seller_id", account.ml_user_id)
          .eq("shipment_status", "ready_to_ship")
          .in("shipment_substatus", ["printed", "ready_for_pickup"])
          .lt("last_sync_at", stale24hCutoff)
          .order("last_sync_at", { ascending: true, nullsFirst: true })
          .limit(MAX_STALE_PER_ACCOUNT);

        if (staleShipments && staleShipments.length > 0) {
          console.log(`[shipping-status-sync] ${account.ml_user_id}: STALE pass — ${staleShipments.length} stuck shipments`);
          for (const s of staleShipments) {
            stats.stale_checked++;
            const cont = await checkAndUpdateShipment(ctx, s as ShipmentRow);
            if (!cont) break;
          }
        }

        // ===== Pass 2: regular active shipments =====
        const { data: activeShipments, error: shipError } = await supabase
          .from("meli_shipments_cache")
          .select("shipment_id, shipment_status, shipment_substatus, tracking_number, logistic_type, label_available, estimated_handling_limit, estimated_schedule_limit")
          .eq("seller_id", account.ml_user_id)
          .in("shipment_status", ACTIVE_STATUSES)
          .order("last_sync_at", { ascending: true, nullsFirst: true })
          .limit(MAX_SHIPMENTS_PER_ACCOUNT);

        if (shipError) {
          console.error(`[shipping-status-sync] Error fetching shipments for ${account.ml_user_id}:`, shipError);
          ctx.stats.errors++;
        } else if (activeShipments && activeShipments.length > 0) {
          console.log(`[shipping-status-sync] ${account.ml_user_id}: ACTIVE pass — ${activeShipments.length} shipments`);
          for (const s of activeShipments) {
            const cont = await checkAndUpdateShipment(ctx, s as ShipmentRow);
            if (!cont) break;
          }
        }

        // ===== Pass 3: terminal-state safety net (shipped >7d, not yet delivered) =====
        const { data: shippedOld } = await supabase
          .from("meli_shipments_cache")
          .select("shipment_id, shipment_status, shipment_substatus, tracking_number, logistic_type, label_available, estimated_handling_limit, estimated_schedule_limit")
          .eq("seller_id", account.ml_user_id)
          .eq("shipment_status", "shipped")
          .lt("last_sync_at", shipped7dCutoff)
          .order("last_sync_at", { ascending: true, nullsFirst: true })
          .limit(MAX_SHIPPED_RECHECK_PER_ACCOUNT);

        if (shippedOld && shippedOld.length > 0) {
          console.log(`[shipping-status-sync] ${account.ml_user_id}: SHIPPED-RECHECK pass — ${shippedOld.length} shipments`);
          for (const s of shippedOld) {
            stats.shipped_rechecked++;
            const cont = await checkAndUpdateShipment(ctx, s as ShipmentRow);
            if (!cont) break;
          }
        }

        await flushTouches(ctx);

        // Aggregate per-account stats
        stats.checked += ctx.stats.checked;
        stats.updated += ctx.stats.updated;
        stats.errors += ctx.stats.errors;

        if (ctx.stats.checked === 0) stats.skipped++;

        if (stats.accounts < accounts.length) {
          await sleep(DELAY_BETWEEN_ACCOUNTS_MS);
        }
      } catch (accErr) {
        console.error(`[shipping-status-sync] Account error ${account.ml_user_id}:`, accErr);
        stats.errors++;
      }
    }

    await markDone(supabase);

    const duration = Date.now() - startTime;
    console.log(`[shipping-status-sync] Done in ${duration}ms:`, stats);

    return new Response(JSON.stringify({ status: "completed", stats, duration_ms: duration }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("[shipping-status-sync] Fatal error:", error);
    await supabase
      .from("sync_scheduler")
      .update({ status: "error" })
      .eq("job_name", "shipping-status-sync");

    return new Response(JSON.stringify({ error: String(error) }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});

async function markDone(supabase: any) {
  await supabase
    .from("sync_scheduler")
    .update({
      status: "idle",
      last_run_at: new Date().toISOString(),
    })
    .eq("job_name", "shipping-status-sync");
}
