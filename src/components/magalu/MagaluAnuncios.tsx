import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ExternalLink, Loader2, RefreshCw, Ban, RotateCcw, DollarSign, Boxes } from "lucide-react";
import { PrecoLoteDialog, EstoqueLoteDialog } from "./MagaluAcoesLote";   // fase 2 (29/nov): preço e estoque em lote
import { toast } from "sonner";
import { fetchAllRows } from "@/lib/supabaseHelpers";

/**
 * Anúncios Magalu (29/nov/2026, beta — só admin). Lê magalu_skus; "Sincronizar" chama magalu-catalog sync_skus.
 * 29/nov (2): ordenação (título, preço, vendidos 12m, estoque), filtro de status, coluna "Vendidos 12m"
 * (soma dos itens de magalu_orders — depende do "Atualizar 12 meses" do Dashboard) e seleção para desativar/reativar.
 * A Open API da Magalu não tem exclusão de SKU: "excluir" aqui = desativar o anúncio na Magalu (reversível).
 * Fase 2 (29/nov): preço e estoque em lote (MagaluAcoesLote) e motivo do bloqueio embaixo do anúncio bloqueado.
 */
type Loja = { id: string; tenant_id: string; seller_name: string | null; status: string };
type Sku = {
  id: string; sku: string; title: string | null; status: string | null; active: boolean | null; brand: string | null;
  ean: string | null; imagem: string | null; url: string | null; preco: number | null; preco_de: number | null;
  estoque: number | null; synced_at: string; bloqueio_motivo: string | null; bloqueio_campos: string[] | null;
};
const BRL = (v: number | null) => (v == null ? "—" : Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }));

