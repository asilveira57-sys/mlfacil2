import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Loader2, RefreshCw } from "lucide-react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { toast } from "sonner";
import { fetchAllRows } from "@/lib/supabaseHelpers";

/**
 * Dashboard de vendas Magalu (29/nov/2026, beta — só admin até o Alexandre aprovar).
 * Calcula tudo a partir de magalu_orders (uma linha por entrega). "Atualizar 12 meses" chama magalu-orders sync com 365 dias.
 * Vendas = soma de quantidade × preço dos itens − desconto (sem o frete que o comprador pagou). Cancelados ficam de fora.
 */
type Loja = { id: string; tenant_id: string; seller_name: string | null; status: string };
type Linha = {
  order_code: string; delivery_status: string | null; purchased_at: string | null; total: number | null;
  frete: number | null; desconto: number | null; comissao: number | null;
  itens: { sku: string | null; nome: string; quantidade: number; preco: number | null }[];
};
const BRL = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const vendaDe = (l: Linha) => l.itens.reduce((t, i) => t + (i.preco || 0) * (i.quantidade || 0), 0) - (l.desconto || 0);

export function MagaluDashboard({ lojas }: { lojas: Loja[] }) {
  const conectadas = lojas.filter((l) => l.status === "conectada");
  const [conta, setConta] = useState("");
  const [dias, setDias] = useState("90");
  const [linhas, setLinhas] = useState<Linha[]>([]);
  const [atualizando, setAtualizando] = useState(false);

  useEffect(() => { if (!conta && conectadas[0]) setConta(conectadas[0].id); }, [conectadas, conta]);

  const carregar = async () => {
    if (!conta) return;
    // 29/nov: paginado (o Supabase corta em 1.000 linhas) e ordenado, como corrigido na Curva ABC do ML
    const data = await fetchAllRows<Linha>((supabase as any).from("magalu_orders")
      .select("order_code, delivery_status, purchased_at, total, frete, desconto, comissao, itens")
      .eq("magalu_account_id", conta).gte("purchased_at", new Date(Date.now() - 366 * 86400000).toISOString())
      .order("purchased_at", { ascending: false }).order("delivery_id"));
    setLinhas(data || []);
  };
  useEffect(() => { carregar(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [conta]);

  const atualizar = async () => {
    setAtualizando(true);
    try {
      const { data, error } = await supabase.functions.invoke("magalu-orders", { body: { account_id: conta, action: "sync", days: 365 } });
      if (error || data?.error) throw new Error(data?.details || data?.error || error?.message);
      toast.success(`${data.gravados} entrega(s) dos últimos 12 meses atualizadas.`);
      await carregar();
    } catch (e: any) { toast.error(e.message); } finally { setAtualizando(false); }
  };

  const r = useMemo(() => {
    const corte = Date.now() - Number(dias) * 86400000;
    const doPeriodo = linhas.filter((l) => l.purchased_at && new Date(l.purchased_at).getTime() >= corte);
    const validas = doPeriodo.filter((l) => l.delivery_status !== "cancelled");
    const vendas = validas.reduce((t, l) => t + vendaDe(l), 0);
    const comissao = validas.reduce((t, l) => t + (l.comissao || 0), 0);
    const pedidos = new Set(validas.map((l) => l.order_code)).size;
    const cancelados = new Set(doPeriodo.filter((l) => l.delivery_status === "cancelled").map((l) => l.order_code)).size;
    const unidades = validas.reduce((t, l) => t + l.itens.reduce((u, i) => u + (i.quantidade || 0), 0), 0);

    const porMes = new Map<string, number>();
    for (const l of validas) {
      const m = l.purchased_at!.slice(0, 7);
      porMes.set(m, (porMes.get(m) || 0) + vendaDe(l));
    }
    const meses = [...porMes.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([m, v]) => ({ mes: `${m.slice(5, 7)}/${m.slice(2, 4)}`, vendas: Math.round(v * 100) / 100 }));

    const porSku = new Map<string, { nome: string; qtd: number; vendas: number }>();
    for (const l of validas) for (const i of l.itens) {
      const k = i.sku || i.nome;
      const a = porSku.get(k) || { nome: i.nome, qtd: 0, vendas: 0 };
      a.qtd += i.quantidade || 0; a.vendas += (i.preco || 0) * (i.quantidade || 0);
      porSku.set(k, a);
    }
    const top = [...porSku.entries()].sort((a, b) => b[1].vendas - a[1].vendas).slice(0, 10);
    return { vendas, comissao, pedidos, cancelados, unidades, ticket: pedidos ? vendas / pedidos : 0, meses, top };
  }, [linhas, dias]);

  if (!conectadas.length) return <Card><CardContent className="p-6 text-sm text-muted-foreground">Conecte uma loja Magalu.</CardContent></Card>;

  const kpis = [
    { t: "Vendas (produtos)", v: BRL(r.vendas) },
    { t: "Pedidos", v: String(r.pedidos) },
    { t: "Ticket médio", v: BRL(r.ticket) },
    { t: "Unidades", v: String(r.unidades) },
    { t: "Comissão Magalu", v: `${BRL(r.comissao)}${r.vendas ? ` (${((r.comissao / r.vendas) * 100).toFixed(1)}%)` : ""}` },
    { t: "Cancelados", v: String(r.cancelados) },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={conta} onValueChange={setConta}>
          <SelectTrigger className="w-60"><SelectValue placeholder="Loja" /></SelectTrigger>
          <SelectContent>{conectadas.map((l) => <SelectItem key={l.id} value={l.id}>{l.seller_name || l.tenant_id}</SelectItem>)}</SelectContent>
        </Select>
        <Select value={dias} onValueChange={setDias}>
          <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="30">Últimos 30 dias</SelectItem>
            <SelectItem value="90">Últimos 90 dias</SelectItem>
            <SelectItem value="180">Últimos 6 meses</SelectItem>
            <SelectItem value="365">Últimos 12 meses</SelectItem>
          </SelectContent>
        </Select>
        <Button variant="outline" onClick={atualizar} disabled={atualizando}>
          {atualizando ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}Atualizar 12 meses
        </Button>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        {kpis.map((k) => (
          <Card key={k.t}><CardContent className="p-4">
            <p className="text-xs text-muted-foreground">{k.t}</p>
            <p className="text-lg font-semibold">{k.v}</p>
          </CardContent></Card>
        ))}
      </div>

      <Card>
        <CardHeader><CardTitle className="text-base">Vendas por mês</CardTitle>
          <CardDescription>Produtos vendidos menos desconto, sem frete e sem cancelados.</CardDescription></CardHeader>
        <CardContent className="h-64">
          {r.meses.length === 0 ? <p className="text-sm text-muted-foreground">Sem vendas no período. Clique em "Atualizar 12 meses".</p> : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={r.meses}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} />
                <XAxis dataKey="mes" fontSize={12} />
                <YAxis fontSize={12} tickFormatter={(v) => `R$ ${Number(v).toLocaleString("pt-BR")}`} width={80} />
                <Tooltip formatter={(v: number) => BRL(v)} />
                <Bar dataKey="vendas" fill="hsl(var(--primary))" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base">Mais vendidos no período</CardTitle></CardHeader>
        <CardContent>
          {r.top.length === 0 ? <p className="text-sm text-muted-foreground">Sem vendas no período.</p> : (
            <div className="divide-y text-sm">
              {r.top.map(([sku, a]) => (
                <div key={sku} className="flex items-center gap-3 py-2">
                  <span className="w-20 shrink-0 text-xs text-muted-foreground">{sku}</span>
                  <span className="flex-1 truncate">{a.nome}</span>
                  <span className="w-16 text-right">{a.qtd} un</span>
                  <span className="w-28 text-right font-medium">{BRL(a.vendas)}</span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
