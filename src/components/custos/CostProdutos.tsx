import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Loader2, RefreshCw, Download, ClipboardPaste, Save } from "lucide-react";
import { toast } from "sonner";

/**
 * Custo dos produtos (Custos, etapa 2 — 29/nov/2026). Substitui a antiga aba "Anúncios" (catálogo por conta).
 * - Custo por SKU do usuário, vale para todas as contas (e depois Magalu/Shopee), com histórico de vigência
 *   (tabela product_costs; o custo novo não muda o lucro de vendas antigas que já tinham custo).
 * - "Buscar no Olist": enfileira os SKUs sem custo; o banco consulta o Olist aos poucos (cron custo-olist) e só importa
 *   quando o código do produto no Olist é IDÊNTICO ao SKU (decisão do Alexandre: nada de produto não vinculado).
 * - Edição na linha e colar planilha (SKU;custo) via RPC definir_custos_produto.
 * Ao gravar um custo, o banco recalcula o custo dos itens e o lucro dos pedidos já calculados (aplicar_custo_sku).
 */
type Linha = {
  sku: string; titulo: string | null; contas: number; unidades: number; vendas: number; ultima_venda: string | null;
  custo: number | null; origem: string | null; custo_desde: string | null; erp_status: string | null;
  erp_mensagem: string | null; erp_nome: string | null; margem_bruta: number | null;
};
const BRL = (v: number | null) => (v == null ? "—" : Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }));
const ERP: Record<string, { label: string; cls?: string }> = {
  pendente: { label: "Na fila do Olist" },
  consultando: { label: "Consultando Olist" },
  importado: { label: "Importado do Olist", cls: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30" },
  sem_custo_no_erp: { label: "No Olist sem custo", cls: "bg-amber-500/15 text-amber-700 border-amber-500/30" },
  nao_encontrado: { label: "SKU não existe no Olist", cls: "bg-muted text-muted-foreground" },
  erro: { label: "Erro no Olist", cls: "bg-red-500/15 text-red-700 border-red-500/30" },
};
const ORIGEM: Record<string, string> = { olist: "Olist", manual: "Manual", planilha: "Planilha", bling: "Bling" };

export function CostProdutos() {
  const [linhas, setLinhas] = useState<Linha[]>([]);
  const [carregando, setCarregando] = useState(true);
  const [filtro, setFiltro] = useState("sem_custo");
  const [busca, setBusca] = useState("");
  const [editando, setEditando] = useState<Record<string, string>>({});
  const [salvando, setSalvando] = useState(false);
  const [buscandoOlist, setBuscandoOlist] = useState(false);
  const [planilhaAberta, setPlanilhaAberta] = useState(false);
  const [planilha, setPlanilha] = useState("");

  const carregar = async () => {
    setCarregando(true);
    const { data, error } = await (supabase as any).rpc("custos_produtos_lista", { p_dias: 365 });
    if (error) toast.error(error.message);
    setLinhas(data || []);
    setCarregando(false);
  };
  useEffect(() => { carregar(); }, []);

  // Enquanto o Olist estiver consultando, atualiza a cada 30 s
  const naFila = linhas.filter((l) => l.erp_status === "pendente" || l.erp_status === "consultando").length;
  useEffect(() => {
    if (!naFila) return;
    const t = window.setInterval(carregar, 30000);
    return () => window.clearInterval(t);
  }, [naFila]);

  const cont = useMemo(() => ({
    total: linhas.length,
    semCusto: linhas.filter((l) => l.custo == null).length,
    comCusto: linhas.filter((l) => l.custo != null).length,
    vendasSemCusto: linhas.filter((l) => l.custo == null).reduce((t, l) => t + Number(l.vendas || 0), 0),
    vendasTotal: linhas.reduce((t, l) => t + Number(l.vendas || 0), 0),
  }), [linhas]);

  const visiveis = useMemo(() => {
    const q = busca.trim().toLowerCase();
    return linhas.filter((l) => {
      if (filtro === "sem_custo" && l.custo != null) return false;
      if (filtro === "com_custo" && l.custo == null) return false;
      if (filtro === "olist_sem_custo" && l.erp_status !== "sem_custo_no_erp") return false;
      if (filtro === "nao_olist" && l.erp_status !== "nao_encontrado") return false;
      if (filtro === "margem_baixa" && !(l.margem_bruta != null && l.margem_bruta < 30)) return false;
      return !q || l.sku.toLowerCase().includes(q) || (l.titulo || "").toLowerCase().includes(q);
    });
  }, [linhas, filtro, busca]);

  const salvar = async (itens: { sku: string; custo: number }[], origem: "manual" | "planilha") => {
    if (!itens.length) return;
    setSalvando(true);
    const { data, error } = await (supabase as any).rpc("definir_custos_produto", { p_itens: itens, p_origem: origem });
    setSalvando(false);
    if (error) { toast.error(error.message); return; }
    toast.success(`${data} custo(s) gravados. O lucro dos pedidos com esses SKUs foi recalculado.`);
    setEditando({});
    await carregar();
  };

  const salvarEdicoes = () => salvar(
    Object.entries(editando)
      .map(([sku, v]) => ({ sku, custo: Number(String(v).replace(/\./g, "").replace(",", ".")) }))
      .filter((x) => String(editando[x.sku]).trim() !== "" && Number.isFinite(x.custo) && x.custo >= 0),
    "manual",
  );

  // Planilha: uma linha por produto, "SKU;custo" (aceita tab, ponto e vírgula ou vírgula como separador)
  const itensPlanilha = useMemo(() => planilha.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const [sku, custo] = l.split(/\t|;/).length > 1 ? l.split(/\t|;/) : l.split(",");
    const n = Number(String(custo ?? "").trim().replace(/R\$\s?/, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
    return { sku: String(sku ?? "").trim(), custo: n };
  }).filter((x) => x.sku && Number.isFinite(x.custo) && x.custo >= 0), [planilha]);
  const skusConhecidos = useMemo(() => new Set(linhas.map((l) => l.sku)), [linhas]);

  const buscarOlist = async (todos: boolean) => {
    setBuscandoOlist(true);
    const { data, error } = await (supabase as any).rpc("custos_olist_enfileirar", { p_todos: todos });
    setBuscandoOlist(false);
    if (error) { toast.error(error.message); return; }
    if (data?.erro) { toast.error(data.mensagem); return; }
    toast.success(`${data.enfileirados} SKU(s) na fila do Olist. A busca roda aos poucos (uns 20 por minuto); pode sair da tela.`);
    await carregar();
  };

  const baixarCsv = () => {
    const linhasCsv = [["SKU", "Produto", "Unidades 12m", "Vendas 12m", "Custo", "Origem"],
      ...linhas.map((l) => [l.sku, l.titulo || "", l.unidades, String(l.vendas).replace(".", ","), l.custo == null ? "" : String(l.custo).replace(".", ","), l.origem || ""])];
    const csv = linhasCsv.map((r) => r.map((c) => (/[;"\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : c)).join(";")).join("\n");
    const url = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a"); a.href = url; a.download = "custo-dos-produtos.csv"; a.click(); URL.revokeObjectURL(url);
  };

  const nEdit = Object.values(editando).filter((v) => String(v).trim() !== "").length;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Produtos vendidos (12 meses)</p><p className="text-lg font-semibold">{cont.total}</p></CardContent></Card>
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Com custo</p><p className="text-lg font-semibold">{cont.comCusto}</p></CardContent></Card>
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Sem custo</p><p className="text-lg font-semibold text-destructive">{cont.semCusto}</p></CardContent></Card>
        <Card><CardContent className="p-4"><p className="text-xs text-muted-foreground">Vendas sem custo</p>
          <p className="text-lg font-semibold">{cont.vendasTotal ? `${((cont.vendasSemCusto / cont.vendasTotal) * 100).toFixed(0)}%` : "—"}</p></CardContent></Card>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input placeholder="Buscar SKU ou produto" value={busca} onChange={(e) => setBusca(e.target.value)} className="max-w-xs" />
        <Select value={filtro} onValueChange={setFiltro}>
          <SelectTrigger className="w-56"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="sem_custo">Sem custo</SelectItem>
            <SelectItem value="com_custo">Com custo</SelectItem>
            <SelectItem value="olist_sem_custo">No Olist, mas sem custo lá</SelectItem>
            <SelectItem value="nao_olist">SKU não existe no Olist</SelectItem>
            <SelectItem value="margem_baixa">Margem bruta abaixo de 30%</SelectItem>
            <SelectItem value="todos">Todos</SelectItem>
          </SelectContent>
        </Select>
        <Button variant="outline" onClick={() => buscarOlist(false)} disabled={buscandoOlist}>
          {buscandoOlist ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}Buscar sem custo no Olist
        </Button>
        <Button variant="ghost" onClick={() => buscarOlist(true)} disabled={buscandoOlist}>Atualizar todos pelo Olist</Button>
        <Button variant="outline" onClick={() => setPlanilhaAberta(true)}><ClipboardPaste className="h-4 w-4 mr-2" />Colar planilha</Button>
        <Button variant="ghost" onClick={baixarCsv}><Download className="h-4 w-4 mr-2" />CSV</Button>
        {nEdit > 0 && (
          <Button onClick={salvarEdicoes} disabled={salvando} className="ml-auto">
            {salvando ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Save className="h-4 w-4 mr-2" />}Salvar {nEdit} custo(s)
          </Button>
        )}
      </div>
      {naFila > 0 && <p className="text-xs text-muted-foreground">{naFila} SKU(s) aguardando o Olist. A lista atualiza sozinha a cada 30 segundos.</p>}

      {carregando ? (
        <p className="text-sm text-muted-foreground">Carregando…</p>
      ) : visiveis.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nenhum produto neste filtro.</p>
      ) : (
        <div className="divide-y rounded-md border text-sm">
          <div className="flex gap-3 bg-muted px-3 py-1 text-xs font-medium">
            <span className="flex-1">Produto</span><span className="w-20 text-right">Unid. 12m</span><span className="w-28 text-right">Vendas 12m</span>
            <span className="w-32">Custo unitário</span><span className="w-40">Origem</span><span className="w-16 text-right">Margem*</span>
          </div>
          {visiveis.slice(0, 500).map((l) => {
            const erp = l.erp_status ? ERP[l.erp_status] : null;
            return (
              <div key={l.sku} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <div className="flex-1 min-w-[220px]">
                  <p className="truncate">{l.titulo}</p>
                  <p className="text-xs text-muted-foreground">SKU {l.sku}{l.contas > 1 ? ` · vendido em ${l.contas} contas` : ""}</p>
                </div>
                <span className="w-20 text-right">{l.unidades}</span>
                <span className="w-28 text-right">{BRL(l.vendas)}</span>
                <div className="w-32">
                  <Input inputMode="decimal" className="h-8" placeholder={l.custo == null ? "R$ 0,00" : String(l.custo).replace(".", ",")}
                    value={editando[l.sku] ?? ""} onChange={(e) => setEditando((s) => ({ ...s, [l.sku]: e.target.value }))} />
                </div>
                <div className="w-40 space-y-1">
                  {l.custo != null && <p className="text-xs">{BRL(l.custo)} · {ORIGEM[l.origem || ""] || (l.origem || "").replace("legado:", "antigo ")}</p>}
                  {erp && <Badge variant="outline" className={erp.cls} title={l.erp_mensagem || l.erp_nome || ""}>{erp.label}</Badge>}
                </div>
                <span className={`w-16 text-right ${l.margem_bruta != null && l.margem_bruta < 30 ? "text-destructive font-medium" : "text-muted-foreground"}`}>
                  {l.margem_bruta == null ? "—" : `${l.margem_bruta}%`}</span>
              </div>
            );
          })}
          {visiveis.length > 500 && <p className="p-3 text-xs text-muted-foreground">Mostrando 500 de {visiveis.length}. Use a busca.</p>}
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        * Margem bruta = 1 − custo ÷ preço médio de venda, antes de comissão, frete e impostos. O custo vale para todas as suas contas
        e fica guardado com a data: um custo novo não muda o lucro de vendas antigas que já tinham custo.
        O Olist só preenche quando o código do produto lá é idêntico ao SKU.
      </p>

      <Dialog open={planilhaAberta} onOpenChange={setPlanilhaAberta}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Colar custos de uma planilha</DialogTitle>
            <DialogDescription>Uma linha por produto: SKU e custo, separados por tab (copiado do Excel), ponto e vírgula ou vírgula.</DialogDescription>
          </DialogHeader>
          <Textarea rows={10} value={planilha} onChange={(e) => setPlanilha(e.target.value)} placeholder={"RS20X20CA6MA4;4,35\n716p;12,90"} />
          <p className="text-xs text-muted-foreground">
            {itensPlanilha.length} linha(s) válida(s)
            {itensPlanilha.length ? ` · ${itensPlanilha.filter((x) => !skusConhecidos.has(x.sku)).length} com SKU que não vendeu nos últimos 12 meses (serão gravados mesmo assim)` : ""}
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPlanilhaAberta(false)}>Cancelar</Button>
            <Button disabled={!itensPlanilha.length || salvando} onClick={async () => { await salvar(itensPlanilha, "planilha"); setPlanilhaAberta(false); setPlanilha(""); }}>
              {salvando && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Gravar {itensPlanilha.length} custo(s)
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
