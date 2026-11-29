import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { fetchAllRows } from "@/lib/supabaseHelpers";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Download } from "lucide-react";

/**
 * Relatórios Magalu (fase 3, 29/nov/2026, só admin): Curva ABC de produtos, vendas por estado, Linha do Tempo
 * (dias sem venda) e relatório de vendas por SKU com CSV. Tudo calculado no navegador a partir de magalu_orders e
 * magalu_skus — não usa função nova nem crédito.
 * Já nasce com as correções achadas na Curva ABC do ML (claude/curva-abc-diagnostico-29nov.md): leitura paginada com
 * ORDER BY (sem o corte de 1.000 linhas), período no horário de Brasília e UF sempre com 2 letras.
 * Vendas = quantidade × preço − desconto rateado (sem frete). Comissão da entrega é rateada entre os itens pelo valor.
 */
type Loja = { id: string; tenant_id: string; seller_name: string | null; status: string };
type Pedido = {
  order_code: string; delivery_status: string | null; purchased_at: string | null; desconto: number | null; comissao: number | null;
  uf_destino: string | null; itens: { sku: string | null; nome: string; quantidade: number; preco: number | null }[];
};
type Sku = { sku: string; title: string | null; status: string | null; active: boolean | null; estoque: number | null; preco: number | null; imagem: string | null };
type Linha = { sku: string; nome: string; pedidos: number; unidades: number; vendas: number; comissao: number; ultima: string | null };

const BRL = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const DIA = 86400000;
const hojeBRT = () => new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);