const publicado = (s: Sku) => s.status === "PUBLISHED" && s.active !== false;
const inativo = (s: Sku) => s.active === false;
function situacao(s: Sku): { label: string; cls?: string } {
  if (inativo(s)) return { label: "Desativado", cls: "bg-muted text-muted-foreground" };
  if (s.status === "BLOCKED") return { label: "Bloqueado", cls: "bg-red-500/15 text-red-700 border-red-500/30" };
  if (s.status === "PUBLISHED") return (s.estoque ?? 0) > 0
    ? { label: "Publicado", cls: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30" }
    : { label: "Sem estoque", cls: "bg-amber-500/15 text-amber-700 border-amber-500/30" };
  return { label: s.status || "—" };
}

export function MagaluAnuncios({ lojas }: { lojas: Loja[] }) {
  const conectadas = lojas.filter((l) => l.status === "conectada");
  const [conta, setConta] = useState("");
  const [skus, setSkus] = useState<Sku[]>([]);
  const [vendidos, setVendidos] = useState<Map<string, number>>(new Map());
  const [filtro, setFiltro] = useState("todos");
  const [ordem, setOrdem] = useState("titulo_az");
  const [busca, setBusca] = useState("");
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [sincronizando, setSincronizando] = useState(false);
  const [confirmar, setConfirmar] = useState<null | "desativar" | "reativar">(null);
  const [alterando, setAlterando] = useState(false);
  const [lote, setLote] = useState<null | "preco" | "estoque">(null);

  useEffect(() => { if (!conta && conectadas[0]) setConta(conectadas[0].id); }, [conectadas, conta]);

  const carregar = async (manterSel = false) => {
    if (!conta) return;
    // 29/nov: paginado e ordenado (o Supabase corta em 1.000 linhas; a loja já tem 622 SKUs)
    const [data, ped] = await Promise.all([
      fetchAllRows<Sku>((supabase as any).from("magalu_skus")
        .select("id, sku, title, status, active, brand, ean, imagem, url, preco, preco_de, estoque, synced_at, bloqueio_motivo, bloqueio_campos")
        .eq("magalu_account_id", conta).order("title").order("sku")),
      fetchAllRows<any>((supabase as any).from("magalu_orders").select("delivery_status, itens")
        .eq("magalu_account_id", conta).gte("purchased_at", new Date(Date.now() - 365 * 86400000).toISOString()).order("delivery_id")),
    ]);
    const v = new Map<string, number>();
    for (const p of ped || []) {
      if (p.delivery_status === "cancelled") continue;
      for (const i of p.itens || []) if (i.sku) v.set(i.sku, (v.get(i.sku) || 0) + (i.quantidade || 0));
    }
    setVendidos(v);
    setSkus(data || []);
    if (!manterSel) setSel(new Set());
  };
  useEffect(() => { carregar(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [conta]);

  const sincronizar = async () => {
    setSincronizando(true);
    try {
      const { data, error } = await supabase.functions.invoke("magalu-catalog", { body: { account_id: conta, action: "sync_skus" } });
      if (error || data?.error) throw new Error(data?.details || data?.error || error?.message);
      toast.success(`${data.total} anúncio(s) atualizados.`);
      await carregar();
    } catch (e: any) { toast.error(e.message); } finally { setSincronizando(false); }
  };

  const alterarAtivo = async (ativo: boolean) => {
    setAlterando(true);
    try {
      const lista = [...sel];
      let ok = 0; const falhas: { sku: string; erro: string }[] = [];
      for (let i = 0; i < lista.length; i += 100) {
        const { data, error } = await supabase.functions.invoke("magalu-catalog", {
          body: { account_id: conta, action: "set_active", skus: lista.slice(i, i + 100), active: ativo },
        });
        if (error || (data?.error && !data?.falhas)) throw new Error(data?.details || data?.error || error?.message);
        ok += data.ok || 0; falhas.push(...(data.falhas || []));
      }
      if (ok) toast.success(`${ok} anúncio(s) ${ativo ? "reativados" : "desativados"} na Magalu.`);
      if (falhas.length) {
        console.error("[magalu] falhas ao alterar", falhas);
        toast.error(`${falhas.length} falharam. Ex.: ${falhas[0].sku} — ${falhas[0].erro}`, { duration: 12000 });
      }
      await carregar();
    } catch (e: any) { toast.error(e.message); } finally { setAlterando(false); setConfirmar(null); }
  };

  const cont = useMemo(() => ({
    publicados: skus.filter(publicado).length,
    bloqueados: skus.filter((s) => s.status === "BLOCKED" && !inativo(s)).length,
    semEstoque: skus.filter((s) => publicado(s) && (s.estoque ?? 0) <= 0).length,
    desativados: skus.filter(inativo).length,
    semEan: skus.filter((s) => !s.ean).length,
  }), [skus]);

  const visiveis = useMemo(() => {
    const q = busca.trim().toLowerCase();
    const lista = skus.filter((s) => {
      if (filtro === "publicados" && !(publicado(s) && (s.estoque ?? 0) > 0)) return false;
      if (filtro === "bloqueados" && !(s.status === "BLOCKED" && !inativo(s))) return false;
      if (filtro === "sem_estoque" && !(publicado(s) && (s.estoque ?? 0) <= 0)) return false;
      if (filtro === "desativados" && !inativo(s)) return false;
      if (filtro === "sem_ean" && s.ean) return false;
      return !q || s.sku.toLowerCase().includes(q) || (s.title || "").toLowerCase().includes(q);
    });
    const vend = (s: Sku) => vendidos.get(s.sku) || 0;
    const cmp: Record<string, (a: Sku, b: Sku) => number> = {
      titulo_az: (a, b) => (a.title || "").localeCompare(b.title || "", "pt-BR"),
      titulo_za: (a, b) => (b.title || "").localeCompare(a.title || "", "pt-BR"),
      preco_maior: (a, b) => (b.preco ?? -1) - (a.preco ?? -1),
      preco_menor: (a, b) => (a.preco ?? Infinity) - (b.preco ?? Infinity),
      vendidos_maior: (a, b) => vend(b) - vend(a),
      vendidos_menor: (a, b) => vend(a) - vend(b),
      estoque_maior: (a, b) => (b.estoque ?? -1) - (a.estoque ?? -1),
      estoque_menor: (a, b) => (a.estoque ?? Infinity) - (b.estoque ?? Infinity),
    };
    return [...lista].sort(cmp[ordem] || cmp.titulo_az);
  }, [skus, filtro, busca, ordem, vendidos]);

  const pagina = visiveis.slice(0, 500);
  const todosMarcados = pagina.length > 0 && pagina.every((s) => sel.has(s.sku));
  const marcarTodos = () => setSel((atual) => {
    const n = new Set(atual);
    if (todosMarcados) pagina.forEach((s) => n.delete(s.sku)); else pagina.forEach((s) => n.add(s.sku));
    return n;
  });
  const toggle = (sku: string) => setSel((s) => { const n = new Set(s); n.has(sku) ? n.delete(sku) : n.add(sku); return n; });
  const selecionados = skus.filter((s) => sel.has(s.sku));
  const temVendaRecente = selecionados.filter((s) => (vendidos.get(s.sku) || 0) > 0).length;

  if (!conectadas.length) return <Card><CardContent className="p-6 text-sm text-muted-foreground">Conecte uma loja Magalu.</CardContent></Card>;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={conta} onValueChange={setConta}>
          <SelectTrigger className="w-60"><SelectValue placeholder="Loja" /></SelectTrigger>
          <SelectContent>{conectadas.map((l) => <SelectItem key={l.id} value={l.id}>{l.seller_name || l.tenant_id}</SelectItem>)}</SelectContent>
        </Select>
        <Button variant="outline" onClick={sincronizar} disabled={sincronizando}>
          {sincronizando ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}Sincronizar anúncios
        </Button>
        {skus[0] && <span className="text-xs text-muted-foreground">Atualizado em {new Date(skus[0].synced_at).toLocaleString("pt-BR")}</span>}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        {[
          { k: "todos", t: "Total", v: skus.length },
          { k: "publicados", t: "Publicados com estoque", v: cont.publicados - cont.semEstoque },
          { k: "sem_estoque", t: "Publicados sem estoque", v: cont.semEstoque },
          { k: "bloqueados", t: "Bloqueados", v: cont.bloqueados },
          { k: "desativados", t: "Desativados", v: cont.desativados },
          { k: "sem_ean", t: "Sem EAN", v: cont.semEan },
        ].map((c) => (
          <button key={c.k} onClick={() => setFiltro(c.k)} className="text-left">
            <Card className={filtro === c.k ? "border-primary" : ""}><CardContent className="p-4">
              <p className="text-xs text-muted-foreground">{c.t}</p><p className="text-lg font-semibold">{c.v}</p>
            </CardContent></Card>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Input placeholder="Buscar por SKU ou título" value={busca} onChange={(e) => setBusca(e.target.value)} className="max-w-xs" />
        <Select value={filtro} onValueChange={setFiltro}>
          <SelectTrigger className="w-52"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="todos">Todos os status</SelectItem>
            <SelectItem value="publicados">Publicados com estoque</SelectItem>
            <SelectItem value="sem_estoque">Publicados sem estoque</SelectItem>
            <SelectItem value="bloqueados">Bloqueados</SelectItem>
            <SelectItem value="desativados">Desativados</SelectItem>
            <SelectItem value="sem_ean">Sem EAN</SelectItem>
          </SelectContent>
        </Select>
        <Select value={ordem} onValueChange={setOrdem}>
          <SelectTrigger className="w-56"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="titulo_az">Título: A → Z</SelectItem>
            <SelectItem value="titulo_za">Título: Z → A</SelectItem>
            <SelectItem value="preco_maior">Preço: maior primeiro</SelectItem>
            <SelectItem value="preco_menor">Preço: menor primeiro</SelectItem>
            <SelectItem value="vendidos_maior">Mais vendidos (12 meses)</SelectItem>
            <SelectItem value="vendidos_menor">Menos vendidos (12 meses)</SelectItem>
            <SelectItem value="estoque_maior">Estoque: maior primeiro</SelectItem>
            <SelectItem value="estoque_menor">Estoque: menor primeiro</SelectItem>
          </SelectContent>
        </Select>
        <div className="ml-auto flex gap-2">
          <Button variant="outline" disabled={!sel.size || alterando} onClick={() => setLote("preco")}>
            <DollarSign className="h-4 w-4 mr-2" />Preço ({sel.size})
          </Button>
          <Button variant="outline" disabled={!sel.size || alterando} onClick={() => setLote("estoque")}>
            <Boxes className="h-4 w-4 mr-2" />Estoque ({sel.size})
          </Button>
          <Button variant="outline" disabled={!sel.size || alterando} onClick={() => setConfirmar("reativar")}>
            <RotateCcw className="h-4 w-4 mr-2" />Reativar ({sel.size})
          </Button>
          <Button variant="destructive" disabled={!sel.size || alterando} onClick={() => setConfirmar("desativar")}>
            {alterando ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Ban className="h-4 w-4 mr-2" />}Desativar na Magalu ({sel.size})
          </Button>
        </div>
      </div>

      {visiveis.length === 0 ? (
        <p className="text-sm text-muted-foreground">{skus.length ? "Nenhum anúncio neste filtro." : 'Clique em "Sincronizar anúncios" para buscar na Magalu.'}</p>
      ) : (
        <div className="divide-y rounded-md border">
          <div className="flex items-center gap-3 px-3 py-2 text-xs text-muted-foreground">
            <Checkbox checked={todosMarcados} onCheckedChange={marcarTodos} />
            <span className="flex-1">{visiveis.length} anúncio(s){sel.size ? ` · ${sel.size} selecionado(s)` : ""}</span>
            <span className="w-28 text-right">Preço</span><span className="w-20 text-right">Estoque</span>
            <span className="w-20 text-right">Vendidos 12m</span><span className="w-28" />
          </div>
          {pagina.map((s) => {
            const st = situacao(s);
            return (
              <div key={s.id} className="flex flex-wrap items-center gap-3 p-3">
                <Checkbox checked={sel.has(s.sku)} onCheckedChange={() => toggle(s.sku)} />
                {s.imagem ? <img src={s.imagem} alt="" className="h-12 w-12 rounded object-cover" loading="lazy" /> : <div className="h-12 w-12 rounded bg-muted" />}
                <div className="flex-1 min-w-[200px]">
                  <p className="text-sm font-medium line-clamp-1">{s.title}</p>
                  <p className="text-xs text-muted-foreground">SKU {s.sku}{s.brand ? ` · ${s.brand}` : ""}{s.ean ? ` · EAN ${s.ean}` : " · sem EAN"}</p>
                  {s.status === "BLOCKED" && s.bloqueio_motivo && (
                    <p className="text-xs text-destructive">
                      Bloqueio: {s.bloqueio_motivo}
                      {s.bloqueio_campos?.length ? ` (corrigir: ${s.bloqueio_campos.map((c) => ({ name: "título", description: "descrição" } as Record<string, string>)[c] || c).join(", ")})` : ""}
                    </p>
                  )}
                </div>
                <div className="w-28 text-right text-sm">
                  {s.preco_de && s.preco && s.preco_de > s.preco && <p className="text-xs text-muted-foreground line-through">{BRL(s.preco_de)}</p>}
                  <p className="font-medium">{BRL(s.preco)}</p>
                </div>
                <div className="w-20 text-right text-sm">{s.estoque ?? "—"}</div>
                <div className="w-20 text-right text-sm">{vendidos.get(s.sku) || 0}</div>
                <div className="w-28 flex items-center justify-end gap-2">
                  <Badge variant="outline" className={st.cls}>{st.label}</Badge>
                  {s.url && <a href={s.url} target="_blank" rel="noreferrer" className="text-muted-foreground hover:text-foreground"><ExternalLink className="h-4 w-4" /></a>}
                </div>
              </div>
            );
          })}
          {visiveis.length > 500 && <p className="p-3 text-xs text-muted-foreground">Mostrando 500 de {visiveis.length}. Use a busca ou os filtros.</p>}
        </div>
      )}

      <PrecoLoteDialog open={lote === "preco"} onClose={() => setLote(null)} contaId={conta} skus={selecionados} onDone={() => carregar(true)} />
      <EstoqueLoteDialog open={lote === "estoque"} onClose={() => setLote(null)} contaId={conta} skus={selecionados} onDone={() => carregar(true)} />

      <AlertDialog open={!!confirmar} onOpenChange={(o) => !o && !alterando && setConfirmar(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmar === "desativar" ? `Desativar ${sel.size} anúncio(s) na Magalu?` : `Reativar ${sel.size} anúncio(s) na Magalu?`}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                {confirmar === "desativar" ? (
                  <>
                    <p>Os anúncios saem do ar na Magalu e param de vender. A Magalu não permite apagar anúncio pela integração, então eles ficam desativados (dá para reativar depois por aqui).</p>
                    {temVendaRecente > 0 && <p className="font-medium text-foreground">Atenção: {temVendaRecente} deles tiveram venda nos últimos 12 meses.</p>}
                    <p>Se você usa um ERP (Olist, Bling…) ligado à Magalu, desative ou desvincule o produto lá também, para o ERP não reativar o anúncio na próxima sincronização.</p>
                  </>
                ) : <p>Os anúncios voltam a ficar ativos na Magalu (se tiverem estoque e não estiverem bloqueados).</p>}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={alterando}>Cancelar</AlertDialogCancel>
            <AlertDialogAction disabled={alterando} onClick={(e) => { e.preventDefault(); alterarAtivo(confirmar === "reativar"); }}
              className={confirmar === "desativar" ? "bg-destructive text-destructive-foreground hover:bg-destructive/90" : ""}>
              {alterando && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}{confirmar === "desativar" ? "Desativar" : "Reativar"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
