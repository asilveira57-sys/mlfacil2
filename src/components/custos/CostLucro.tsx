import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { fetchAllRows } from "@/lib/supabaseHelpers";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Download, Loader2, RefreshCw } from "lucide-react";

/**
 * Lucro (Custos, etapa 3 — 29/nov/2026). Substitui Resumo + Pedidos + ABC por Lucro para o usuário comum.
 * Dados: order_cost_breakdown_cache, preenchido sozinho pelo banco:
 *  - pedido pago entra na fila ml_custo_venda_fila (gatilho em meli_orders_cache); o cron custo-venda-ml busca no ML a
 *    comissão (order_items[].sale_fee) e o frete do vendedor (/shipments/{id}/costs) → status "Estimado";
 *  - quando a fatura do ML (billing) chega, vira "Conciliado" (a estimativa não sobrescreve a fatura);
 *  - o gatilho custo_lucro_unico garante a conta: lucro = venda + frete recebido − (produto + embalagem + comissão +
 *    parcelamento + frete do vendedor + impostos + outros). Sem custo de produto = "Incompleto" (fica fora do lucro).
 * Resumo e "por produto" vêm da RPC custos_lucro; a lista de pedidos é lida direto (paginada).
 */
type Totais = {
  pedidos: number; vendas: number; custo_produto: number; comissao: number; parcelamento: number; frete: number; frete_recebido: number;
  impostos: number; embalagem: number; outros: number; lucro: number; incompletos: number; estimados: number; conciliados: number;
  prejuizo: number; lucro_completos: number; vendas_completos: number;
};
type Produto = { sku: string; titulo: string; unidades: number; pedidos: number; vendas: number; custo_produto: number; lucro: number; sem_custo: boolean; margem: number | null };
type Pedido = {
  order_id: string; seller_id: string; created_at_meli: string; revenue_total: number; cost_items_total: number; commission_cost: number | null;
  fee_ml: number | null; installments_cost: number | null; shipping_cost_seller: number | null; cost_shipping: number | null; receita_envio: number | null;
  tax_value: number | null; cost_packaging: number | null; cost_other: number | null; profit_total: number; margin_percent: number; status: string | null;
  fee_ml_source: string | null; buyer_nickname: string | null;
};
type Conta = { ml_user_id: string; nickname: string | null };

const BRL = (v: number | null | undefined) => (v == null ? "—" : Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }));
const hoje = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
const diasAtras = (n: number) => new Date(Date.now() - 3 * 3600000 - n * 86400000).toISOString().slice(0, 10);

