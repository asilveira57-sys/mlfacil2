import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";

/**
 * Anúncios Magalu (29/nov/2026, beta — só admin). Lê magalu_skus; "Sincronizar" chama magalu-catalog sync_skus,
 * que traz SKU + preço + estoque. Só leitura nesta etapa; edição de preço/estoque vem na etapa 2.
 */
type Loja = { id: string; tenant_id: string; seller_name: string | null; status: string };
type Sku = {
  id: string; sku: string; title: string | null; status: string | null; active: boolean | null; brand: string | null;
  ean: string | null; imagem: string | null; url: string | null; preco: number | null; preco_de: number | null;
  estoque: number | null; synced_at: string;
};
const BRL = (v: number | null) => (v == null ? "—" : Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" }));
const STATUS: Record<string, { label: string; cls?: string }> = {
  PUBLISHED: { label: "Publicado", cls: "bg-emerald-500/15 text-emerald-700 border-emerald-500/30" },
  BLOCKED: { label: "Bloqueado", cls: "bg-red-500/15 text-red-700 border-red-500/30" },
};

export function MagaluAnuncios({ lojas }: { lojas: Loja[] }) {
  const conectadas = lojas.filter((l) => l.status === "conectada");
  const [conta, setConta] = useState("");
  const [skus, setSkus] = useState<Sku[]>([]);
  const [filtro, setFiltro] = useState("todos");
  const [busca, setBusca] = useState("");
  const [sincronizando, setSincronizando] = useState(false);

  useEffect(() => { if (!conta && conectadas[0]) setConta(conectadas[0].id); }, [conectadas, conta]);

  const carregar = async () => {
    if (!conta) return;
    const { data } = await (supabase as any).from("magalu_skus")
      .select("id, sku, title, status, active, brand, ean, imagem, url, preco, preco_de, estoque, synced_at")
      .eq("magalu_account_id", conta).order("title").limit(5000);
    setSkus(data || []);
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

  const ativo = (s: Sku) => s.status === "PUBLISHED" && s.active !== false;
  const cont = useMemo(() => ({
    publicados: skus.filter(ativo).length,
    bloqueados: skus.filter((s) => s.status === "BLOCKED").length,
    semEstoque: skus.filter((s) => ativo(s) && (s.estoque ?? 0) <= 0).length,
    semEan: skus.filter((s) => !s.ean).length,
  }), [skus]);

  const visiveis = useMemo(() => {
    const q = busca.trim().toLowerCase();
    return skus.filter((s) => {
      if (filtro === "publicados" && !ativo(s)) return false;
      if (filtro === "bloqueados" && s.status !== "BLOCKED") return false;
      if (filtro === "sem_estoque" && !(ativo(s) && (s.estoque ?? 0) <= 0)) return false;
      if (filtro === "sem_ean" && s.ean) return false;
      return !q || s.sku.toLowerCase().includes(q) || (s.title || "").toLowerCase().includes(q);
    });
  }, [skus, filtro, busca]);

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

      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {[
          { k: "todos", t: "Total", v: skus.length },
          { k: "publicados", t: "Publicados", v: cont.publicados },
          { k: "bloqueados", t: "Bloqueados", v: cont.bloqueados },
          { k: "sem_estoque", t: "Publicados sem estoque", v: cont.semEstoque },
          { k: "sem_ean", t: "Sem EAN", v: cont.semEan },
        ].map((c) => (
          <button key={c.k} onClick={() => setFiltro(c.k)} className="text-left">
            <Card className={filtro === c.k ? "border-primary" : ""}><CardContent className="p-4">
              <p className="text-xs text-muted-foreground">{c.t}</p><p className="text-lg font-semibold">{c.v}</p>
            </CardContent></Card>
          </button>
        ))}
      </div>

      <Input placeholder="Buscar por SKU ou título" value={busca} onChange={(e) => setBusca(e.target.value)} className="max-w-sm" />

      {visiveis.length === 0 ? (
        <p className="text-sm text-muted-foreground">{skus.length ? "Nenhum anúncio neste filtro." : 'Clique em "Sincronizar anúncios" para buscar na Magalu.'}</p>
      ) : (
        <div className="divide-y rounded-md border">
          {visiveis.slice(0, 500).map((s) => {
            const st = STATUS[s.status || ""] || { label: s.status || "—" };
            return (
              <div key={s.id} className="flex flex-wrap items-center gap-3 p-3">
                {s.imagem ? <img src={s.imagem} alt="" className="h-12 w-12 rounded object-cover" loading="lazy" /> : <div className="h-12 w-12 rounded bg-muted" />}
                <div className="flex-1 min-w-[220px]">
                  <p className="text-sm font-medium line-clamp-1">{s.title}</p>
                  <p className="text-xs text-muted-foreground">SKU {s.sku}{s.brand ? ` · ${s.brand}` : ""}{s.ean ? ` · EAN ${s.ean}` : " · sem EAN"}</p>
                </div>
                <div className="w-32 text-right text-sm">
                  {s.preco_de && s.preco && s.preco_de > s.preco && <p className="text-xs text-muted-foreground line-through">{BRL(s.preco_de)}</p>}
                  <p className="font-medium">{BRL(s.preco)}</p>
                </div>
                <div className="w-20 text-right text-sm">{s.estoque ?? "—"} un</div>
                <Badge variant="outline" className={st.cls}>{st.label}</Badge>
                {s.url && <a href={s.url} target="_blank" rel="noreferrer" className="text-muted-foreground hover:text-foreground"><ExternalLink className="h-4 w-4" /></a>}
              </div>
            );
          })}
          {visiveis.length > 500 && <p className="p-3 text-xs text-muted-foreground">Mostrando 500 de {visiveis.length}. Use a busca para filtrar.</p>}
        </div>
      )}
    </div>
  );
}
