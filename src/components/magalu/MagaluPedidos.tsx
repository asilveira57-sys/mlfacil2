import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Loader2, RefreshCw, Printer } from "lucide-react";
import { toast } from "sonner";

/**
 * Pedidos Magalu (29/nov/2026, beta). Lê magalu_orders — uma linha por entrega, sem dados pessoais do comprador —
 * e chama a função magalu-orders para sincronizar e gerar etiquetas do Magalu Entregas (PDF ou ZPL).
 * A etiqueta vem como link temporário da Magalu e abre no navegador; não fica gravada no sistema.
 */
type Loja = { id: string; tenant_id: string; seller_name: string | null; status: string };
type Pedido = {
  id: string; order_code: string; order_status: string | null; delivery_id: string; delivery_code: string | null;
  delivery_status: string | null; purchased_at: string | null; limite_envio: string | null; total: number | null;
  comissao: number | null; modalidade: string | null; uf_destino: string | null; etiqueta_gerada_em: string | null;
  itens: { sku: string | null; nome: string; quantidade: number }[];
};

const STATUS: Record<string, { label: string; cls?: string }> = {
  new: { label: "Novo" },
  approved: { label: "A faturar", cls: "bg-amber-500/15 text-amber-700 border-amber-500/30" },
  invoiced: { label: "Faturado", cls: "bg-blue-500/15 text-blue-700 border-blue-500/30" },
  shipped: { label: "Enviado", cls: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30" },
  delivered: { label: "Entregue" },
  cancelled: { label: "Cancelado" },
  frozen: { label: "Congelado" },
};
const ABERTOS = ["new", "approved", "invoiced"];
const BRL = (v: number | null) => (v == null ? "—" : Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }));
// limite_envio vem como data pura (AAAA-MM-DD); evita o fuso jogar para o dia anterior
const DATA = (d: string | null) => (d ? d.split("-").reverse().join("/") : "—");