function statusPedido(p: Pedido) {
  if (p.status === "incompleto") return { label: "Sem custo do produto", cls: "bg-amber-500/15 text-amber-700 border-amber-500/30" };
  if (p.fee_ml_source === "billing") return { label: "Conciliado", cls: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30" };
  if (p.fee_ml_source === "estimado") return { label: "Estimado", cls: "bg-blue-500/15 text-blue-700 border-blue-500/30" };
  return { label: "Sem comissão/frete", cls: "bg-muted text-muted-foreground" };
}

export function CostLucro() {
  const [de, setDe] = useState(diasAtras(30));
  const [ate, setAte] = useState(hoje());
  const [conta, setConta] = useState("todas");
  const [contas, setContas] = useState<Conta[]>([]);
  const [visao, setVisao] = useState<"pedidos" | "produtos">("pedidos");
  const [filtro, setFiltro] = useState("todos");
  const [busca, setBusca] = useState("");
  const [dados, setDados] = useState<{ totais: Totais; por_mes: any[]; por_produto: Produto[]; fila: { pendentes: number; erros: number } } | null>(null);
  const [pedidos, setPedidos] = useState<Pedido[]>([]);
  const [carregando, setCarregando] = useState(false);
  const [aberto, setAberto] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const { data } = await (supabase as any).from("ml_accounts").select("ml_user_id, nickname").eq("is_active", true).order("nickname");
      setContas(data || []);
    })();
  }, []);

  const carregar = async () => {
    setCarregando(true);
    const seller = conta === "todas" ? null : conta;
    const [{ data }, lista] = await Promise.all([
      (supabase as any).rpc("custos_lucro", { p_de: de, p_ate: ate, p_seller: seller }),
      (() => {
        let q = (supabase as any).from("order_cost_breakdown_cache")
          .select("order_id, seller_id, created_at_meli, revenue_total, cost_items_total, commission_cost, fee_ml, installments_cost, shipping_cost_seller, cost_shipping, receita_envio, tax_value, cost_packaging, cost_other, profit_total, margin_percent, status, fee_ml_source, buyer_nickname")
          .gte("created_at_meli", `${de}T00:00:00-03:00`).lte("created_at_meli", `${ate}T23:59:59.999-03:00`)
          .neq("status", "cancelled");
        if (seller) q = q.eq("seller_id", seller);
        return fetchAllRows<Pedido>(q.order("created_at_meli", { ascending: false }).order("order_id"));
      })(),
    ]);
    setDados(data); setPedidos(lista); setCarregando(false);
  };
  useEffect(() => { carregar(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [de, ate, conta]);

  const t = dados?.totais;
  const margem = t && t.vendas_completos ? (t.lucro_completos / t.vendas_completos) * 100 : null;

  const pedidosVisiveis = useMemo(() => {
    const q = busca.trim();
    return pedidos.filter((p) => {
      if (filtro === "lucro" && !(p.status !== "incompleto" && p.profit_total >= 0)) return false;
      if (filtro === "prejuizo" && !(p.status !== "incompleto" && p.profit_total < 0)) return false;
      if (filtro === "incompleto" && p.status !== "incompleto") return false;
      if (filtro === "estimado" && p.fee_ml_source !== "estimado") return false;
      if (filtro === "conciliado" && p.fee_ml_source !== "billing") return false;
      return !q || p.order_id.includes(q) || (p.buyer_nickname || "").toLowerCase().includes(q.toLowerCase());
    });
  }, [pedidos, filtro, busca]);

  // ABC por lucro: só produtos com custo; A até 80% do lucro positivo acumulado, B até 95%, C o resto; prejuízo à parte
  const produtosAbc = useMemo(() => {
    const lista = (dados?.por_produto || []).filter((p) => !busca.trim() || p.sku.toLowerCase().includes(busca.toLowerCase()) || (p.titulo || "").toLowerCase().includes(busca.toLowerCase()));
    const comCusto = lista.filter((p) => !p.sem_custo);
    const positivos = comCusto.filter((p) => p.lucro > 0).sort((a, b) => b.lucro - a.lucro);
    const total = positivos.reduce((s, p) => s + p.lucro, 0);
    let acum = 0;
    const cls = new Map<string, string>();
    positivos.forEach((p, i) => { acum += p.lucro; const pct = total ? acum / total : 0; cls.set(p.sku, i === 0 || pct <= 0.8 ? "A" : pct <= 0.95 ? "B" : "C"); });
    return lista.map((p) => ({ ...p, classe: p.sem_custo ? "—" : p.lucro <= 0 ? "Prejuízo" : cls.get(p.sku) || "C" }))
      .sort((a, b) => (a.sem_custo === b.sem_custo ? b.lucro - a.lucro : a.sem_custo ? 1 : -1));
  }, [dados, busca]);

  const baixarCsv = () => {
    const linhas = visao === "pedidos"
      ? [["Data", "Pedido", "Conta", "Venda", "Custo produto", "Comissão", "Parcelamento", "Frete vendedor", "Frete recebido", "Impostos", "Embalagem", "Outros", "Lucro", "Margem %", "Situação"],
        ...pedidosVisiveis.map((p) => [new Date(p.created_at_meli).toLocaleDateString("pt-BR"), p.order_id, contas.find((c) => c.ml_user_id === p.seller_id)?.nickname || p.seller_id,
          p.revenue_total, p.cost_items_total, p.commission_cost || p.fee_ml || 0, p.installments_cost || 0, p.shipping_cost_seller || p.cost_shipping || 0, p.receita_envio || 0,
          p.tax_value || 0, p.cost_packaging || 0, p.cost_other || 0, p.profit_total, p.margin_percent, statusPedido(p).label])]
      : [["Classe", "SKU", "Produto", "Unidades", "Pedidos", "Vendas", "Custo produto", "Lucro", "Margem %"],
        ...produtosAbc.map((p) => [p.classe, p.sku, p.titulo, p.unidades, p.pedidos, p.vendas, p.custo_produto, p.lucro, p.margem ?? ""])];
    const csv = linhas.map((l) => l.map((c) => { const s = typeof c === "number" ? String(c).replace(".", ",") : String(c ?? ""); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(";")).join("\n");
    const url = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a"); a.href = url; a.download = `lucro-${visao}-${de}-a-${ate}.csv`; a.click(); URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <div><p className="text-xs text-muted-foreground">De</p><Input type="date" value={de} onChange={(e) => setDe(e.target.value)} className="w-40" /></div>
        <div><p className="text-xs text-muted-foreground">Até</p><Input type="date" value={ate} onChange={(e) => setAte(e.target.value)} className="w-40" /></div>
        {[7, 30, 90].map((n) => <Button key={n} size="sm" variant="ghost" onClick={() => { setDe(diasAtras(n)); setAte(hoje()); }}>{n} dias</Button>)}
        <Select value={conta} onValueChange={setConta}>
          <SelectTrigger className="w-52"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="todas">Todas as contas</SelectItem>
            {contas.map((c) => <SelectItem key={c.ml_user_id} value={c.ml_user_id}>{c.nickname || c.ml_user_id}</SelectItem>)}
          </SelectContent>
        </Select>
        <Button variant="outline" size="sm" onClick={carregar} disabled={carregando}>
          {carregando ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}Atualizar
        </Button>
      </div>

      {!!dados?.fila?.pendentes && (
        <p className="rounded-md border border-blue-500/30 bg-blue-500/5 p-2 text-sm">
          {dados.fila.pendentes} pedido(s) aguardando comissão e frete do Mercado Livre. O sistema busca sozinho, uns 30 por minuto
          (contas com o acesso ao ML vencido esperam a renovação automática).
        </p>
      )}

      {t && (
        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-3">
          {[
            { k: "Vendas", v: BRL(t.vendas), s: `${t.pedidos} pedidos` },
            { k: "Custo dos produtos", v: BRL(t.custo_produto) },
            { k: "Comissão + parcel.", v: BRL(t.comissao + t.parcelamento) },
            { k: "Frete pago", v: BRL(t.frete - t.frete_recebido) },
            { k: "Impostos", v: BRL(t.impostos) },
            { k: "Lucro", v: BRL(t.lucro_completos), s: "só pedidos com custo", destaque: true },
            { k: "Margem", v: margem == null ? "—" : `${margem.toFixed(1)}%`, destaque: true },
            { k: "Sem custo do produto", v: String(t.incompletos), s: "fora do lucro", alerta: t.incompletos > 0 },
          ].map((c) => (
            <Card key={c.k} className={c.destaque ? "border-primary/40" : ""}><CardContent className="p-3">
              <p className="text-xs text-muted-foreground">{c.k}</p>
              <p className={`text-base font-semibold ${c.alerta ? "text-amber-600" : ""}`}>{c.v}</p>
              {c.s && <p className="text-[11px] text-muted-foreground">{c.s}</p>}
            </CardContent></Card>
          ))}
        </div>
      )}

      {dados?.por_mes?.length ? (
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-sm">Vendas e lucro por mês</CardTitle></CardHeader>
          <CardContent className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={dados.por_mes.map((m: any) => ({ mes: `${m.mes.slice(5)}/${m.mes.slice(2, 4)}`, Vendas: Number(m.vendas || 0), Lucro: Number(m.lucro || 0) }))}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="mes" fontSize={12} /><YAxis fontSize={12} width={80} tickFormatter={(v) => `R$ ${Number(v).toLocaleString("pt-BR")}`} />
                <Tooltip formatter={(v: number) => BRL(v)} /><Legend />
                <Bar dataKey="Vendas" fill="hsl(var(--muted-foreground))" radius={[4, 4, 0, 0]} />
                <Bar dataKey="Lucro" fill="hsl(var(--primary))" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </CardContent>
        </Card>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant={visao === "pedidos" ? "default" : "outline"} onClick={() => setVisao("pedidos")}>Por pedido</Button>
        <Button size="sm" variant={visao === "produtos" ? "default" : "outline"} onClick={() => setVisao("produtos")}>Por produto (ABC por lucro)</Button>
        <Input placeholder={visao === "pedidos" ? "Pedido ou comprador" : "SKU ou produto"} value={busca} onChange={(e) => setBusca(e.target.value)} className="max-w-xs" />
        {visao === "pedidos" && (
          <Select value={filtro} onValueChange={setFiltro}>
            <SelectTrigger className="w-52"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="todos">Todos</SelectItem>
              <SelectItem value="lucro">Com lucro</SelectItem>
              <SelectItem value="prejuizo">Com prejuízo</SelectItem>
              <SelectItem value="incompleto">Sem custo do produto</SelectItem>
              <SelectItem value="estimado">Estimados (antes da fatura)</SelectItem>
              <SelectItem value="conciliado">Conciliados com a fatura</SelectItem>
            </SelectContent>
          </Select>
        )}
        <Button size="sm" variant="ghost" className="ml-auto" onClick={baixarCsv}><Download className="h-4 w-4 mr-2" />CSV</Button>
      </div>

      {visao === "pedidos" ? (
        <div className="divide-y rounded-md border text-sm">
          <div className="hidden md:flex gap-2 bg-muted px-3 py-1 text-xs font-medium">
            <span className="w-24">Data</span><span className="flex-1">Pedido</span><span className="w-24 text-right">Venda</span>
            <span className="w-24 text-right">Produto</span><span className="w-24 text-right">Comissão</span><span className="w-24 text-right">Frete</span>
            <span className="w-24 text-right">Impostos</span><span className="w-24 text-right">Lucro</span><span className="w-16 text-right">Margem</span><span className="w-36" />
          </div>
          {pedidosVisiveis.length === 0 && <p className="p-3 text-muted-foreground">{carregando ? "Carregando…" : "Nenhum pedido neste filtro."}</p>}
          {pedidosVisiveis.slice(0, 500).map((p) => {
            const st = statusPedido(p);
            const comissao = (p.commission_cost || p.fee_ml || 0) + (p.installments_cost || 0);
            const frete = (p.shipping_cost_seller || p.cost_shipping || 0) - (p.receita_envio || 0);
            return (
              <div key={`${p.seller_id}-${p.order_id}`}>
                <button className="flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left hover:bg-muted/40" onClick={() => setAberto(aberto === p.order_id ? null : p.order_id)}>
                  <span className="w-24 text-xs">{new Date(p.created_at_meli).toLocaleDateString("pt-BR")}</span>
                  <span className="flex-1 min-w-[140px] truncate">{p.order_id}<span className="text-xs text-muted-foreground"> · {contas.find((c) => c.ml_user_id === p.seller_id)?.nickname || ""}</span></span>
                  <span className="w-24 text-right">{BRL(p.revenue_total)}</span>
                  <span className="w-24 text-right">{p.status === "incompleto" ? "—" : BRL(p.cost_items_total)}</span>
                  <span className="w-24 text-right">{BRL(comissao)}</span>
                  <span className="w-24 text-right">{BRL(frete)}</span>
                  <span className="w-24 text-right">{BRL(p.tax_value)}</span>
                  <span className={`w-24 text-right font-medium ${p.status === "incompleto" ? "text-muted-foreground" : p.profit_total < 0 ? "text-destructive" : "text-emerald-600"}`}>
                    {p.status === "incompleto" ? "—" : BRL(p.profit_total)}</span>
                  <span className="w-16 text-right text-muted-foreground">{p.status === "incompleto" ? "—" : `${Number(p.margin_percent).toFixed(0)}%`}</span>
                  <span className="w-36 text-right"><Badge variant="outline" className={st.cls}>{st.label}</Badge></span>
                </button>
                {aberto === p.order_id && (
                  <div className="grid grid-cols-2 gap-x-8 gap-y-1 bg-muted/30 px-6 py-3 text-xs md:grid-cols-3">
                    <span>Venda dos produtos: <b>{BRL(p.revenue_total)}</b></span>
                    <span>Frete recebido do comprador: <b>{BRL(p.receita_envio || 0)}</b></span>
                    <span>Custo dos produtos: <b>{p.status === "incompleto" ? "falta cadastrar" : BRL(p.cost_items_total)}</b></span>
                    <span>Comissão ML: <b>{BRL(p.commission_cost || p.fee_ml || 0)}</b></span>
                    <span>Parcelamento: <b>{BRL(p.installments_cost || 0)}</b></span>
                    <span>Frete pago por você: <b>{BRL(p.shipping_cost_seller || p.cost_shipping || 0)}</b></span>
                    <span>Impostos: <b>{BRL(p.tax_value)}</b></span>
                    <span>Embalagem: <b>{BRL(p.cost_packaging || 0)}</b></span>
                    <span>Outros: <b>{BRL(p.cost_other || 0)}</b></span>
                    <span className="col-span-full text-muted-foreground">
                      {p.fee_ml_source === "billing" ? "Comissão e frete conferidos com a fatura do Mercado Livre."
                        : p.fee_ml_source === "estimado" ? "Comissão e frete do próprio pedido; podem mudar um pouco quando a fatura do ML fechar (ex.: diferença de peso)."
                        : "Comissão e frete ainda não buscados no Mercado Livre."}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
          {pedidosVisiveis.length > 500 && <p className="p-3 text-xs text-muted-foreground">Mostrando 500 de {pedidosVisiveis.length}. Use o CSV para ver todos.</p>}
        </div>
      ) : (
        <div className="divide-y rounded-md border text-sm">
          <div className="flex gap-2 bg-muted px-3 py-1 text-xs font-medium">
            <span className="w-16">Classe</span><span className="flex-1">Produto</span><span className="w-16 text-right">Unid.</span>
            <span className="w-28 text-right">Vendas</span><span className="w-28 text-right">Custo</span><span className="w-28 text-right">Lucro</span><span className="w-16 text-right">Margem</span>
          </div>
          {produtosAbc.length === 0 && <p className="p-3 text-muted-foreground">Nenhum produto no período.</p>}
          {produtosAbc.slice(0, 500).map((p) => (
            <div key={p.sku} className="flex items-center gap-2 px-3 py-2">
              <span className={`w-16 font-semibold ${p.classe === "A" ? "text-emerald-600" : p.classe === "B" ? "text-amber-600" : p.classe === "Prejuízo" ? "text-destructive" : "text-muted-foreground"}`}>{p.classe}</span>
              <span className="flex-1 min-w-0 truncate">{p.titulo}<span className="text-xs text-muted-foreground"> · {p.sku}{p.sem_custo ? " · sem custo" : ""}</span></span>
              <span className="w-16 text-right">{p.unidades}</span>
              <span className="w-28 text-right">{BRL(p.vendas)}</span>
              <span className="w-28 text-right">{p.sem_custo ? "—" : BRL(p.custo_produto)}</span>
              <span className={`w-28 text-right font-medium ${p.sem_custo ? "text-muted-foreground" : p.lucro < 0 ? "text-destructive" : ""}`}>{p.sem_custo ? "—" : BRL(p.lucro)}</span>
              <span className="w-16 text-right text-muted-foreground">{p.sem_custo || p.margem == null ? "—" : `${p.margem}%`}</span>
            </div>
          ))}
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        Lucro = venda + frete recebido − custo do produto − comissão − parcelamento − frete pago − impostos − embalagem − outros.
        Pedidos sem custo do produto ficam fora do lucro e da margem; cadastre o custo na aba "Custo dos produtos".
      </p>
    </div>
  );
}