function baixarCsv(nome: string, linhas: (string | number)[][]) {
  const csv = linhas.map((l) => l.map((c) => {
    const t = typeof c === "number" ? String(c).replace(".", ",") : String(c ?? "");
    return /[;"\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  }).join(";")).join("\n");
  const url = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a"); a.href = url; a.download = nome; a.click(); URL.revokeObjectURL(url);
}

export function MagaluRelatorios({ lojas }: { lojas: Loja[] }) {
  const conectadas = lojas.filter((l) => l.status === "conectada");
  const [conta, setConta] = useState("");
  const [de, setDe] = useState(() => new Date(Date.now() - 90 * DIA).toISOString().slice(0, 10));
  const [ate, setAte] = useState(hojeBRT);
  const [indicador, setIndicador] = useState<"vendas" | "unidades" | "pedidos">("vendas");
  const [pedidos, setPedidos] = useState<Pedido[]>([]);
  const [skus, setSkus] = useState<Sku[]>([]);
  const [carregando, setCarregando] = useState(false);

  useEffect(() => { if (!conta && conectadas[0]) setConta(conectadas[0].id); }, [conectadas, conta]);

  useEffect(() => {
    if (!conta) return;
    (async () => {
      setCarregando(true);
      // Busca 12 meses de uma vez (a Linha do Tempo precisa do histórico todo); o período filtra no navegador.
      const [p, s] = await Promise.all([
        fetchAllRows<Pedido>((supabase as any).from("magalu_orders")
          .select("order_code, delivery_status, purchased_at, desconto, comissao, uf_destino, itens")
          .eq("magalu_account_id", conta).gte("purchased_at", new Date(Date.now() - 366 * DIA).toISOString())
          .order("purchased_at", { ascending: false }).order("delivery_id")),
        fetchAllRows<Sku>((supabase as any).from("magalu_skus")
          .select("sku, title, status, active, estoque, preco, imagem").eq("magalu_account_id", conta).order("sku")),
      ]);
      setPedidos(p); setSkus(s); setCarregando(false);
    })();
  }, [conta]);

  const validos = useMemo(() => pedidos.filter((p) => p.delivery_status !== "cancelled" && p.purchased_at), [pedidos]);

  // Agrega por SKU dentro do período (datas no horário de Brasília)
  const porSku = useMemo(() => {
    const ini = new Date(`${de}T00:00:00-03:00`).getTime(), fim = new Date(`${ate}T23:59:59.999-03:00`).getTime();
    const m = new Map<string, Linha & { _ped: Set<string> }>();
    for (const p of validos) {
      const t = new Date(p.purchased_at!).getTime();
      if (t < ini || t > fim) continue;
      const bruto = p.itens.reduce((x, i) => x + (i.preco || 0) * (i.quantidade || 0), 0);
      for (const i of p.itens) {
        const k = i.sku || i.nome;
        const valor = (i.preco || 0) * (i.quantidade || 0);
        const peso = bruto ? valor / bruto : 0;
        const a = m.get(k) || { sku: k, nome: i.nome, pedidos: 0, unidades: 0, vendas: 0, comissao: 0, ultima: null, _ped: new Set<string>() };
        a._ped.add(p.order_code); a.pedidos = a._ped.size;
        a.unidades += i.quantidade || 0;
        a.vendas += valor - (p.desconto || 0) * peso;
        a.comissao += (p.comissao || 0) * peso;
        m.set(k, a);
      }
    }
    return [...m.values()];
  }, [validos, de, ate]);

  const abc = useMemo(() => {
    const val = (l: Linha) => (indicador === "vendas" ? l.vendas : indicador === "unidades" ? l.unidades : l.pedidos);
    const ord = [...porSku].sort((a, b) => val(b) - val(a));
    const total = ord.reduce((t, l) => t + val(l), 0);
    let acum = 0;
    return ord.map((l) => {
      acum += val(l);
      const pct = total ? acum / total : 0;
      // A até 80% do acumulado, B até 95%, C o resto (mesma regra padrão do ML)
      return { ...l, participacao: total ? val(l) / total : 0, acumulado: pct, classe: pct <= 0.8 || acum === val(l) ? "A" : pct <= 0.95 ? "B" : "C" };
    });
  }, [porSku, indicador]);

  const porUf = useMemo(() => {
    const ini = new Date(`${de}T00:00:00-03:00`).getTime(), fim = new Date(`${ate}T23:59:59.999-03:00`).getTime();
    const m = new Map<string, { uf: string; pedidos: Set<string>; vendas: number }>();
    for (const p of validos) {
      const t = new Date(p.purchased_at!).getTime();
      if (t < ini || t > fim) continue;
      const uf = (p.uf_destino || "N/D").toUpperCase().replace(/^BR-/, "");
      const a = m.get(uf) || { uf, pedidos: new Set<string>(), vendas: 0 };
      a.pedidos.add(p.order_code);
      a.vendas += p.itens.reduce((x, i) => x + (i.preco || 0) * (i.quantidade || 0), 0) - (p.desconto || 0);
      m.set(uf, a);
    }
    const lista = [...m.values()].map((x) => ({ uf: x.uf, pedidos: x.pedidos.size, vendas: x.vendas })).sort((a, b) => b.vendas - a.vendas);
    const total = lista.reduce((t, x) => t + x.vendas, 0);
    return lista.map((x) => ({ ...x, pct: total ? x.vendas / total : 0 }));
  }, [validos, de, ate]);

  // Linha do Tempo: última venda de cada anúncio ativo (12 meses de histórico)
  const linhaTempo = useMemo(() => {
    const ultima = new Map<string, number>();
    for (const p of validos) for (const i of p.itens) if (i.sku) {
      const t = new Date(p.purchased_at!).getTime();
      if (t > (ultima.get(i.sku) || 0)) ultima.set(i.sku, t);
    }
    return skus.filter((s) => s.active !== false && s.status === "PUBLISHED").map((s) => {
      const u = ultima.get(s.sku);
      const dias = u ? Math.floor((Date.now() - u) / DIA) : null;
      const faixa = dias == null ? "sem venda em 12 meses" : dias >= 120 ? "120+ dias" : dias >= 90 ? "90–119 dias" : dias >= 60 ? "60–89 dias" : dias >= 30 ? "30–59 dias" : "vendeu nos últimos 30 dias";
      return { ...s, dias, faixa };
    }).sort((a, b) => (b.dias ?? 9999) - (a.dias ?? 9999));
  }, [skus, validos]);
  const [faixaSel, setFaixaSel] = useState("todas");
  const faixas = ["sem venda em 12 meses", "120+ dias", "90–119 dias", "60–89 dias", "30–59 dias", "vendeu nos últimos 30 dias"];

  if (!conectadas.length) return <Card><CardContent className="p-6 text-sm text-muted-foreground">Conecte uma loja Magalu.</CardContent></Card>;

  const totVendas = porSku.reduce((t, l) => t + l.vendas, 0);
  const totComissao = porSku.reduce((t, l) => t + l.comissao, 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <Select value={conta} onValueChange={setConta}>
          <SelectTrigger className="w-56"><SelectValue placeholder="Loja" /></SelectTrigger>
          <SelectContent>{conectadas.map((l) => <SelectItem key={l.id} value={l.id}>{l.seller_name || l.tenant_id}</SelectItem>)}</SelectContent>
        </Select>
        <div><p className="text-xs text-muted-foreground">De</p><Input type="date" value={de} onChange={(e) => setDe(e.target.value)} className="w-40" /></div>
        <div><p className="text-xs text-muted-foreground">Até</p><Input type="date" value={ate} onChange={(e) => setAte(e.target.value)} className="w-40" /></div>
        <p className="text-xs text-muted-foreground">
          {carregando ? "Carregando…" : `${validos.length} entregas válidas em 12 meses. Para atualizar, use "Atualizar 12 meses" no Dashboard.`}
        </p>
      </div>

      <Tabs defaultValue="abc">
        <TabsList>
          <TabsTrigger value="abc">Curva ABC</TabsTrigger>
          <TabsTrigger value="uf">Por estado</TabsTrigger>
          <TabsTrigger value="tempo">Linha do Tempo</TabsTrigger>
          <TabsTrigger value="vendas">Vendas por SKU</TabsTrigger>
        </TabsList>

        <TabsContent value="abc" className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Select value={indicador} onValueChange={(v) => setIndicador(v as any)}>
              <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="vendas">Por valor vendido</SelectItem>
                <SelectItem value="unidades">Por unidades</SelectItem>
                <SelectItem value="pedidos">Por número de pedidos</SelectItem>
              </SelectContent>
            </Select>
            {(["A", "B", "C"] as const).map((c) => (
              <Badge key={c} variant="outline">{c}: {abc.filter((x) => x.classe === c).length} produtos</Badge>
            ))}
          </div>
          <TabelaSku linhas={abc} extra />
        </TabsContent>

        <TabsContent value="uf">
          <div className="divide-y rounded-md border text-sm">
            {porUf.length === 0 && <p className="p-3 text-muted-foreground">Sem vendas no período.</p>}
            {porUf.map((x) => (
              <div key={x.uf} className="flex items-center gap-3 p-2">
                <span className="w-12 font-medium">{x.uf}</span>
                <div className="flex-1"><div className="h-2 rounded bg-primary/70" style={{ width: `${Math.max(2, x.pct * 100)}%` }} /></div>
                <span className="w-20 text-right">{x.pedidos} ped.</span>
                <span className="w-28 text-right">{BRL(x.vendas)}</span>
                <span className="w-14 text-right text-muted-foreground">{(x.pct * 100).toFixed(1)}%</span>
              </div>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted-foreground">A Magalu entrega o estado do comprador; a cidade não é gravada (o sistema não guarda endereço).</p>
        </TabsContent>

        <TabsContent value="tempo" className="space-y-3">
          <div className="flex flex-wrap gap-2">
            {["todas", ...faixas].map((f) => (
              <Button key={f} size="sm" variant={faixaSel === f ? "default" : "outline"} onClick={() => setFaixaSel(f)}>
                {f === "todas" ? "Todos" : f} ({f === "todas" ? linhaTempo.length : linhaTempo.filter((x) => x.faixa === f).length})
              </Button>
            ))}
          </div>
          <div className="divide-y rounded-md border text-sm">
            {linhaTempo.filter((x) => faixaSel === "todas" || x.faixa === faixaSel).slice(0, 500).map((x) => (
              <div key={x.sku} className="flex items-center gap-3 p-2">
                {x.imagem ? <img src={x.imagem} alt="" className="h-9 w-9 rounded object-cover" loading="lazy" /> : <div className="h-9 w-9 rounded bg-muted" />}
                <div className="flex-1 min-w-0"><p className="truncate">{x.title}</p><p className="text-xs text-muted-foreground">SKU {x.sku} · estoque {x.estoque ?? "—"}</p></div>
                <span className="w-24 text-right">{x.preco != null ? BRL(x.preco) : "—"}</span>
                <span className="w-40 text-right text-muted-foreground">{x.dias == null ? "sem venda em 12 meses" : `${x.dias} dias sem venda`}</span>
              </div>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">Só anúncios publicados. Para agir em massa (preço, estoque, desativar), use a aba Anúncios.</p>
        </TabsContent>

        <TabsContent value="vendas" className="space-y-3">
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span>Vendas: <b>{BRL(totVendas)}</b></span>
            <span>Comissão: <b>{BRL(totComissao)}</b>{totVendas ? ` (${((totComissao / totVendas) * 100).toFixed(1)}%)` : ""}</span>
            <Button size="sm" variant="outline" className="ml-auto" onClick={() => baixarCsv(`magalu-vendas-${de}-a-${ate}.csv`, [
              ["SKU", "Produto", "Pedidos", "Unidades", "Vendas (R$)", "Comissão (R$)", "Comissão %"],
              ...[...porSku].sort((a, b) => b.vendas - a.vendas).map((l) => [l.sku, l.nome, l.pedidos, l.unidades,
                Math.round(l.vendas * 100) / 100, Math.round(l.comissao * 100) / 100, l.vendas ? Math.round((l.comissao / l.vendas) * 1000) / 10 : 0]),
            ])}><Download className="h-4 w-4 mr-2" />Baixar CSV</Button>
          </div>
          <TabelaSku linhas={[...porSku].sort((a, b) => b.vendas - a.vendas)} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function TabelaSku({ linhas, extra }: { linhas: (Linha & { participacao?: number; acumulado?: number; classe?: string })[]; extra?: boolean }) {
  if (!linhas.length) return <p className="text-sm text-muted-foreground">Sem vendas no período.</p>;
  return (
    <div className="divide-y rounded-md border text-sm">
      <div className="flex gap-3 bg-muted px-2 py-1 text-xs font-medium">
        {extra && <span className="w-8">Classe</span>}
        <span className="w-24">SKU</span><span className="flex-1">Produto</span><span className="w-16 text-right">Pedidos</span>
        <span className="w-16 text-right">Unid.</span><span className="w-28 text-right">Vendas</span><span className="w-24 text-right">Comissão</span>
        {extra && <span className="w-16 text-right">Acum.</span>}
      </div>
      {linhas.slice(0, 500).map((l) => (
        <div key={l.sku} className="flex items-center gap-3 px-2 py-1">
          {extra && <span className={`w-8 font-semibold ${l.classe === "A" ? "text-emerald-600" : l.classe === "B" ? "text-amber-600" : "text-muted-foreground"}`}>{l.classe}</span>}
          <span className="w-24 truncate text-xs text-muted-foreground">{l.sku}</span>
          <span className="flex-1 truncate">{l.nome}</span>
          <span className="w-16 text-right">{l.pedidos}</span><span className="w-16 text-right">{l.unidades}</span>
          <span className="w-28 text-right">{BRL(l.vendas)}</span><span className="w-24 text-right">{BRL(l.comissao)}</span>
          {extra && <span className="w-16 text-right text-muted-foreground">{((l.acumulado || 0) * 100).toFixed(0)}%</span>}
        </div>
      ))}
    </div>
  );
}