export function MagaluPedidos({ lojas }: { lojas: Loja[] }) {
  const conectadas = lojas.filter((l) => l.status === "conectada");
  const [conta, setConta] = useState("");
  const [filtro, setFiltro] = useState("abertos");
  const [formato, setFormato] = useState<"pdf" | "zpl">("pdf");
  const [pedidos, setPedidos] = useState<Pedido[]>([]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [sincronizando, setSincronizando] = useState(false);
  const [gerando, setGerando] = useState(false);

  useEffect(() => { if (!conta && conectadas[0]) setConta(conectadas[0].id); }, [conectadas, conta]);

  const carregar = async () => {
    if (!conta) return;
    const { data } = await (supabase as any).from("magalu_orders")
      .select("id, order_code, order_status, delivery_id, delivery_code, delivery_status, purchased_at, limite_envio, total, comissao, modalidade, uf_destino, etiqueta_gerada_em, itens")
      .eq("magalu_account_id", conta).order("purchased_at", { ascending: false }).limit(500);
    setPedidos(data || []);
    setSel(new Set());
  };
  useEffect(() => { carregar(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [conta]);

  const chamar = async (body: Record<string, unknown>) => {
    const { data, error } = await supabase.functions.invoke("magalu-orders", { body: { account_id: conta, ...body } });
    if (error) throw new Error(error.message);
    if (data?.error) { console.error("[magalu-orders]", data); throw new Error(data.details || data.error); }
    return data;
  };

  const sincronizar = async () => {
    setSincronizando(true);
    try {
      const r = await chamar({ action: "sync", days: 30 });
      toast.success(`${r.gravados} entrega(s) atualizadas (últimos ${r.dias} dias).`);
      await carregar();
    } catch (e: any) { toast.error(e.message); } finally { setSincronizando(false); }
  };

  const gerarEtiquetas = async () => {
    setGerando(true);
    try {
      const r = await chamar({ action: "labels", delivery_ids: [...sel], format: formato });
      console.log("[magalu-orders] etiqueta", r.resposta);
      if (r.url) window.open(r.url, "_blank");
      else toast.warning("A Magalu respondeu, mas sem link de arquivo. Detalhes no console do navegador.", { duration: 10000 });
      await carregar();
    } catch (e: any) { toast.error(e.message, { duration: 10000 }); } finally { setGerando(false); }
  };

  const visiveis = useMemo(() => pedidos.filter((p) => {
    const st = p.delivery_status || "";
    if (filtro === "abertos") return ABERTOS.includes(st);
    if (filtro === "todos") return true;
    return st === filtro;
  }), [pedidos, filtro]);
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });

  if (!conectadas.length) {
    return <Card><CardContent className="p-6 text-sm text-muted-foreground">Conecte uma loja Magalu para ver os pedidos.</CardContent></Card>;
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Pedidos Magalu</CardTitle>
        <CardDescription>
          Sincronize e gere as etiquetas do Magalu Entregas. A etiqueta só sai depois que a nota fiscal da entrega estiver na Magalu.
          Os dados do comprador não ficam gravados no sistema.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Select value={conta} onValueChange={setConta}>
            <SelectTrigger className="w-60"><SelectValue placeholder="Loja" /></SelectTrigger>
            <SelectContent>{conectadas.map((l) => <SelectItem key={l.id} value={l.id}>{l.seller_name || l.tenant_id}</SelectItem>)}</SelectContent>
          </Select>
          <Select value={filtro} onValueChange={setFiltro}>
            <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="abertos">Em aberto</SelectItem>
              <SelectItem value="approved">A faturar</SelectItem>
              <SelectItem value="invoiced">Faturados</SelectItem>
              <SelectItem value="shipped">Enviados</SelectItem>
              <SelectItem value="delivered">Entregues</SelectItem>
              <SelectItem value="cancelled">Cancelados</SelectItem>
              <SelectItem value="todos">Todos</SelectItem>
            </SelectContent>
          </Select>
          <Button variant="outline" onClick={sincronizar} disabled={sincronizando}>
            {sincronizando ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}Sincronizar
          </Button>
          <Select value={formato} onValueChange={(v) => setFormato(v as "pdf" | "zpl")}>
            <SelectTrigger className="w-24"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="pdf">PDF</SelectItem><SelectItem value="zpl">ZPL</SelectItem></SelectContent>
          </Select>
          <Button onClick={gerarEtiquetas} disabled={gerando || !sel.size || sel.size > 20}>
            {gerando ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Printer className="h-4 w-4 mr-2" />}
            Gerar etiquetas ({sel.size})
          </Button>
          {sel.size > 20 && <span className="text-xs text-destructive">Máximo de 20 por vez.</span>}
        </div>

        {visiveis.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhum pedido neste filtro. Clique em Sincronizar para buscar na Magalu.</p>
        ) : (
          <div className="divide-y rounded-md border">
            {visiveis.map((p) => {
              const st = STATUS[p.delivery_status || ""] || { label: p.delivery_status || "—" };
              return (
                <div key={p.id} className="flex flex-wrap items-center gap-3 p-3">
                  <Checkbox checked={sel.has(p.delivery_id)} onCheckedChange={() => toggle(p.delivery_id)} />
                  <div className="flex-1 min-w-[220px]">
                    <p className="font-medium text-sm">{p.order_code}
                      <span className="text-xs text-muted-foreground"> · {p.purchased_at ? new Date(p.purchased_at).toLocaleString("pt-BR") : ""}</span></p>
                    <p className="text-xs text-muted-foreground truncate">
                      {p.itens.map((i) => `${i.quantidade}x ${i.nome}${i.sku ? ` [${i.sku}]` : ""}`).join(" · ")}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {BRL(p.total)}{p.comissao != null ? ` · comissão ${BRL(p.comissao)}` : ""}
                      {p.modalidade ? ` · ${p.modalidade}` : ""}{p.uf_destino ? ` · ${p.uf_destino}` : ""}
                      {ABERTOS.includes(p.delivery_status || "") ? ` · enviar até ${DATA(p.limite_envio)}` : ""}
                      {p.etiqueta_gerada_em ? " · etiqueta gerada" : ""}
                    </p>
                  </div>
                  <Badge variant="outline" className={st.cls}>{st.label}</Badge>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
